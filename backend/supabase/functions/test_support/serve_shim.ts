// Test stand-in for https://deno.land/std@0.224.0/http/server.ts `serve`.
// The product calls `serve(handler)` at import and never returns. Tests need the
// handler itself so they can drive it. This module records that handler and
// does not listen.

export type Handler = (
  request: Request,
  connInfo?: unknown,
) => Response | Promise<Response>;

const handlers: Handler[] = [];

export function serve(handler: Handler): Promise<void> {
  handlers.push(handler);
  return Promise.resolve();
}

export function takeHandlers(): Handler[] {
  return handlers.splice(0, handlers.length);
}
