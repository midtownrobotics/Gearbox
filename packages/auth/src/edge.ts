// SPDX-License-Identifier: AGPL-3.0-only

// An app's services on the team's edge boxes (docs/roadmap/edge.md, E.6), for the app's worker:
//
//   const print = edgeService(c.env, teamId, "shop:print");
//   await print.boxes();                           // [{ id, name, connected }]
//   await print.fetch("/printers", { box: id });   // that box's answer, as the service gave it
//   await print.poke();                            // its boxes: something changed
//
// Through the worker's EDGE service binding to Edge's /api/internal routes
// (workers/edge/src/routes/service-calls.ts), which only workers reach. The app checks who may do
// what before calling: Edge only carries the call. Paths are the service's own (Edge adds its
// bundle's name). With no box running the service, a call answers 503 with `code: "no_box"`; a box
// that's offline or slow, 503 with Edge's message.

export type EdgeServiceBox = { id: string; name: string; connected: boolean };

export type EdgeServiceInit = RequestInit & {
  /** A box running the service; without one, its one box (or the first connected of many). */
  box?: string;
  /** How long to wait for the box (default 15 s). */
  timeoutMs?: number;
};

const noEdge = () =>
  Response.json(
    { error: "Edge isn't set up for this app.", code: "no_box" as const },
    { status: 503 },
  );

export function edgeService(env: { EDGE?: Fetcher }, teamId: string, service: string) {
  const base = `http://edge/api/internal/teams/${encodeURIComponent(teamId)}/services/${encodeURIComponent(service)}`;
  return {
    /** The team's boxes running the service (none when Edge can't be asked). */
    async boxes(): Promise<EdgeServiceBox[]> {
      if (!env.EDGE) return [];
      const res = await env.EDGE.fetch(`${base}/boxes`).catch(() => null);
      if (!res?.ok) return [];
      return ((await res.json()) as { boxes: EdgeServiceBox[] }).boxes;
    },
    /**
     * Tells every box running the service that something changed (the box asks again for its
     * services, and they fetch their state). Best-effort: a box that's offline catches up later.
     */
    async poke(): Promise<void> {
      if (!env.EDGE) return;
      await env.EDGE.fetch(`${base}/poke`, { method: "POST" });
    },
    /** Calls the service at `path` (and its query), on `init.box` or the service's box. */
    async fetch(path: string, init: EdgeServiceInit = {}): Promise<Response> {
      if (!env.EDGE) return noEdge();
      const { box, timeoutMs, ...rest } = init;
      const url = new URL(`${base}/call${path.startsWith("/") ? path : `/${path}`}`);
      if (box) url.searchParams.set("box", box);
      // Written so both the Workers and Bun type definitions accept it (the edge agent sees it).
      const headers = new Headers(rest.headers as Record<string, string> | undefined);
      if (timeoutMs) headers.set("X-G3-Timeout", String(timeoutMs));
      return env.EDGE.fetch(new Request(url.toString(), { ...rest, headers }));
    },
  };
}
