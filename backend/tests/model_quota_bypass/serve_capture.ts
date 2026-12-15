// Stands in for https://deno.land/std@0.224.0/http/server.ts `serve`, which
// registers the request handler and listens. The tests invoke that handler
// directly so each worker is one function instance and no socket is opened.

type Handler = (req: Request) => Response | Promise<Response>;

let handler: Handler | null = null;

export function serve(next: Handler): void {
  if (handler) throw new Error("serve() was called twice in one instance");
  handler = next;
}

export function getHandler(): Handler {
  if (!handler) throw new Error("function module did not register a handler");
  return handler;
}
