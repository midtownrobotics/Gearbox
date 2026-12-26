// SPDX-License-Identifier: AGPL-3.0-only
import { workerTestConfig } from "@g3/testing/config";

/** A stand-in for Network's worker: says what Edge passed on to it (routes/service-calls.ts). */
async function networkStub(request: Request) {
  const url = new URL(request.url);
  return Response.json(
    {
      path: url.pathname + url.search,
      team: request.headers.get("X-Team-Id"),
      box: request.headers.get("X-Edge-Box-Id"),
      agentVersion: request.headers.get("X-G3-Agent-Version"),
      body: request.method === "GET" ? null : await request.text(),
    },
    { headers: { "X-G3-State-Version": "7" } },
  );
}

/** Teams whose app an operator switched off: set by the tests with POST /__off/<team>. */
const switchedOff = new Set<string>();

/**
 * A stand-in for the platform's registry: every team has one external app, "stats", whose server is
 * stats.example.org, with the gateway secret `gw-<team>`.
 */
function platformStub(request: Request) {
  const match = new URL(request.url).pathname.match(
    /^\/api\/internal\/teams\/([^/]+)\/external-apps$/,
  );
  if (!match) return Response.json({ error: "Not stubbed" }, { status: 404 });
  const team = decodeURIComponent(match[1]);
  return Response.json({
    apps: [
      {
        slug: "stats",
        name: "Robot Stats",
        serverUrl: "https://stats.example.org",
        gatewaySecret: `gw-${team}`,
        switchedOff: switchedOff.has(team),
      },
    ],
  });
}

// The stats app's server (outbound fetches): its service list, set per team by the tests with
// POST /__list/<team>, a bundle, and its calls out, which answer what they were sent. A request
// without the team's gateway secret gets 403.
const lists = new Map<string, unknown>();
const BUNDLE = "console.log('scale');\n";
async function statsServer(request: Request) {
  const url = new URL(request.url);
  if (url.hostname !== "stats.example.org") return new Response("Not stubbed", { status: 502 });
  if (url.pathname.startsWith("/__off/")) {
    switchedOff.add(decodeURIComponent(url.pathname.slice(7)));
    return Response.json({ ok: true });
  }
  if (url.pathname.startsWith("/__list/")) {
    lists.set(decodeURIComponent(url.pathname.slice(8)), await request.json());
    return Response.json({ ok: true });
  }
  const team = request.headers.get("X-Gearbox-Team") ?? "";
  if (request.headers.get("X-Gearbox-Gateway") !== `gw-${team}`) {
    return new Response("Forbidden", { status: 403 });
  }
  if (url.pathname === "/.well-known/gearbox/services.json") {
    const list = lists.get(team);
    return list === undefined ? new Response("Not found", { status: 404 }) : Response.json(list);
  }
  if (url.pathname === "/bundles/scale.js") return new Response(BUNDLE);
  if (url.pathname.startsWith("/gearbox/edge/")) {
    return Response.json({
      path: url.pathname + url.search,
      team,
      box: request.headers.get("X-Gearbox-Box"),
      body: request.method === "GET" ? null : await request.text(),
    });
  }
  return new Response("Not found", { status: 404 });
}

export default workerTestConfig({
  d1: "EDGE_DB",
  // Pit's stand-in is Network's: it says what Edge passed on.
  services: { NETWORK: networkStub, PIT: networkStub, PLATFORM: platformStub },
  outbound: statsServer,
  vars: { EDGE_AGENT_URL: "" },
});
