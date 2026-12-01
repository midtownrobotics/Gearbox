// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for Edge's internal service routes (workers/edge/src/routes/service-calls.ts), for
// Network's tests: door sounds answer as if a box ran them, saying what reached it (its path and
// body's size), and anything else (the Network box) is down. Runs in the test runner, so it keeps
// nothing between calls: what it was sent comes back in its answer.

/** A team whose network data is still in Edge's database (lib/import.ts copies it). */
export const OLD_TEAM = "frc8888";

/** Edge's rows for OLD_TEAM, as its /network-rows route answers them (Drizzle's names). */
const OLD_ROWS: Record<string, Record<string, unknown>[]> = {
  net_settings: [
    {
      teamId: OLD_TEAM,
      capBytes: 50_000_000_000,
      cycleStartDay: 9,
      updatedAt: 1,
      enforce: 1,
      dnsHardening: 0,
      stateVersion: 4,
      timeZone: "America/New_York",
      appliedStateVersion: 4,
    },
  ],
  net_clients: [
    {
      teamId: OLD_TEAM,
      mac: "02:00:00:00:88:01",
      hostname: "old-laptop",
      displayName: "Old laptop",
      lastIp: "192.168.50.5",
      isInfrastructure: 0,
      firstSeenAt: 1,
      lastSeenAt: 2,
    },
  ],
  net_blocklists: [
    {
      id: 880,
      teamId: OLD_TEAM,
      name: "Games",
      action: "block",
      rateKbps: null,
      enabled: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  net_blocklist_domains: [{ teamId: OLD_TEAM, blocklistId: 880, domain: "games.example.com" }],
  net_site_usage_daily: [
    {
      teamId: OLD_TEAM,
      mac: "02:00:00:00:88:01",
      ts: 1,
      site: "old.example.com",
      dlBytes: 10,
      ulBytes: 1,
    },
  ],
};

export async function edgeStub(request: Request) {
  const url = new URL(request.url);
  if (url.pathname === "/api/internal/network-teams") return Response.json({ teams: [OLD_TEAM] });
  const rows = url.pathname.match(/^\/api\/internal\/teams\/([^/]+)\/network-rows\/([a-z_]+)$/);
  if (rows) {
    const after = Number(url.searchParams.get("after")) || 0;
    const all = (rows[1] === OLD_TEAM ? (OLD_ROWS[rows[2]] ?? []) : []).map((row, i) => ({
      rowid: i + 1,
      ...row,
    }));
    return Response.json({ rows: all.filter((r) => r.rowid > after) });
  }
  const match = url.pathname.match(/\/services\/([^/]+)\/(call|boxes|poke)(\/.*)?$/);
  if (!match) return Response.json({ error: "Not found." }, { status: 404 });
  const [, service, kind, rest = "/"] = match;
  if (kind === "poke") return Response.json({ ok: true }, { status: 202 });
  if (decodeURIComponent(service) !== "network:door-sounds") {
    return kind === "boxes"
      ? Response.json({ boxes: [] })
      : Response.json({ error: "The edge box isn't connected right now." }, { status: 503 });
  }
  if (kind === "boxes")
    return Response.json({ boxes: [{ id: "b1", name: "Box", connected: true }] });
  const body = request.method === "GET" ? 0 : (await request.arrayBuffer()).byteLength;
  return Response.json(
    {
      ok: true,
      sounds: [],
      submissions: [],
      submission: { status: "pending" },
      reached: `${request.method} ${rest}${url.search}`,
      size: body,
    },
    { status: request.method === "POST" && rest === "/submissions" ? 201 : 200 },
  );
}
