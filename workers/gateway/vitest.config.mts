// SPDX-License-Identifier: AGPL-3.0-only
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { workerTestConfig } from "@g3/testing/config";

// The team bar the gateway serves is built from @g3/ui (packages/team-bar), as wrangler's [build]
// does before dev and deploy: the tests don't run that, so it's built here.
execSync("pnpm --filter @g3/team-bar build", { stdio: "ignore" });

// Each app's worker is a stub that says which app got the request, at what path, and with which
// cookie and identity headers.
const echo = (app: string) => (request: Request) => {
  const url = new URL(request.url);
  const h = request.headers;
  // As Cloudflare's static files answer it.
  if (url.pathname.endsWith("/index.html")) {
    return new Response(null, { status: 307, headers: { Location: "/" } });
  }
  return Response.json({
    app,
    host: url.hostname,
    path: `${url.pathname}${url.search}`,
    cookie: h.get("Cookie"),
    team: h.get("X-Team-Id"),
    user: h.get("X-User-Id"),
    sessionType: h.get("X-Session-Type"),
    roles: h.get("X-User-Roles"),
  });
};

// Two teams, and G3ID knows a session for a member of each (an admin of 1648, a student of 4242).
// The public demo's team (frc9999) has every app.
const teams = ["frc1648", "frc4242", "frc9999"];
const sessions: Record<string, object> = {
  ours: { id: "u-ours", teamId: "frc1648", sessionType: "oauth", isAdmin: true, isMentor: false },
  theirs: { id: "u-theirs", teamId: "frc4242", sessionType: "oauth", isAdmin: false },
  kiosk: { id: "u-kiosk", teamId: "frc4242", sessionType: "pin", isAdmin: false },
  visitor: { id: "demo-9999-01", teamId: "frc9999", sessionType: "oauth", isAdmin: false },
  // A box's display showing Pit's Monitor, which also reads from Schedule.
  display: {
    id: "u-ours",
    teamId: "frc1648",
    sessionType: "display",
    isAdmin: false,
    displayApp: "pit",
    displayApps: ["pit", "schedule"],
  },
};

const g3id = (request: Request) => {
  const url = new URL(request.url);
  if (url.pathname === "/api/auth/me") {
    const session = (request.headers.get("Cookie") ?? "").match(/g3_session=([^;]*)/)?.[1] ?? "";
    const me = sessions[session];
    return me ? Response.json(me) : Response.json({ error: "Unauthorized." }, { status: 401 });
  }
  // Members' sessions on a team's own apps (G3ID's routes/external-apps.ts): the code
  // "good-<slug>" opens session "s-good", which is a member of any team's app; anything else isn't.
  const appSession = url.pathname.match(
    /^\/api\/internal\/teams\/([^/]+)\/app-sessions(\/check)?$/,
  );
  if (appSession && request.method === "POST") {
    return (async () => {
      const body = (await request.json()) as { slug: string; code?: string; session?: string };
      if (!appSession[2]) {
        return body.code === `good-${body.slug}`
          ? Response.json({ session: "s-good", maxAge: 2592000 })
          : Response.json({ error: "The code is wrong or has expired." }, { status: 400 });
      }
      if (body.session === "s-broken") return new Response("down", { status: 500 });
      if (body.session !== "s-good")
        return Response.json({ error: "No such session." }, { status: 401 });
      return Response.json({
        member: { id: "u-ours", name: "Zoë <Admin>", email: "zoe@example.org", roles: ["admin"] },
        token: `t-${appSession[1]}-${body.slug}`,
        expiresIn: 900,
      });
    })();
  }
  // Team 4242 has its own brand color; the others answer without one.
  if (url.pathname === "/api/team/ui" && request.headers.get("X-Team-Id") === "frc4242") {
    return Response.json({ light: { accent: "#1f6feb" } });
  }
  return echo("G3ID")(request);
};

// Orders serves its real manifest and icon files, like its worker's assets.
const ordersPublic = new URL("../../apps/orders/public/", import.meta.url);
const orders = (request: Request) => {
  const path = new URL(request.url).pathname;
  if (path === "/manifest.webmanifest" || path === "/icon-192.png") {
    return new Response(readFileSync(new URL(`.${path}`, ordersPublic)));
  }
  return echo("ORDERS")(request);
};

