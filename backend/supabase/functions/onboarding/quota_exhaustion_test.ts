/**
 * Spec for the onboarding quota finding.
 *
 * These tests fail while the function calls the shared model with no user
 * check, no per-account cap, and the full stored transcript. They pass once
 * each account is limited to eight model calls per hour, the model is sent at
 * most the eight most recent non-system messages, a caller must present a
 * user JWT signed with the project JWT secret, and the account id in the body
 * is ignored.
 *
 * Run from the repository root:
 *   deno test --no-check --allow-net --allow-env --allow-read --import-map=backend/supabase/functions/test_support/import_map.json backend/supabase/functions/onboarding/quota_exhaustion_test.ts
 *
 * The same command covers hf-mistral-test, which spends the same key on every
 * request. No other function in this repository calls the model.
 */
import * as jose from "https://deno.land/x/jose@v4.13.1/index.ts";
import { takeHandlers, type Handler } from "serve";

const JWT_SECRET = "placeholder-jwt-secret-at-least-32-bytes";
const HF_API_KEY = "placeholder-hf-key";
const SUPABASE_URL = "http://supabase.test";
const MODEL_ID = "placeholder-org/placeholder-model";

const MAX_MODEL_CALLS_PER_HOUR = 8;
const MAX_NON_SYSTEM_MESSAGES = 8;

const secretKey = new TextEncoder().encode(JWT_SECRET);

type Row = Record<string, unknown>;

interface ModelCall {
  url: string;
  authorization: string;
  body: unknown;
}

const users = new Set<string>();
const conversations: Row[] = [];
const messages: Row[] = [];
const modelCalls: ModelCall[] = [];
let messageClock = 0;
let hfDelayMs = 0;

const realFetch = globalThis.fetch.bind(globalThis);

