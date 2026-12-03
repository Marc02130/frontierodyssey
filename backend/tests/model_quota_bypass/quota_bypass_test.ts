// Spec for the per-instance model cap.
//
// Each worker loads the real function module, so it has its own limiter map.
// Workers share only the database behind the service-role client the function
// constructs. A provider call is the fetch to the Hugging Face inference API.
// The model-test and onboarding-greeting tests fail until that fetch is capped
// by a count every instance can see, committed before the fetch. Two instances
// that both read the count before either write commits must still stay inside
// the cap. The onboarding-reply tests pass already: that path stores the reply
// and counts it before calling the provider.
//
// Run from the repository root:
//   deno test --allow-env --allow-net --allow-read --allow-write \
//     backend/tests/model_quota_bypass/quota_bypass_test.ts

import { resolve } from "node:path";
import { SharedDb } from "./db.ts";
import type { InvokeResult } from "./protocol.ts";

const quotaSource = Deno.readTextFileSync(
  new URL("../../supabase/functions/_shared/model_quota.ts", import.meta.url),
);
const capMatch = /export const MODEL_CALLS_PER_HOUR = (\d+)/.exec(quotaSource);
if (!capMatch) throw new Error("MODEL_CALLS_PER_HOUR is missing from model_quota.ts");
const MODEL_CALLS_PER_HOUR = Number(capMatch[1]);

const ROOT = resolve(new URL("../../../", import.meta.url).pathname);
const ENTRIES: Record<string, string> = {
  "hf-mistral-test": resolve(ROOT, "backend/supabase/functions/hf-mistral-test/index.ts"),
  onboarding: resolve(ROOT, "backend/supabase/functions/onboarding/index.ts"),
};

const STUDENT_TOKEN = "placeholder-student-access-token";
const STUDENT_ID = "11111111-1111-4111-8111-111111111111";
const TIMEOUT_MS = 20_000;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

class Instance {
  private constructor(
    private readonly worker: Worker,
    private readonly pending: Map<string, Deferred<InvokeResult>>,
    private readonly db: SharedDb,
  ) {}

  static async open(db: SharedDb, entry: keyof typeof ENTRIES): Promise<Instance> {
    const worker = new Worker(new URL("./worker.ts", import.meta.url).href, { type: "module" });
    const pending = new Map<string, Deferred<InvokeResult>>();
    const ready = deferred<void>();
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === "ready") {
        ready.resolve();
        return;
      }
      if (msg.type === "error") {
        const error = new Error(msg.message ?? "worker error");
        ready.reject(error);
        const waiter = msg.requestId ? pending.get(msg.requestId) : undefined;
        waiter?.reject(error);
        return;
      }
      if (msg.type === "db") {
        void db.dispatch(msg.requestId, msg.op).then((result) => {
          worker.postMessage({ type: "db-response", opId: msg.opId, result });
        });
        return;
      }
      if (msg.type === "result") {
        db.noteFinished(msg.requestId);
        const waiter = pending.get(msg.requestId);
        pending.delete(msg.requestId);
        waiter?.resolve(msg as InvokeResult);
      }
    };
    worker.onerror = (event) => {
      const error = new Error(event.message || "worker failed");
      ready.reject(error);
      for (const waiter of pending.values()) waiter.reject(error);
    };
    worker.postMessage({ type: "init", entryPath: ENTRIES[entry] });
    try {
      await withTimeout(ready.promise, `load ${entry}`);
    } catch (error) {
      worker.terminate();
      throw error;
    }
    return new Instance(worker, pending, db);
  }

  invoke(input: { method?: string; path?: string; headers?: Record<string, string>; body?: string | null }, requestId = crypto.randomUUID()): Promise<InvokeResult> {
    const waiter = deferred<InvokeResult>();
    this.pending.set(requestId, waiter);
    this.worker.postMessage({
      type: "invoke",
      requestId,
      method: input.method ?? "POST",
      path: input.path ?? "/",
      headers: input.headers ?? {},
      body: input.body ?? null,
    });
    return withTimeout(waiter.promise, requestId);
  }

  terminate(): void {
    this.worker.terminate();
  }
}

function studentDb(): SharedDb {
  const db = new SharedDb();
  db.session(STUDENT_TOKEN, {
    role: "authenticated",
    sub: STUDENT_ID,
    app_metadata: {},
  });
  return db;
}

function studentHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${STUDENT_TOKEN}`,
    "Content-Type": "application/json",
  };
}

function modelTestRequest(): { method: string; headers: Record<string, string>; body: string } {
  return { method: "POST", headers: studentHeaders(), body: "{}" };
}

function providerCount(results: InvokeResult[]): number {
  return results.reduce((sum, result) => sum + result.calls.length, 0);
}

function assertCallShape(entry: string, result: InvokeResult): void {
  for (const call of result.calls) {
    assert(call.serverKey, "inference request did not authenticate with HF_API_KEY");
    if (entry === "hf-mistral-test") {
      assert(
        call.url === "https://api-inference.huggingface.co/models/mistralai/Mistral-7B-Instruct-v0.3",
        `model-test called ${call.url}`,
      );
      assert(call.fixedPrompt, "model-test called the provider without its fixed prompt");
    } else {
      assert(call.url.includes("/chat/completions"), `onboarding called ${call.url}`);
    }
  }
}

function assertNoEarlyProviderCall(result: InvokeResult): void {
  if (result.status !== 200) {
    assert(
      result.calls.length === 0,
      `status ${result.status} still called the provider (${result.calls.length}): ${result.body}`,
    );
  }
}

async function terminate(instances: Instance[]): Promise<void> {
  for (const instance of instances) instance.terminate();
}

Deno.test("model-test: a request without a verified user session does not call the provider", async () => {
  const db = studentDb();
  const instance = await Instance.open(db, "hf-mistral-test");
  try {
    const missing = await instance.invoke({ method: "POST", headers: {}, body: "{}" });
    const anon = "placeholder-anon-key";
    db.session(anon, { role: "anon" });
    const anonResult = await instance.invoke({
      method: "POST",
      headers: { Authorization: `Bearer ${anon}` },
      body: "{}",
    });
    const service = "placeholder-service-role-token";
    db.session(service, { role: "service_role" });
    const serviceResult = await instance.invoke({
      method: "POST",
      headers: { Authorization: `Bearer ${service}` },
      body: "{}",
    });
    for (const result of [missing, anonResult, serviceResult]) {
      assert(result.status === 401, `expected 401, got ${result.status}: ${result.body}`);
      assert(result.calls.length === 0, "rejected request called the provider");
    }
  } finally {
    await terminate([instance]);
  }
});

Deno.test("model-test: one instance stops at the hourly cap before calling the provider", async () => {
  const db = studentDb();
  const instance = await Instance.open(db, "hf-mistral-test");
  try {
    const results: InvokeResult[] = [];
    for (let i = 0; i < MODEL_CALLS_PER_HOUR + 1; i++) {
      const result = await instance.invoke(modelTestRequest());
      assertCallShape("hf-mistral-test", result);
      assertNoEarlyProviderCall(result);
      results.push(result);
    }
    const total = providerCount(results);
    assert(
      total <= MODEL_CALLS_PER_HOUR,
      `one instance made ${total} provider calls`,
    );
    assert(
      results[MODEL_CALLS_PER_HOUR].calls.length === 0,
      "the call past the cap still reached the provider",
    );
  } finally {
    await terminate([instance]);
  }
});

Deno.test("model-test: a fresh instance does not start its hourly cap over", async () => {
  const db = studentDb();
  const first = await Instance.open(db, "hf-mistral-test");
  const second = await Instance.open(db, "hf-mistral-test");
  try {
    const results: InvokeResult[] = [];
    for (let i = 0; i < MODEL_CALLS_PER_HOUR; i++) {
      const result = await first.invoke(modelTestRequest());
      assertCallShape("hf-mistral-test", result);
      assertNoEarlyProviderCall(result);
      results.push(result);
    }
    const extra = await second.invoke(modelTestRequest());
    assertCallShape("hf-mistral-test", extra);
    assertNoEarlyProviderCall(extra);
    const total = providerCount(results) + extra.calls.length;
    assert(
      total <= MODEL_CALLS_PER_HOUR,
      `fresh instance reset the cap: ${total} provider calls for one student`,
    );
    assert(extra.calls.length === 0, "fresh instance called the provider after the cap was exhausted");
  } finally {
    await terminate([first, second]);
  }
});

Deno.test("model-test: two instances cannot both spend the last hourly slot", async () => {
  const db = studentDb();
  const first = await Instance.open(db, "hf-mistral-test");
  const second = await Instance.open(db, "hf-mistral-test");
  try {
    const filled: InvokeResult[] = [];
    for (let i = 0; i < MODEL_CALLS_PER_HOUR - 1; i++) {
      const result = await first.invoke(modelTestRequest());
      assertCallShape("hf-mistral-test", result);
      assertNoEarlyProviderCall(result);
      filled.push(result);
    }
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    db.armRace(ids);
    const raced = await Promise.all([
      first.invoke(modelTestRequest(), ids[0]),
      second.invoke(modelTestRequest(), ids[1]),
    ]);
    for (const result of raced) {
      assertCallShape("hf-mistral-test", result);
      assertNoEarlyProviderCall(result);
    }
    const total = providerCount(filled) + providerCount(raced);
    assert(
      total <= MODEL_CALLS_PER_HOUR,
      `concurrent instances made ${total} provider calls from one remaining slot`,
    );
  } finally {
    await terminate([first, second]);
  }
});

Deno.test("onboarding reply: a fresh instance does not start its hourly cap over", async () => {
  const db = studentDb();
  const first = await Instance.open(db, "onboarding");
  const second = await Instance.open(db, "onboarding");
  try {
    const results: InvokeResult[] = [];
    for (let i = 0; i < MODEL_CALLS_PER_HOUR; i++) {
      const result = await first.invoke({
        method: "POST",
        headers: studentHeaders(),
        body: JSON.stringify({ response: `I like subject ${i}` }),
      });
      assert(result.status === 200, `reply ${i} status ${result.status}: ${result.body}`);
      assert(result.calls.length === 1, `reply ${i} made ${result.calls.length} provider calls`);
      assertCallShape("onboarding", result);
      results.push(result);
    }
    const extra = await second.invoke({
      method: "POST",
      headers: studentHeaders(),
      body: JSON.stringify({ response: "One more subject" }),
    });
    assertNoEarlyProviderCall(extra);
    assertCallShape("onboarding", extra);
    const total = providerCount(results) + extra.calls.length;
    assert(total <= MODEL_CALLS_PER_HOUR, `onboarding fresh instance made ${total} provider calls`);
    assert(extra.calls.length === 0, "onboarding fresh instance called the provider after the cap");
  } finally {
    await terminate([first, second]);
  }
});

Deno.test("onboarding reply: two instances cannot both spend the last hourly slot", async () => {
  const db = studentDb();
  const first = await Instance.open(db, "onboarding");
  const second = await Instance.open(db, "onboarding");
  try {
    const filled: InvokeResult[] = [];
    for (let i = 0; i < MODEL_CALLS_PER_HOUR - 1; i++) {
      const result = await first.invoke({
        method: "POST",
        headers: studentHeaders(),
        body: JSON.stringify({ response: `I like subject ${i}` }),
      });
      assert(result.status === 200, `reply ${i} status ${result.status}: ${result.body}`);
      assert(result.calls.length === 1, `reply ${i} made ${result.calls.length} provider calls`);
      filled.push(result);
    }
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    db.armRace(ids);
    const raced = await Promise.all([
      first.invoke({
        method: "POST",
        headers: studentHeaders(),
        body: JSON.stringify({ response: "concurrent one" }),
      }, ids[0]),
      second.invoke({
        method: "POST",
        headers: studentHeaders(),
        body: JSON.stringify({ response: "concurrent two" }),
      }, ids[1]),
    ]);
    for (const result of raced) {
      assertNoEarlyProviderCall(result);
      assertCallShape("onboarding", result);
    }
    const total = providerCount(filled) + providerCount(raced);
    assert(total <= MODEL_CALLS_PER_HOUR, `onboarding last slot was spent ${total} times`);
  } finally {
    await terminate([first, second]);
  }
});

Deno.test("onboarding greeting: fresh instances cannot each spend their own hourly cap", async () => {
  const count = MODEL_CALLS_PER_HOUR + 1;
  const db = studentDb();
  const instances: Instance[] = [];
  try {
    for (let i = 0; i < count; i++) instances.push(await Instance.open(db, "onboarding"));
    const ids = instances.map(() => crypto.randomUUID());
    db.armRace(ids);
    const results = await Promise.all(instances.map((instance, index) =>
      instance.invoke({
        method: "POST",
        headers: studentHeaders(),
        body: JSON.stringify({}),
      }, ids[index])
    ));
    for (const result of results) {
      assert(
        result.status === 200 || result.status === 400 || result.status === 429,
        `greeting status ${result.status}: ${result.body}`,
      );
      assertNoEarlyProviderCall(result);
      assertCallShape("onboarding", result);
    }
    const total = providerCount(results);
    assert(
      total <= MODEL_CALLS_PER_HOUR,
      `overlapping greeting instances made ${total} provider calls`,
    );
  } finally {
    await terminate(instances);
  }
});
