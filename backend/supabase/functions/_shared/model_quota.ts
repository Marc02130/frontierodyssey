import type { SupabaseClient } from '@supabase/supabase-js';

export const MODEL_CALLS_PER_HOUR = 8;
export const MODEL_QUOTA_WINDOW_MS = 60 * 60 * 1000;

// Unverified payload, used only to refuse tokens that could never be a user
// session (the anon and service-role keys) before any call to the auth server.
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

// Returns the account id from a verified user session token, or null. The anon
// and service-role keys carry no `sub` and are rejected without leaving the
// function, and nothing from the request body is consulted.
export async function authenticatedUserId(req: Request, supabase: SupabaseClient): Promise<string | null> {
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
    return claims.sub;
  } catch {
    return null;
  }
}

// Check and record happen in one synchronous step, so overlapping requests in
// the same instance cannot both pass on the last free slot.
export function createHourlyLimiter(limit = MODEL_CALLS_PER_HOUR, windowMs = MODEL_QUOTA_WINDOW_MS) {
  const calls = new Map<string, number[]>();
  return function tryAcquire(key: string): boolean {
    const now = Date.now();
    const recent = (calls.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      calls.set(key, recent);
      return false;
    }
    recent.push(now);
    calls.set(key, recent);
    if (calls.size > 10_000) {
      for (const [k, times] of calls) {
        if (times.every((t) => now - t >= windowMs)) calls.delete(k);
      }
    }
    return true;
  };
}

export function tooManyRequests(headers: Record<string, string>, body: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error: 'Too many requests', ...body }), {
    status: 429,
    headers: { ...headers, 'Content-Type': 'application/json', 'Retry-After': String(MODEL_QUOTA_WINDOW_MS / 1000) },
  });
}