// The platform knows which teams exist, and which apps they have on: 4242 has only sign-in, its
// home and Orders; 1648's answer has no app list (a platform from before the app library), so it
// has every app.
// FTC team 4242 is another team than FRC team 4242, with every app. FRC 5555 moved to FTC 5555
// (it changed program), and 6666 is moving now.
const ftcTeams = ["ftc4242", "ftc5555"];
// Team 1648's own apps on its own servers (docs/roadmap/connections.md): Stats answers, Down's
// server doesn't, Loop's address is one of the platform's (which the gateway refuses), Big answers
// with more than the gateway passes on. FTC 5555 (which moved from FRC 5555) has Stats too.
const external = (slug: string, serverUrl: string, name = slug) => ({
  slug,
  name,
  serverUrl,
  openTo: "everyone",
  gatewaySecret: `secret-${slug}`,
});
const externalApps: Record<string, object[]> = {
  frc1648: [
    external("stats", "https://stats.example.org/base", "Robot <Stats>"),
    external("down", "https://down.example.org"),
    external("loop", "https://1648.frcgearbox.com"),
    external("big", "https://big.example.org"),
    // Switched off by a Gearbox operator.
    { ...external("off", "https://stats.example.org", "Bad App"), switchedOff: true },
  ],
  ftc5555: [external("stats", "https://stats.example.org")],
};

const platform = (request: Request) => {
  const path = new URL(request.url).pathname;
  const ownApps = path.match(/^\/api\/internal\/teams\/(.+)\/external-apps$/)?.[1];
  if (ownApps !== undefined) return Response.json({ apps: externalApps[ownApps] ?? [] });
  const team = path.match(/^\/api\/teams\/(.+)$/)?.[1];
  if (team !== undefined) {
    if (ftcTeams.includes(team)) return Response.json({ id: team, program: "ftc" });
    if (team === "frc5555") {
      return Response.json({ error: "No such team.", movedTo: "ftc5555" }, { status: 404 });
    }
    if (team === "frc6666") return Response.json({ id: team, moving: true, apps: ["orders"] });
    if (!teams.includes(team)) return Response.json({ error: "No such team." }, { status: 404 });
    return Response.json(
      team === "frc4242" ? { id: team, apps: ["id", "portal", "orders"] } : { id: team },
    );
  }
  return echo("PLATFORM")(request);
};

export default workerTestConfig({
  // Anything the gateway passes on reaches "the internet": here, an echo, except one dead host.
  outbound: (request) => {
    const url = new URL(request.url);
    // Cloudflare's answer when a hostname has nothing behind it.
    if (url.hostname.startsWith("dead."))
      return new Response("Origin unreachable", { status: 530 });
    // A team's own app's server: says what it got, and tries to set cookies it may not.
    if (url.hostname === "stats.example.org") {
      const headers = new Headers({ "Clear-Site-Data": '"cookies"' });
      headers.append("Set-Cookie", "own=1; Path=/; Secure");
      headers.append("Set-Cookie", "wide=1; Domain=frcgearbox.com; Path=/");
      headers.append("Set-Cookie", "__Host-g3_session=evil; Path=/; Secure");
      // Its icon: no image if it was sent who's signed in or a cookie, which it never should be.
      if (url.pathname === "/base/favicon.ico") {
        const told = request.headers.has("X-Gearbox-Member") || request.headers.has("Cookie");
        headers.set("Content-Type", told ? "text/plain" : "image/png");
        return new Response(new Uint8Array([137, 80, 78, 71]), { headers });
      }
      if (url.pathname.endsWith("/moved")) {
        headers.set("Location", "https://example.com/elsewhere");
        return new Response(null, { status: 302, headers });
      }
      return Response.json(
        {
          app: "external",
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(request.headers),
        },
        { headers },
      );
    }
    // Cloudflare's answer when it can't reach a server.
    if (url.hostname === "down.example.org") return new Response("Timed out", { status: 522 });
    if (url.hostname === "big.example.org") {
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (sent++ >= 30) controller.close();
            else controller.enqueue(chunk);
          },
        }),
      );
    }
    return Response.json({ app: "origin", host: url.hostname, port: url.port, path: url.pathname });
  },
  services: {
    ...Object.fromEntries(
      [
        "PORTAL",
        "SHOP",
        "PIT",
        "EDGE",
        "SCOUTING",
        "SKILL_TREE",
        "ATTENDANCE",
        "INVENTORY",
        "SCHEDULE",
        "NETWORK",
      ].map((binding) => [binding, echo(binding)]),
    ),
    ORDERS: orders,
    G3ID: g3id,
    PLATFORM: platform,
  },
});
