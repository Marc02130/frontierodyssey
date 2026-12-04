import { serve } from "serve";
import { createClient } from "@supabase/supabase-js";
import { authenticatedUser, reserveModelCall, tooManyRequests } from "../_shared/model_quota.ts";

// Operator-only smoke test. The gateway accepts the public anon key and any user
// session, so neither is a credential here: every request must carry the
// separate HF_SMOKE_TEST_SECRET, and the function is disabled while it is unset.
// A request that presents the secret must also be an admin session, and the
// shared model_calls counter records the attempt before the provider is called.
const SECRET_HEADER = "x-smoke-test-secret";
const MIN_SECRET_LENGTH = 32;
const HF_MODEL_URL =
  "https://api-inference.huggingface.co/models/mistralai/Mistral-7B-Instruct-v0.3";

let supabase: ReturnType<typeof createClient> | undefined;

function db(): ReturnType<typeof createClient> {
  if (!supabase) {
    supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  }
  return supabase;
}

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function hasSmokeTestSecret(req: Request): Promise<boolean> {
  const expected = Deno.env.get("HF_SMOKE_TEST_SECRET");
  const provided = req.headers.get(SECRET_HEADER);
  if (!expected || expected.length < MIN_SECRET_LENGTH || !provided) return false;
  const [a, b] = await Promise.all([sha256(expected), sha256(provided)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

serve(async (req) => {
  if (!(await hasSmokeTestSecret(req))) return json({ error: "Not found" }, 404);

  const user = await authenticatedUser(req, db());
  if (!user) return json({ error: "Unauthorized" }, 401);
  if (user.appRole !== "admin") return json({ error: "Forbidden" }, 403);

  const HF_API_KEY = Deno.env.get("HF_API_KEY");
  if (!HF_API_KEY) return json({ error: "Server misconfigured" }, 500);

  let allowed: boolean;
  try {
    allowed = await reserveModelCall(db(), user.id, "hf-mistral-test");
  } catch {
    return json({ error: "Failed to check usage" }, 500);
  }
  if (!allowed) return tooManyRequests({});

  const body = {
    inputs: "What is the capital of France?",
    parameters: {
      max_new_tokens: 64,
    },
  };

  try {
    const response = await fetch(HF_MODEL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${HF_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      await response.body?.cancel();
      console.error("hf-mistral-test upstream status", response.status);
      return json({ error: "Upstream request failed", status: response.status }, 502);
    }

    const result = await response.json();
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("hf-mistral-test request failed", error instanceof Error ? error.message : error);
    return json({ error: "Upstream request failed" }, 502);
  }
});
