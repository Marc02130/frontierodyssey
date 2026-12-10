// One function instance. Module state, including the hourly limiter map, is
// private to this worker. The database lives in the parent.

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { getHandler } from "./serve_capture.ts";
import { receiveDbResult, setActiveRequest } from "./shared_supabase.ts";
import type { DbResult, ProviderCall } from "./protocol.ts";

const PLACEHOLDER_HF_KEY = "placeholder-hf-api-key";
const HF_PACKAGE = "https://esm.sh/@huggingface/inference@3.10.0";

Deno.env.set("SUPABASE_URL", "http://127.0.0.1");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "placeholder-service-role");
Deno.env.set("HF_API_KEY", PLACEHOLDER_HF_KEY);
Deno.env.set("ONBOARD_HF_MODEL", "placeholder-org/placeholder-model");

let calls: ProviderCall[] = [];

function installFetch(): void {
  const expectedAuth = `Bearer ${PLACEHOLDER_HF_KEY}`;
  globalThis.fetch = async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("huggingface.co") && url.includes("/api/models/")) {
      return Response.json({
        inferenceProviderMapping: {
          "hf-inference": {
            providerId: "placeholder-model",
            status: "live",
            task: "conversational",
          },
        },
      });
    }
    const inference = url.startsWith("https://api-inference.huggingface.co/") || url.includes("/chat/completions");
    if (!inference) {
      return Response.json({ error: "unexpected fetch" }, { status: 599 });
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const bodyText = typeof init?.body === "string" ? init.body : "";
    calls.push({
      url,
      serverKey: headers.get("authorization") === expectedAuth,
      fixedPrompt: bodyText.includes("What is the capital of France?"),
    });
    if (url.includes("/chat/completions")) {
      return Response.json({ choices: [{ message: { content: "A short mentor reply." } }] });
    }
    return Response.json([{ generated_text: "Paris" }]);
  };
}

async function localModule(absPath: string): Promise<string> {
  const source = await Deno.readTextFile(absPath);
  const stripped = source.replace(/^\s*import type\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, "");
  if (stripped === source) return pathToFileURL(absPath).href;
  const copy = await Deno.makeTempFile({ prefix: "quota-dep-", suffix: ".ts" });
  await Deno.writeTextFile(copy, stripped);
  return pathToFileURL(copy).href;
}

function rewrite(source: string, sourceDir: string, localHrefs: Map<string, string>): string {
  const serve = new URL("./serve_capture.ts", import.meta.url).href;
  const supabase = new URL("./shared_supabase.ts", import.meta.url).href;
  let out = source
    .replaceAll('from "serve"', `from ${JSON.stringify(serve)}`)
    .replaceAll("from 'serve'", `from ${JSON.stringify(serve)}`)
    .replaceAll('from "@supabase/supabase-js"', `from ${JSON.stringify(supabase)}`)
    .replaceAll("from '@supabase/supabase-js'", `from ${JSON.stringify(supabase)}`)
    .replaceAll('from "@huggingface/inference"', `from ${JSON.stringify(HF_PACKAGE)}`)
    .replaceAll("from '@huggingface/inference'", `from ${JSON.stringify(HF_PACKAGE)}`);
  out = out.replace(/from\s+(['"])(\.[^'"]+)\1/g, (_match, _quote, spec) => {
    const abs = resolve(sourceDir, spec);
    const href = localHrefs.get(abs);
    if (!href) throw new Error(`local module was not prepared: ${abs}`);
    return `from ${JSON.stringify(href)}`;
  });
  return out;
}

type Handler = (req: Request) => Response | Promise<Response>;

let handlerPromise: Promise<Handler> | null = null;

async function load(entryPath: string): Promise<Handler> {
  installFetch();
  const source = await Deno.readTextFile(entryPath);
  const sourceDir = resolve(entryPath, "..");
  const localHrefs = new Map<string, string>();
  for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const abs = resolve(sourceDir, match[1]);
    localHrefs.set(abs, await localModule(abs));
  }
  const rewritten = rewrite(source, sourceDir, localHrefs);
  const generated = await Deno.makeTempFile({ prefix: "quota-instance-", suffix: ".ts" });
  await Deno.writeTextFile(generated, rewritten);
  await import(pathToFileURL(generated).href);
  return getHandler();
}

function redact(body: string): string {
  return body.replaceAll(PLACEHOLDER_HF_KEY, "HF_API_KEY").slice(0, 300);
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  try {
    if (msg.type === "db-response") {
      receiveDbResult(msg.opId as number, msg.result as DbResult);
      return;
    }
    if (msg.type === "init") {
      handlerPromise = load(msg.entryPath as string);
      await handlerPromise;
      self.postMessage({ type: "ready" });
      return;
    }
    if (msg.type === "invoke") {
      const handler = await handlerPromise!;
      calls = [];
      setActiveRequest(msg.requestId as string);
      const request = new Request(`http://function.local${msg.path}`, {
        method: msg.method,
        headers: msg.headers,
        body: msg.body,
      });
      const response = await handler(request);
      const body = redact(await response.text());
      self.postMessage({
        type: "result",
        requestId: msg.requestId,
        status: response.status,
        body,
        calls,
      });
    }
  } catch (error) {
    self.postMessage({
      type: "error",
      requestId: msg.requestId ?? null,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
