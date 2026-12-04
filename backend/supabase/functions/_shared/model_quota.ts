import type { SupabaseClient } from '@supabase/supabase-js';

export const MODEL_CALLS_PER_HOUR = 8;
export const MODEL_QUOTA_WINDOW_MS = 60 * 60 * 1000;

export type VerifiedUser = {
  id: string;
  // From `app_metadata`, which only the service role can change. `user_metadata`
  // is writable by the user and must never grant a role.
  appRole: string | null;
};

// Unverified payload, used only to refuse tokens that could never be a user
// session (the anon and service-role keys, and malformed tokens) before any
// call to the auth server.
function unverifiedClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

// Returns the account behind a verified user session token, or null. The anon
// and service-role keys carry no `sub` and are rejected without leaving the
// function, and nothing from the request body is consulted.
export async function authenticatedUser(req: Request, supabase: SupabaseClient): Promise<VerifiedUser | null> {
  const match = /^Bearer\s+(\S+)$/.exec(req.headers.get('Authorization') ?? '');
  if (!match) return null;
  const unverified = unverifiedClaims(match[1]);
  if (!unverified || unverified.role !== 'authenticated' || typeof unverified.sub !== 'string' || !unverified.sub) {
    return null;
  }
  try {
    const { data, error } = await supabase.auth.getClaims(match[1]);
    const claims = data?.claims;
    if (error || !claims) return null;
    if (claims.role !== 'authenticated' || typeof claims.sub !== 'string' || !claims.sub) return null;
    const appRole = (claims.app_metadata as Record<string, unknown> | undefined)?.role;
    return { id: claims.sub, appRole: typeof appRole === 'string' ? appRole : null };
  } catch {
    return null;
  }
}

export async function authenticatedUserId(req: Request, supabase: SupabaseClient): Promise<string | null> {
  return (await authenticatedUser(req, supabase))?.id ?? null;
}

// Records one model call for `userId` under `scope` in the shared `model_calls`
// table, then counts that account's calls in the window. The row is committed
// before the count, so whichever request's row pushes the account past the cap
// sees it, on every function instance. Call this immediately before the
// provider and do not call the provider unless it returns true. Rejected
// attempts keep their row and count toward the window.
export async function reserveModelCall(
  supabase: SupabaseClient,
  userId: string,
  scope: string,
  limit = MODEL_CALLS_PER_HOUR,
  windowMs = MODEL_QUOTA_WINDOW_MS,
): Promise<boolean> {
  const { error: insertError } = await supabase
    .from('model_calls')
    .insert([{ user_id: userId, function_name: scope }]);
  if (insertError) throw new Error('Failed to record model usage');

  const { data, error } = await supabase
    .from('model_calls')
    .select('id')
    .eq('user_id', userId)
    .eq('function_name', scope)
    .gte('created_at', new Date(Date.now() - windowMs).toISOString())
    .limit(limit + 1);
  if (error) throw new Error('Failed to check model usage');
  return (data?.length ?? 0) <= limit;
}

export function tooManyRequests(headers: Record<string, string>, body: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error: 'Too many requests', ...body }), {
    status: 429,
    headers: { ...headers, 'Content-Type': 'application/json', 'Retry-After': String(MODEL_QUOTA_WINDOW_MS / 1000) },
  });
}
