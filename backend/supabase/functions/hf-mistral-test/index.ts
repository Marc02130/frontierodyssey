import { serve } from "serve";
import { createClient } from "@supabase/supabase-js";
import { authenticatedUser, reserveModelCall, tooManyRequests } from "../_shared/model_quota.ts";

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

serve(async (req) => {
  const user = await authenticatedUser(req, supabase);
  if (!user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (user.appRole !== "admin") {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const HF_API_KEY = Deno.env.get("HF_API_KEY");
  if (!HF_API_KEY) {
    return new Response("Missing Hugging Face API key", { status: 500 });
  }

  let allowed: boolean;
  try {
    allowed = await reserveModelCall(supabase, user.id, "hf-mistral-test");
  } catch {
    return new Response(JSON.stringify({ error: "Failed to check usage" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!allowed) return tooManyRequests({});

  const body = {
    inputs: "What is the capital of France?",
    parameters: {
      // You can add model parameters here if needed
      max_new_tokens: 64,
    },
  };

  try {
    const response = await fetch(
      "https://api-inference.huggingface.co/models/mistralai/Mistral-7B-Instruct-v0.3",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${HF_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      return new Response(error, { status: response.status });
    }

    const result = await response.json();
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});
