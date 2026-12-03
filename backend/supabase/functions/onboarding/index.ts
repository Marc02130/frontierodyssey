// Import required modules
import { serve } from 'serve';
import { InferenceClient } from '@huggingface/inference';
import { createClient } from '@supabase/supabase-js';
import { onboardingPrompt } from './prompts.ts';
import {
  authenticatedUserId,
  createHourlyLimiter,
  MODEL_CALLS_PER_HOUR,
  MODEL_QUOTA_WINDOW_MS,
  tooManyRequests,
} from '../_shared/model_quota.ts';

// Environment variables
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const HF_API_KEY = Deno.env.get('HF_API_KEY')!;
const ONBOARD_HF_MODEL = Deno.env.get('ONBOARD_HF_MODEL')!;

// Non-system messages sent to the model per call, including the new reply.
const MAX_HISTORY_MESSAGES = 8;

// CORS headers
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// Initialize clients
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const hf = new InferenceClient(HF_API_KEY);
const tryAcquireModelCall = createHourlyLimiter();

// Validate input
function validateInput(response: unknown): { valid: boolean, error?: string } {
  if (response && (typeof response !== 'string' || response.length > 250 || response.trim().length === 0)) {
    return { valid: false, error: 'Invalid response' };
  }
  return { valid: true };
}

// Main handler
serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  let user_id: string | null = null;
  let response: string | undefined;

  try {
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    user_id = await authenticatedUserId(req, supabase);
    if (!user_id) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    // Parse request; any user_id in the body is ignored in favour of the token's account.
    const body = await req.json();
    response = body.response;

    const validation = validateInput(response);
    if (!validation.valid) {
      return new Response(JSON.stringify({ error: validation.error }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    // Get or create conversation
    const { data: existing, error: convError } = await supabase
      .from('conversations')
      .select('conversation_id')
      .eq('user_id', user_id)
      .eq('topic_type', 'onboard')
      .order('conversation_start_date', { ascending: true })
      .limit(1);
    if (convError) throw new Error('Failed to load conversation');
    let conversation = existing?.[0];
    if (!conversation) {
      const { data, error } = await supabase
        .from('conversations')
        .insert([{ user_id, topic_type: 'onboard' }])
        .select('conversation_id')
        .single();
      if (error) throw new Error('Failed to create conversation');
      conversation = data;
    }

    // Without a reply, only the opening greeting of an empty conversation calls the model.
    if (!response) {
      const { data: prior, error: priorError } = await supabase
        .from('messages')
        .select('message_id')
        .eq('conversation_id', conversation.conversation_id)
        .limit(1);
      if (priorError) throw new Error('Failed to fetch messages');
      if (prior && prior.length > 0) {
        return new Response(JSON.stringify({ error: 'Invalid response' }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        });
      }
      if (!tryAcquireModelCall(user_id)) return tooManyRequests(CORS_HEADERS, { is_complete: false });

      const chatMessages = [{ role: 'system', content: onboardingPrompt }];
      const hfResult = await hf.chatCompletion({
        provider: 'hf-inference',
        model: ONBOARD_HF_MODEL,
        messages: chatMessages,
        max_tokens: 50,
        temperature: 0.7,
      });
      const aiMessage = hfResult.choices?.[0]?.message?.content?.trim() || 'What’s a subject or hobby you love? 😊';
      // Store only the AI message
      const { error } = await supabase.from('messages').insert([
        {
          conversation_id: conversation.conversation_id,
          user_id,
          sender_type: 'ai',
          message_type: 'onboard_interests',
          message: aiMessage,
          is_draft: true,
          topic: 'onboarding',
        },
      ]);
      if (error) throw new Error('Failed to initialize messages');
      return new Response(JSON.stringify({ message: aiMessage, is_complete: false }), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    if (!tryAcquireModelCall(user_id)) return tooManyRequests(CORS_HEADERS, { is_complete: false });

    // Store the reply before calling the model, then count this account's replies in the
    // last hour. Each request counts after its own insert has committed, so the request
    // that pushes the account past the cap always sees it, across function instances too.
    const { data: reserved, error: reserveError } = await supabase
      .from('messages')
      .insert([
        {
          conversation_id: conversation.conversation_id,
          user_id,
          sender_type: 'student',
          message_type: 'onboard_interests',
          message: response,
          is_draft: true,
          topic: 'onboarding',
        },
      ])
      .select('message_id')
      .single();
    if (reserveError || !reserved) throw new Error('Failed to store messages');

    const { data: recentReplies, error: quotaError } = await supabase
      .from('messages')
      .select('message_id')
      .eq('user_id', user_id)
      .eq('topic', 'onboarding')
      .eq('sender_type', 'student')
      .gte('message_date', new Date(Date.now() - MODEL_QUOTA_WINDOW_MS).toISOString())
      .limit(MODEL_CALLS_PER_HOUR + 1);
    if (quotaError) throw new Error('Failed to check usage');
    if ((recentReplies?.length ?? 0) > MODEL_CALLS_PER_HOUR) {
      return tooManyRequests(CORS_HEADERS, { is_complete: false });
    }

    // Fetch only the most recent history
    const { data: recent, error: msgError } = await supabase
      .from('messages')
      .select('message_id, sender_type, message')
      .eq('conversation_id', conversation.conversation_id)
      .order('message_date', { ascending: false })
      .limit(MAX_HISTORY_MESSAGES);
    if (msgError) throw new Error('Failed to fetch messages');
    const history = (recent ?? [])
      .filter((m) => m.message_id !== reserved.message_id)
      .slice(0, MAX_HISTORY_MESSAGES - 1)
      .reverse();

    // Build chat messages
    const chatMessages = [{ role: 'system', content: onboardingPrompt }];
    history.forEach(m => {
      chatMessages.push({ role: m.sender_type === 'student' ? 'user' : 'assistant', content: m.message });
    });
    chatMessages.push({ role: 'user', content: response });

    // Call Hugging Face API
    const hfResult = await hf.chatCompletion({
      provider: 'hf-inference',
      model: ONBOARD_HF_MODEL,
      messages: chatMessages,
      max_tokens: 50,
      temperature: 0.7,
    });

    const aiMessage = hfResult.choices?.[0]?.message?.content?.trim() || 'What’s another subject or activity you enjoy? 😊';

    // Store the AI message
    const { error: insertError } = await supabase.from('messages').insert([
      {
        conversation_id: conversation.conversation_id,
        user_id,
        sender_type: 'ai',
        message_type: 'onboard_interests',
        message: aiMessage,
        is_draft: true,
        topic: 'onboarding',
      },
    ]);
    if (insertError) throw new Error('Failed to store messages');

    return new Response(JSON.stringify({ message: aiMessage, is_complete: false }), {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('Error:', {
      message: err.message,
      user_id: user_id || 'unknown',
      response: response || 'none',
    });
    return new Response(
      JSON.stringify({ error: 'Server error', message: 'What’s another subject or activity you enjoy? 😊', is_complete: false }),
      { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }
});
