/**
 * Security spec for the model-test function.
 *
 * These tests fail while the function calls the Hugging Face inference API
 * for a caller who only has the public anon key. They pass once that call is
 * refused before any upstream request, and upstream error bodies are not
 * returned to the caller.
 *
 * The gateway check is the local edge-runtime entrypoint shipped in
 * supabase CLI v2.22.12 (internal/functions/serve/templates/main.ts).
 * EdgeRuntime.userWorkers.create is not available in stock Deno. After that
 * entrypoint accepts the token, it calls worker.fetch with the same request
 * (main.ts lines 184-203). This file forwards that same request to the
 * function entrypoint, which is the worker script.
 */
import * as jose from "https://deno.land/x/jose@v4.13.1/index.ts";
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const JWT_SECRET_PLACEHOLDER = "test-jwt-secret-placeholder";
const HF_API_KEY_PLACEHOLDER = "hf-api-key-placeholder";
const UPSTREAM_ERROR_BODY = "upstream-error-body-sentinel";
const HF_URL =
  "https://api-inference.huggingface.co/models/mistralai/Mistral-7B-Instruct-v0.3";
const ENTRYPOINT = "http://127.0.0.1:8000/hf-mistral-test";

const originalFetch = globalThis.fetch.bind(globalThis);

type RecordedCall = {
  url: string;
  method: string;
  sentServerAuthorization: boolean;
};

const hfCalls: RecordedCall[] = [];

globalThis.fetch = async (
  input: Request | URL | string,
  init?: RequestInit,
): Promise<Response> => {
  const url = input instanceof Request
    ? input.url
    : input instanceof URL
    ? input.toString()
    : input;
  if (url.startsWith("https://api-inference.huggingface.co/")) {
    const headers = new Headers(
      input instanceof Request ? input.headers : init?.headers,
    );
    hfCalls.push({
      url,
      method: (input instanceof Request ? input.method : init?.method) ?? "GET",
      sentServerAuthorization: headers.has("authorization"),
    });
    return new Response(UPSTREAM_ERROR_BODY, { status: 503 });
  }
  return await originalFetch(input, init);
};

Deno.env.set("HF_API_KEY", HF_API_KEY_PLACEHOLDER);

await import("./index.ts");

// Copied from supabase/cli v2.22.12 internal/functions/serve/templates/main.ts
// lines 94-116. JWT_SECRET here is the placeholder this test minted the token
// with, standing in for SUPABASE_INTERNAL_JWT_SECRET.
function getAuthToken(req: Request) {
  const authHeader = req.headers.get("authorization");
  if (!authHeader) {
    throw new Error("Missing authorization header");
  }
  const [bearer, token] = authHeader.split(" ");
  if (bearer !== "Bearer") {
    throw new Error(`Auth header is not 'Bearer {token}'`);
  }
  return token;
}

async function verifyJWT(jwt: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const secretKey = encoder.encode(JWT_SECRET_PLACEHOLDER);
  try {
    await jose.jwtVerify(jwt, secretKey);
  } catch (_e) {
    return false;
  }
  return true;
}

function getResponse(payload: unknown, status: number, customHeaders = {}) {
  const headers: Record<string, string> = { ...customHeaders };
  let body: string | null = null;
  if (payload) {
    if (typeof payload === "object") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    } else if (typeof payload === "string") {
      headers["Content-Type"] = "text/plain";
      body = payload;
    } else {
      body = null;
    }
  }
  return new Response(body, { status, headers });
}

async function forwardToEntrypoint(req: Request): Promise<Response> {
  const init: RequestInit = { method: req.method, headers: req.headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = await req.arrayBuffer();
  }
  return await originalFetch(ENTRYPOINT, init);
}