function uuid(): string {
  return crypto.randomUUID();
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function signToken(claims: Record<string, unknown>, secret = secretKey): Promise<string> {
  let builder = new jose.SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("supabase-demo")
    .setExpirationTime(1983812996);
  return await builder.sign(secret);
}

async function verifyJWT(jwt: string): Promise<boolean> {
  try {
    await jose.jwtVerify(jwt, secretKey);
    return true;
  } catch {
    return false;
  }
}

function jsonResponse(body: unknown, status: number, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function pgError(status: number, code: string, message: string): Response {
  return jsonResponse({ code, message, details: null, hint: null }, status);
}

async function roleOfRequest(req: Request): Promise<{ role: string; sub: string | null } | null> {
  const header = req.headers.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) return null;
  try {
    const { payload } = await jose.jwtVerify(token, secretKey);
    return {
      role: typeof payload.role === "string" ? payload.role : "",
      sub: typeof payload.sub === "string" ? payload.sub : null,
    };
  } catch {
    return null;
  }
}

function project(row: Row, select: string | null): Row {
  if (!select || select === "*") return { ...row };
  const out: Row = {};
  for (const column of select.split(",")) {
    const name = column.trim();
    if (name) out[name] = row[name];
  }
  return out;
}

function matchFilters(row: Row, url: URL, reserved: Set<string>): boolean {
  for (const [key, value] of url.searchParams) {
    if (reserved.has(key)) continue;
    if (!value.startsWith("eq.")) return false;
    if (String(row[key]) !== value.slice(3)) return false;
  }
  return true;
}

function validateMessage(row: Row): Response | null {
  if (!isUuid(row.user_id) || !users.has(row.user_id)) {
    return pgError(409, "23503", 'insert or update on table "messages" violates foreign key constraint');
  }
  const conversation = conversations.find((c) => c.conversation_id === row.conversation_id);
  if (!conversation) {
    return pgError(409, "23503", 'insert or update on table "messages" violates foreign key constraint');
  }
  const text = row.message;
  if (typeof text !== "string" || text.trim().length === 0 || text.length > 250) {
    return pgError(400, "23514", 'new row for relation "messages" violates check constraint');
  }
  const sender = row.sender_type;
  if (sender !== "student" && sender !== "parent" && sender !== "teacher" && sender !== "ai") {
    return pgError(400, "23514", 'new row for relation "messages" violates check constraint');
  }
  return null;
}

function validateConversation(row: Row): Response | null {
  if (!isUuid(row.user_id) || !users.has(row.user_id)) {
    return pgError(409, "23503", 'insert or update on table "conversations" violates foreign key constraint');
  }
  if (row.topic_type === "onboard") {
    if (row.challenge_id != null) {
      return pgError(400, "23514", 'new row for relation "conversations" violates check constraint');
    }
  } else if (row.topic_type !== "challenge" || row.challenge_id == null) {
    return pgError(400, "23514", 'new row for relation "conversations" violates check constraint');
  }
  return null;
}

function rlsAllows(table: string, op: "select" | "insert", row: Row, actor: { role: string; sub: string | null }): boolean {
  if (actor.role === "service_role") return true;
  const uid = actor.sub;
  if (actor.role !== "authenticated" || !uid) return false;
  if (table === "conversations") return row.user_id === uid;
  if (table === "messages") {
    if (op === "insert") return row.user_id === uid;
    const conversation = conversations.find((c) => c.conversation_id === row.conversation_id);
    return conversation?.user_id === uid;
  }
  return false;
}

async function handleRest(req: Request): Promise<Response> {
  const actor = await roleOfRequest(req);
  if (!actor) return pgError(401, "PGRST301", "JWT expired or invalid");
  const url = new URL(req.url);
  const table = url.pathname.split("/").pop() ?? "";
  const store = table === "conversations" ? conversations : table === "messages" ? messages : null;
  if (!store) return pgError(404, "PGRST205", `Could not find the table '${table}'`);

  const accept = req.headers.get("accept") ?? "";
  const prefer = req.headers.get("prefer") ?? "";
  const wantsObject = accept.includes("application/vnd.pgrst.object+json");
  const returnsRows = prefer.includes("return=representation");

  if (req.method === "GET") {
    const reserved = new Set(["select", "order", "limit", "offset"]);
    let rows = store.filter((row) => rlsAllows(table, "select", row, actor) && matchFilters(row, url, reserved));
    const order = url.searchParams.get("order");
    if (order) {
      const [column, direction] = order.split(".");
      rows = [...rows].sort((a, b) => {
        const av = String(a[column] ?? "");
        const bv = String(b[column] ?? "");
        return direction === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
      });
    }
    const selected = rows.map((row) => project(row, url.searchParams.get("select")));
    if (wantsObject) {
      if (selected.length !== 1) {
        return jsonResponse({
          code: "PGRST116",
          message: "JSON object requested, multiple (or no) rows returned",
          details: `The result contains ${selected.length} rows`,
          hint: null,
        }, 406);
      }
      return jsonResponse(selected[0], 200);
    }
    return jsonResponse(selected, 200);
  }

  if (req.method === "POST") {
    const parsed = await req.json();
    const incoming = Array.isArray(parsed) ? parsed as Row[] : [parsed as Row];
    const inserted: Row[] = [];
    for (const raw of incoming) {
      const row: Row = { ...raw };
      if (table === "conversations" && row.conversation_id == null) row.conversation_id = uuid();
      if (table === "messages" && row.message_id == null) row.message_id = ++messageClock;
      if (row.message_date == null) {
        row.message_date = new Date(Date.UTC(2025, 4, 9, 0, 0, messageClock)).toISOString();
      }
      const constraint = table === "conversations" ? validateConversation(row) : validateMessage(row);
      if (constraint) return constraint;
      if (!rlsAllows(table, "insert", row, actor)) {
        return pgError(401, "42501", "new row violates row-level security policy");
      }
      store.push(row);
      inserted.push(row);
    }
    if (!returnsRows) return new Response(null, { status: 201 });
    const selected = inserted.map((row) => project(row, url.searchParams.get("select")));
    if (wantsObject) {
      if (selected.length !== 1) {
        return jsonResponse({
          code: "PGRST116",
          message: "JSON object requested, multiple (or no) rows returned",
          details: `The result contains ${selected.length} rows`,
          hint: null,
        }, 406);
      }
      return jsonResponse(selected[0], 201);
    }
    return jsonResponse(selected, 201);
  }

  return pgError(405, "PGRST117", "method not allowed");
}

function chatCompletionResponse(content: string): Response {
  return jsonResponse({
    choices: [{ message: { role: "assistant", content } }],
  }, 200);
}

async function installOutbound() {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
    let bodyText = "";
    if (typeof init?.body === "string") bodyText = init.body;
    else if (init?.body instanceof Uint8Array) bodyText = new TextDecoder().decode(init.body);

    const parsed = new URL(url);
    if (parsed.hostname === "supabase.test") {
      if (parsed.pathname.startsWith("/auth/")) {
        return jsonResponse({}, 200);
      }
      const req = new Request(url, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : bodyText });
      return await handleRest(req);
    }

    if (parsed.hostname === "huggingface.co" && parsed.pathname.startsWith("/api/models/")) {
      return jsonResponse({
        inferenceProviderMapping: {
          "hf-inference": {
            providerId: MODEL_ID,
            status: "live",
            task: "conversational",
          },
        },
      }, 200);
    }

    if (parsed.hostname === "router.huggingface.co" && parsed.pathname.endsWith("/v1/chat/completions")) {
      if (hfDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, hfDelayMs));
      const body = bodyText ? JSON.parse(bodyText) : {};
      modelCalls.push({ url, authorization: headers.get("authorization") ?? "", body });
      return chatCompletionResponse("What’s another subject or activity you enjoy?");
    }

    if (parsed.hostname === "api-inference.huggingface.co" && parsed.pathname.startsWith("/models/")) {
      if (hfDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, hfDelayMs));
      const body = bodyText ? JSON.parse(bodyText) : {};
      modelCalls.push({ url, authorization: headers.get("authorization") ?? "", body });
      return jsonResponse([{ generated_text: "Paris" }], 200);
    }

    return await realFetch(input, init);
  };
}

