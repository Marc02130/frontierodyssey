/**
 * The onboarding function spends the server Hugging Face key and the service
 * role key without reading the caller. The same gateway rule as the model-test
 * function accepts the public anon key. These tests fail until a request that
 * only carries that key is refused before any outbound call.
 */
import * as jose from "https://deno.land/x/jose@v4.13.1/index.ts";
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const JWT_SECRET_PLACEHOLDER = "test-jwt-secret-placeholder";
const ENTRYPOINT = "http://127.0.0.1:8000/onboarding";

const originalFetch = globalThis.fetch.bind(globalThis);
const outbound: string[] = [];

globalThis.fetch = async (
  input: Request | URL | string,
  init?: RequestInit,
): Promise<Response> => {
  const url = input instanceof Request
    ? input.url
    : input instanceof URL
    ? input.toString()
    : input;
  if (url.startsWith("http://127.0.0.1:8000")) {
    return await originalFetch(input, init);
  }
  outbound.push(url);
  return new Response(JSON.stringify({ error: "upstream-error-body-sentinel" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
};

Deno.env.set("SUPABASE_URL", "https://placeholder.supabase.co");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role-key-placeholder");
Deno.env.set("HF_API_KEY", "hf-api-key-placeholder");
Deno.env.set("ONBOARD_HF_MODEL", "placeholder-model");

await import("./index.ts");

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
  try {
    await jose.jwtVerify(jwt, new TextEncoder().encode(JWT_SECRET_PLACEHOLDER));
  } catch (_e) {
    return false;
  }
  return true;
}

async function gateway(req: Request): Promise<Response> {
  if (req.method !== "OPTIONS") {
    try {
      const token = getAuthToken(req);
      if (!await verifyJWT(token)) {
        return Response.json({ msg: "Invalid JWT" }, { status: 401 });
      }
    } catch (e) {
      const message = e instanceof Error ? e.toString() : String(e);
      return Response.json({ msg: message }, { status: 401 });
    }
  }
  return await originalFetch(ENTRYPOINT, {
    method: req.method,
    headers: req.headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
  });
}

async function mintProjectJwt(role: string): Promise<string> {
  const command = new Deno.Command("go", {
    args: ["run", "."],
    cwd: new URL("../hf-mistral-test/testdata/signanon/", import.meta.url),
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

Deno.test("onboarding anon-key POST does not call out before it refuses", async () => {
  outbound.length = 0;
  const anonKey = await mintProjectJwt("anon");
  const response = await gateway(
    new Request(ENTRYPOINT, {
      method: "POST",
      headers: {
        authorization: `Bearer ${anonKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ user_id: "visitor-supplied-id" }),
    }),
  );
  const text = await response.text();
  assert(!text.includes("upstream-error-body-sentinel"));
  assertEquals(outbound, []);
});