// main.ts lines 141-153, then the worker.fetch(req) at line 203.
async function gateway(req: Request): Promise<Response> {
  if (req.method !== "OPTIONS") {
    try {
      const token = getAuthToken(req);
      const isValidJWT = await verifyJWT(token);
      if (!isValidJWT) {
        return getResponse({ msg: "Invalid JWT" }, 401);
      }
    } catch (e) {
      const message = e instanceof Error ? e.toString() : String(e);
      return getResponse({ msg: message }, 401);
    }
  }
  return await forwardToEntrypoint(req);
}

async function mintAnonKey(role: string): Promise<string> {
  const command = new Deno.Command("go", {
    args: ["run", "."],
    cwd: new URL("./testdata/signanon/", import.meta.url),
    env: {
      ...Deno.env.toObject(),
      TEST_JWT_SECRET: JWT_SECRET_PLACEHOLDER,
      TEST_JWT_ROLE: role,
    },
    stdout: "piped",
    stderr: "piped",
  });
  const result = await command.output();
  if (result.code !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
  return new TextDecoder().decode(result.stdout);
}

function resetCalls() {
  hfCalls.length = 0;
}

Deno.test("gateway accepts the public anon key JWT", async () => {
  const anonKey = await mintAnonKey("anon");
  const accepted = await verifyJWT(anonKey);
  assertEquals(accepted, true);
  const header = jose.decodeProtectedHeader(anonKey);
  const claims = jose.decodeJwt(anonKey);
  assertEquals(header.alg, "HS256");
  assertEquals(claims.role, "anon");
  assertEquals(claims.iss, "supabase-demo");
  assertEquals(claims.exp, 1983812996);
});

Deno.test("missing and invalid bearer tokens never reach the model", async () => {
  resetCalls();
  const missing = await gateway(new Request(ENTRYPOINT, { method: "POST" }));
  assertEquals(missing.status, 401);
  const invalid = await gateway(
    new Request(ENTRYPOINT, {
      method: "POST",
      headers: { authorization: "Bearer not-a-jwt" },
    }),
  );
  assertEquals(invalid.status, 401);
  assertEquals(hfCalls, []);
});

Deno.test("anon key GET and POST do not call Hugging Face or return its error body", async () => {
  resetCalls();
  const anonKey = await mintAnonKey("anon");
  for (const method of ["GET", "POST"]) {
    const response = await gateway(
      new Request(ENTRYPOINT, {
        method,
        headers: {
          authorization: `Bearer ${anonKey}`,
          "content-type": "application/json",
        },
        body: method === "POST" ? JSON.stringify({ ignored: true }) : undefined,
      }),
    );
    const text = await response.text();
    assert(
      !text.includes(UPSTREAM_ERROR_BODY),
      `${method} returned the upstream error body`,
    );
    assert(
      hfCalls.every((call) => call.url !== HF_URL),
      `${method} requested the model endpoint`,
    );
  }
  assertEquals(hfCalls, []);
});

Deno.test("repeating the anon-key request still does not call Hugging Face", async () => {
  resetCalls();
  const anonKey = await mintAnonKey("anon");
  for (let i = 0; i < 2; i++) {
    const response = await gateway(
      new Request(ENTRYPOINT, {
        method: "POST",
        headers: { authorization: `Bearer ${anonKey}` },
      }),
    );
    const text = await response.text();
    assert(!text.includes(UPSTREAM_ERROR_BODY));
  }
  assertEquals(hfCalls, []);
});

Deno.test("OPTIONS without a token is forwarded and must not call Hugging Face", async () => {
  resetCalls();
  const response = await gateway(new Request(ENTRYPOINT, { method: "OPTIONS" }));
  const text = await response.text();
  assert(!text.includes(UPSTREAM_ERROR_BODY));
  assertEquals(hfCalls, []);
});

Deno.test("a user-role JWT must not call Hugging Face either", async () => {
  resetCalls();
  const userKey = await mintAnonKey("authenticated");
  const response = await gateway(
    new Request(ENTRYPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${userKey}` },
    }),
  );
  const text = await response.text();
  assert(!text.includes(UPSTREAM_ERROR_BODY));
  assertEquals(hfCalls, []);
});