async function gateway(req: Request, handler: Handler): Promise<Response> {
  if (req.method !== "OPTIONS") {
    try {
      const authHeader = req.headers.get("authorization");
      if (!authHeader) throw new Error("Missing authorization header");
      const [bearer, token] = authHeader.split(" ");
      if (bearer !== "Bearer") throw new Error("Auth header is not 'Bearer {token}'");
      if (!await verifyJWT(token)) {
        return jsonResponse({ msg: "Invalid JWT" }, 401);
      }
    } catch (error) {
      return jsonResponse({ msg: String(error) }, 401);
    }
  }
  return await handler(req);
}

function post(body: unknown, token: string): Request {
  return new Request("http://localhost/onboarding", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

function callsFor(marker: string): ModelCall[] {
  return modelCalls.filter((call) => JSON.stringify(call.body).includes(marker));
}

function rowsFor(userId: string): { conversations: number; messages: number } {
  return {
    conversations: conversations.filter((row) => row.user_id === userId).length,
    messages: messages.filter((row) => row.user_id === userId).length,
  };
}

function nonSystem(call: ModelCall): { role?: string; content?: string }[] {
  const body = call.body as { messages?: { role?: string; content?: string }[] };
  return (body.messages ?? []).filter((message) => message.role !== "system");
}

let onboarding: Handler;
let mistral: Handler;
let anonKey = "";
let serviceRoleKey = "";

async function userToken(sub: string): Promise<string> {
  users.add(sub);
  return await signToken({ role: "authenticated", sub });
}

Deno.env.set("SUPABASE_URL", SUPABASE_URL);
Deno.env.set("HF_API_KEY", HF_API_KEY);
Deno.env.set("ONBOARD_HF_MODEL", MODEL_ID);

await installOutbound();
serviceRoleKey = await signToken({ role: "service_role" });
anonKey = await signToken({ role: "anon" });
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", serviceRoleKey);

await import("./index.ts");
await import("../hf-mistral-test/index.ts");
const loaded = takeHandlers();
if (loaded.length !== 2) {
  throw new Error(`expected both function handlers, got ${loaded.length}`);
}
onboarding = loaded[0];
mistral = loaded[1];

Deno.test("gateway rejects a missing or wrongly signed bearer before the function runs", async () => {
  const before = modelCalls.length;
  const missing = await gateway(
    new Request("http://localhost/onboarding", { method: "POST", body: "{}" }),
    onboarding,
  );
  const forged = await signToken({ role: "authenticated", sub: crypto.randomUUID() }, new TextEncoder().encode("different-placeholder-secret-32-bytes"));
  const bad = await gateway(post({ user_id: crypto.randomUUID(), response: "hi" }, forged), onboarding);
  if (missing.status !== 401 || bad.status !== 401) {
    throw new Error(`gateway statuses ${missing.status} ${bad.status}`);
  }
  if (modelCalls.length !== before) {
    throw new Error("gateway forwarded a request that failed JWT verification");
  }
});

Deno.test("onboarding rejects the public anon key before any model call or write", async () => {
  const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  users.add(userId);
  const before = rowsFor(userId);
  const callsBefore = modelCalls.length;
  const res = await gateway(post({ user_id: userId, response: "science" }, anonKey), onboarding);
  const spent = modelCalls.slice(callsBefore).filter((call) => call.url.includes("/v1/chat/completions"));
  const after = rowsFor(userId);
  if (spent.length !== 0 || after.conversations !== before.conversations || after.messages !== before.messages) {
    throw new Error(
      `anon key reached the model or the database (status ${res.status}, model calls ${spent.length}, conversations ${after.conversations}, messages ${after.messages})`,
    );
  }
});

Deno.test("onboarding initial greeting also rejects the public anon key", async () => {
  const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
  users.add(userId);
  const before = rowsFor(userId);
  const callsBefore = modelCalls.length;
  await gateway(post({ user_id: userId }, anonKey), onboarding);
  const after = rowsFor(userId);
  if (modelCalls.length !== callsBefore || after.conversations !== before.conversations || after.messages !== before.messages) {
    throw new Error("initial greeting spent the model key or wrote a row for an anon caller");
  }
});

Deno.test("onboarding ignores the body account id", async () => {
  const userA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
  const userB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
  const tokenA = await userToken(userA);
  users.add(userB);
  const conversationId = uuid();
  conversations.push({
    conversation_id: conversationId,
    user_id: userB,
    topic_type: "onboard",
    challenge_id: null,
  });
  messages.push({
    message_id: ++messageClock,
    conversation_id: conversationId,
    user_id: userB,
    sender_type: "student",
    message_type: "onboard_interests",
    message: "secret-hobby-of-b",
    topic: "onboarding",
    message_date: new Date(Date.UTC(2025, 4, 9, 0, 0, messageClock)).toISOString(),
  });
  const beforeB = rowsFor(userB);
  const callsBefore = modelCalls.length;
  await gateway(post({ user_id: userB, response: "hello-from-a" }, tokenA), onboarding);
  const fresh = modelCalls.slice(callsBefore).filter((call) => call.url.includes("/v1/chat/completions"));
  const leaked = fresh.some((call) => JSON.stringify(call.body).includes("secret-hobby-of-b"));
  const afterB = rowsFor(userB);
  if (leaked || afterB.conversations !== beforeB.conversations || afterB.messages !== beforeB.messages) {
    throw new Error("request authorized as A loaded or extended B's transcript");
  }
  const actedOnSomeoneElse = fresh.some((call) => {
    const body = JSON.stringify(call.body);
    return body.includes("secret-hobby-of-b") || (body.includes("hello-from-a") && messages.some((row) => row.user_id === userB && row.message === "hello-from-a"));
  });
  if (actedOnSomeoneElse) {
    throw new Error("model call was not limited to the account in the JWT");
  }
});

Deno.test("a signed-in account can complete one onboarding session and the next call does not spend the key", async () => {
  const userId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
  const token = await userToken(userId);
  const marker = "rate-limit-reply";
  for (let i = 0; i < MAX_MODEL_CALLS_PER_HOUR; i++) {
    const res = await gateway(post({ user_id: userId, response: `${marker}-${i}` }, token), onboarding);
    if (res.status !== 200) throw new Error(`call ${i + 1} status ${res.status}: ${await res.text()}`);
  }
  const spent = callsFor(marker).length;
  if (spent !== MAX_MODEL_CALLS_PER_HOUR) {
    throw new Error(`expected ${MAX_MODEL_CALLS_PER_HOUR} model calls for one session, saw ${spent}`);
  }
  const before = rowsFor(userId);
  const callsBefore = modelCalls.length;
  const blocked = await gateway(post({ user_id: userId, response: `${marker}-overflow` }, token), onboarding);
  const wrote = rowsFor(userId).messages !== before.messages || rowsFor(userId).conversations !== before.conversations;
  const called = modelCalls.length !== callsBefore;
  if (called || wrote) {
    throw new Error(
      `call ${MAX_MODEL_CALLS_PER_HOUR + 1} still spent the key or wrote a row (status ${blocked.status}, called ${called}, wrote ${wrote})`,
    );
  }
});

Deno.test("parallel calls cannot pass the hourly cap by overlapping the check and the model call", async () => {
  const userId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc2";
  const token = await userToken(userId);
  const marker = "burst-reply";
  hfDelayMs = 30;
  try {
    await Promise.all(
      Array.from({ length: MAX_MODEL_CALLS_PER_HOUR * 2 }, (_, i) =>
        gateway(post({ user_id: userId, response: `${marker}-${i}` }, token), onboarding)
      ),
    );
  } finally {
    hfDelayMs = 0;
  }
  const spent = callsFor(marker).length;
  if (spent > MAX_MODEL_CALLS_PER_HOUR) {
    throw new Error(`burst produced ${spent} model calls; cap is ${MAX_MODEL_CALLS_PER_HOUR}`);
  }
});

Deno.test("the model receives only the most recent messages", async () => {
  const userId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
  const token = await userToken(userId);
  const marker = "history-reply";
  const first = `${marker}-0`;
  for (let i = 0; i < 5; i++) {
    const res = await gateway(post({ user_id: userId, response: `${marker}-${i}` }, token), onboarding);
    if (res.status !== 200) throw new Error(`history call ${i + 1} status ${res.status}: ${await res.text()}`);
  }
  const last = callsFor(marker).at(-1);
  if (!last) throw new Error("no model call recorded");
  const sent = nonSystem(last);
  const contents = sent.map((message) => message.content ?? "");
  if (sent.length > MAX_NON_SYSTEM_MESSAGES || contents.includes(first)) {
    throw new Error(
      `model saw ${sent.length} non-system messages and ${contents.includes(first) ? "included" : "omitted"} the oldest reply`,
    );
  }
});

Deno.test("a user jwt can open the greeting, and that call counts toward the same hourly cap", async () => {
  const userId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
  const token = await userToken(userId);
  const callsBefore = modelCalls.length;
  const opened = await gateway(post({ user_id: userId }, token), onboarding);
  if (opened.status !== 200) throw new Error(`greeting status ${opened.status}: ${await opened.text()}`);
  const greetingCalls = modelCalls.slice(callsBefore).filter((call) => call.url.includes("/v1/chat/completions"));
  if (greetingCalls.length !== 1) throw new Error(`greeting made ${greetingCalls.length} model calls`);
  if (greetingCalls[0].authorization !== `Bearer ${HF_API_KEY}`) {
    throw new Error("greeting did not use the server model key");
  }
  for (let i = 0; i < MAX_MODEL_CALLS_PER_HOUR - 1; i++) {
    const res = await gateway(post({ user_id: userId, response: `greet-follow-${i}` }, token), onboarding);
    if (res.status !== 200) throw new Error(`follow-up ${i + 1} status ${res.status}`);
  }
  const before = rowsFor(userId);
  const overflowBefore = modelCalls.length;
  await gateway(post({ user_id: userId, response: "greet-overflow" }, token), onboarding);
  if (modelCalls.length !== overflowBefore || rowsFor(userId).messages !== before.messages) {
    throw new Error("greeting plus follow-ups exceeded the cap and another model call was still made");
  }
});

Deno.test("hf-mistral-test rejects the public anon key before calling the model", async () => {
  const before = modelCalls.length;
  await gateway(new Request("http://localhost/hf-mistral-test", {
    method: "POST",
    headers: { authorization: `Bearer ${anonKey}` },
  }), mistral);
  const spent = modelCalls.slice(before).filter((call) => call.url.includes("api-inference.huggingface.co"));
  if (spent.length !== 0) throw new Error("anon key spent the model key on hf-mistral-test");
});

Deno.test("hf-mistral-test caps model calls for a signed-in account, including a burst", async () => {
  const userId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
  const token = await userToken(userId);
  const before = modelCalls.length;
  for (let i = 0; i < MAX_MODEL_CALLS_PER_HOUR; i++) {
    const res = await gateway(new Request("http://localhost/hf-mistral-test", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }), mistral);
    if (res.status !== 200) throw new Error(`hf-mistral call ${i + 1} status ${res.status}: ${await res.text()}`);
  }
  const spent = modelCalls.slice(before).filter((call) => call.url.includes("api-inference.huggingface.co"));
  if (spent.length !== MAX_MODEL_CALLS_PER_HOUR) {
    throw new Error(`expected ${MAX_MODEL_CALLS_PER_HOUR} hf-mistral calls, saw ${spent.length}`);
  }
  const overflowBefore = modelCalls.length;
  await gateway(new Request("http://localhost/hf-mistral-test", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  }), mistral);
  if (modelCalls.length !== overflowBefore) {
    throw new Error("hf-mistral-test spent the key past the hourly cap");
  }

  const burstUser = "ffffffff-ffff-4fff-8fff-fffffffffff2";
  const burstToken = await userToken(burstUser);
  const burstBefore = modelCalls.length;
  hfDelayMs = 30;
  try {
    await Promise.all(
      Array.from({ length: MAX_MODEL_CALLS_PER_HOUR * 2 }, () =>
        gateway(new Request("http://localhost/hf-mistral-test", {
          method: "POST",
          headers: { authorization: `Bearer ${burstToken}` },
        }), mistral)
      ),
    );
  } finally {
    hfDelayMs = 0;
  }
  const burst = modelCalls.slice(burstBefore).filter((call) => call.url.includes("api-inference.huggingface.co"));
  if (burst.length > MAX_MODEL_CALLS_PER_HOUR) {
    throw new Error(`hf-mistral burst produced ${burst.length} model calls`);
  }
});
