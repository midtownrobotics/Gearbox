// SPDX-License-Identifier: AGPL-3.0-only
// For app workers: each serves its app's page (static assets) and its API at /api on the same
// address. Workers' routes are written without the prefix (/requests, not /api/requests), as in
// dev, where Vite's proxy drops it; this drops it in production.
//
// Requests from other workers through service bindings use /api too (http://g3id/api/auth/me):
// in production only /api/* reaches the worker (wrangler.toml `run_worker_first`); everything
// else is the app's page. Unprefixed requests still work, which keeps tests and dev simple.
//
// A browser request from a page that may not call it (isAllowedOrigin: another team's, an external
// app's, another site's) is refused here too, not only at the gateway, in case one ever reaches a
// worker some other way. Requests without an Origin (other workers, servers, devices) pass.

import { isAllowedOrigin, isLocalHostname } from "./index.ts";

type FetchHandler<Env, Ctx> = (
  request: Request,
  env: Env,
  ctx: Ctx,
) => Response | Promise<Response>;

/** Wraps a worker's fetch handler so `/api/x` is handled as `/x`, refusing pages that may not call it. */
export function withApiPrefix<Env, Ctx>(handler: FetchHandler<Env, Ctx>): FetchHandler<Env, Ctx> {
  return (request, env, ctx) => {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (
      origin &&
      !isAllowedOrigin(origin, isLocalHostname(url.hostname), request.headers.get("X-Team-Id"))
    ) {
      return Response.json({ error: "Requests from this page aren't allowed." }, { status: 403 });
    }
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) {
      return handler(request, env, ctx);
    }
    url.pathname = url.pathname.slice("/api".length) || "/";
    return handler(new Request(url.toString(), request), env, ctx);
  };
}
