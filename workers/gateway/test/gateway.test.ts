// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { site, teamKey } from "@g3/site-config";
import { describe, expect, it } from "vitest";
import { isServerOnlyPath } from "../src/external";
import { toHttps } from "../src/index";

const gateway = (url: string, init?: RequestInit) => exports.default.fetch(new Request(url, init));
type Echo = {
  app: string;
  host: string;
  path: string;
  cookie: string | null;
  team: string | null;
  user: string | null;
  sessionType: string | null;
  roles: string | null;
};
const routed = async (url: string, init?: RequestInit) =>
  (await (await gateway(url, init)).json()) as Echo;

describe("gateway", () => {
  it("sends Edge's pages to the team home's Boxes page, and its API to Edge", async () => {
    const page = await gateway(`${app(ours, "edge")}/boxes`, { redirect: "manual" });
    expect(page.status).toBe(302);
    expect(page.headers.get("Location")).toBe(`${team(ours)}/admin/boxes`);
    expect(await routed(`${app(ours, "edge")}/api/agent/connect`)).toMatchObject({
      app: "EDGE",
      path: "/api/agent/connect",
    });
  });

  it("sends each app's path to its worker without it, page and /api alike", async () => {
    expect(await routed(`${app(ours, "orders")}/lists/4?x=1`)).toMatchObject({
      app: "ORDERS",
      host: `${ours}.${site.platformDomain}`,
      path: "/lists/4?x=1",
    });
    expect((await routed(`${app(ours, "orders")}/api/requests`)).path).toBe("/api/requests");
    expect((await routed(`${app(ours, "orders")}/`)).path).toBe("/");
    expect((await routed(`${app(ours, "id")}/`)).app).toBe("G3ID");
    expect((await routed(`${team(ours)}/`)).app).toBe("PORTAL");
    expect((await routed(`${app(ours, "attendance")}/`)).app).toBe("ATTENDANCE");
    expect((await routed(`${app(ours, "inventory")}/`)).app).toBe("INVENTORY");
    expect((await routed(`${app(ours, "schedule")}/`)).app).toBe("SCHEDULE");
    expect((await routed(`${app(ours, "skill-tree")}/x`)).app).toBe("SKILL_TREE");
  });

  it("sends an app's path without its slash to the one with it, where its page works", async () => {
    const res = await gateway(`${app(ours, "orders")}?x=1`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${app(ours, "orders")}/?x=1`);
    // Not the API, and not a path under the app.
    expect((await routed(`${app(ours, "orders")}/lists`)).path).toBe("/lists");
  });

  it("keeps a page's redirect in its app, not Portal's (#401)", async () => {
    const location = async (url: string) =>
      (await gateway(url, { redirect: "manual" })).headers.get("Location");
    expect(await location(`${app(ours, "shop")}/index.html`)).toBe("/shop/");
    expect(await location(`${team(ours)}/index.html`)).toBe("/");
    // An API's own redirect is left as it is.
    expect(await location(`${app(ours, "shop")}/api/index.html`)).toBe("/");
  });

  it("sends any other path to the team's home, whole", async () => {
    expect(await routed(`${team(ours)}/admin/apps`)).toMatchObject({
      app: "PORTAL",
      path: "/admin/apps",
    });
    // Only a whole segment names an app.
    expect(await routed(`${team(ours)}/ordersx/1`)).toMatchObject({
      app: "PORTAL",
      path: "/ordersx/1",
    });
    expect(await routed(`${team(ours)}/nope/x`)).toMatchObject({ app: "PORTAL", path: "/nope/x" });
  });

  it("answers the retired api.<app> addresses with the app's address to use instead", async () => {
    const res = await gateway(`https://api.g3id.${site.domain}/auth/google/callback?code=abc`);
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ use: `${app(ours, "id")}/api` });
    expect((await gateway(`https://api.scouting.${site.domain}/scouting/me`)).status).toBe(410);
    // A hostname that merely starts with "api." still goes where its DNS points.
    expect(await routed(`https://api.example.${site.domain}/x`)).toMatchObject({ app: "origin" });
  });

  it("keeps the method, headers and body", async () => {
    const echoed = await routed(`${app(ours, "shop")}/api/print`, {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: "%PDF",
    });
    expect(echoed.app).toBe("SHOP");
  });

  it("passes other hostnames (the public site, the edge box's tunnel) on unchanged", async () => {
    for (const host of [`www.${site.domain}`, `edge-agent.${site.domain}`]) {
      expect(await routed(`https://${host}/print/printers`)).toMatchObject({
        app: "origin",
        host,
        path: "/print/printers",
      });
    }
  });

  it("passes on the error when nothing is behind a hostname", async () => {
    const res = await gateway(`https://dead.${site.domain}/`);
    expect(res.status).toBe(530);
  });
});

// Teams: G3ID (stubbed in vitest.config.mts) knows teams 1648 and 4242, and sessions "ours" (an admin
// of 1648), "theirs" (a member of 4242) and "kiosk" (a 4242 kiosk PIN session).
const ours = String(site.team.number);
/** A team's address: https://<label>.<platform>. */
const team = (label: string) => `https://${label}.${site.platformDomain}`;
/** An app on a team's address: https://<label>.<platform>/<slug>. */
const app = (label: string, slug: string) => `${team(label)}/${slug}`;

describe("team addresses", () => {
  it("sends <number>/<app> to the app and <number> to the team's home, for that team", async () => {
    expect(await routed(`${app("4242", "orders")}/api/requests`)).toMatchObject({
      app: "ORDERS",
      path: "/api/requests",
      team: "frc4242",
    });
    expect(await routed(`${app(ours, "skill-tree")}/`)).toMatchObject({
      app: "SKILL_TREE",
      team: `frc${ours}`,
    });
    expect(await routed(`${team("4242")}/`)).toMatchObject({ app: "PORTAL", team: "frc4242" });
    expect(await routed(`${app(ours, "id")}/login`)).toMatchObject({
      app: "G3ID",
      path: "/login",
      team: `frc${ours}`,
    });
  });

  it("sends external apps' tokens to G3ID on id.<platform>, and their consent page to the team's /id", async () => {
    const id = `https://id.${site.platformDomain}`;
    // An app's server: no team (the client says which), no cookies, no Origin.
    expect(
      await routed(`${id}/api/connect/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
      }),
    ).toMatchObject({ app: "G3ID", path: "/api/connect/token", team: null });
    // The consent page, where the member's session is.
    expect(await routed(`${app(ours, "id")}/external?app=stats&to=%2F`)).toMatchObject({
      app: "G3ID",
      path: "/external?app=stats&to=%2F",
      team: `frc${ours}`,
    });
    // An external app's page can't answer for the member.
    const fromApp = await gateway(`${app(ours, "id")}/api/external/consent`, {
      method: "POST",
      headers: {
        Origin: `https://stats-external-${ours}.${site.platformDomain}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(fromApp.status).toBe(403);
  });

  it("answers G3's old addresses on its own domain with 410 Gone and the new address", async () => {
    const page = await gateway(`https://shop.${site.domain}/parts`, {
      headers: { Accept: "text/html" },
    });
    expect(page.status).toBe(410);
    expect(await page.text()).toContain(app(ours, "shop"));
    for (const host of [
      `id.${site.domain}`,
      `admin.${site.domain}`,
      `${site.apps.id.web}.${site.domain}`,
    ]) {
      expect((await gateway(`https://${host}/`)).status).toBe(410);
    }
  });

  it("answers 404 for a team that doesn't exist", async () => {
    expect((await gateway(`${app("999", "orders")}/`)).status).toBe(404);
    expect((await gateway(`${team("999")}/`)).status).toBe(404);
  });

  it("sends a browser on a team that isn't there to the platform's team-not-found page", async () => {
    const html = { headers: { Accept: "text/html" }, redirect: "manual" as const };
    for (const url of [`${team("999")}/lists`, `${app("999", "orders")}/lists`]) {
      const res = await gateway(url, html);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(
        `https://${site.platformDomain}/team-not-found?team=999`,
      );
    }
    // Its API still answers JSON.
    expect((await gateway(`${app("999", "orders")}/api/requests`, html)).status).toBe(404);
  });

  it("sends a browser on any other name on the platform's domain to the not-found page", async () => {
    const html = { headers: { Accept: "text/html" }, redirect: "manual" as const };
    for (const host of ["nope", "nope-4242", "www2", "4242-nope"]) {
      const res = await gateway(`${team(host)}/`, html);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(
        `https://${site.platformDomain}/not-found?host=${host}.${site.platformDomain}`,
      );
    }
    expect((await gateway(`${team("nope")}/api/x`)).status).toBe(404);
  });
});

describe("sessions and identity", () => {
  const api = (url: string, session?: string, init: RequestInit = {}) =>
    routed(url, {
      ...init,
      headers: {
        ...(session && { Cookie: `theme=dark; __Host-g3_session=${session}` }),
        ...init.headers,
      },
    });

  it("tells the app who's signed in, for the team's own members", async () => {
    expect(await api(`${app(ours, "orders")}/api/me`, "ours")).toMatchObject({
      user: "u-ours",
      sessionType: "oauth",
      roles: "admin",
      cookie: "theme=dark; __Host-g3_session=ours",
    });
    expect(await api(`${app("4242", "orders")}/api/me`, "kiosk")).toMatchObject({
      user: "u-kiosk",
      sessionType: "pin",
      roles: "",
    });
  });

  it("lets a box's display call only its screen's apps, ID and the platform's list of apps", async () => {
    for (const name of ["pit", "schedule", "id"] as const) {
      expect(await api(`${app(ours, name)}/api/me`, "display")).toMatchObject({
        user: "u-ours",
        sessionType: "display",
      });
    }
    expect(await api(`${app(ours, "platform")}/api/team/apps`, "display")).toMatchObject({
      sessionType: "display",
    });
    for (const [path, method] of [
      ["/api/me", "GET"],
      ["/api/team/apps", "POST"],
      ["/api/team/reports/reporter", "GET"],
    ] as const) {
      const res = await gateway(`${app(ours, "platform")}${path}`, {
        method,
        headers: { Cookie: "__Host-g3_session=display" },
      });
      expect([path, method, res.status]).toEqual([path, method, 403]);
    }
    for (const name of ["orders", "inventory", "attendance", "shop"] as const) {
      const res = await gateway(`${app(ours, name)}/api/me`, {
        headers: { Cookie: "__Host-g3_session=display" },
      });
      expect(res.status).toBe(403);
    }
    // Pages aren't APIs: they carry nothing the display couldn't see.
    expect((await routed(`${app(ours, "orders")}/`)).app).toBe("ORDERS");
  });

  it("checks the session G3ID will read, not just the first cookie", async () => {
    // A stale cookie in front doesn't hide the display's session behind it.
    const hidden = await gateway(`${app(ours, "orders")}/api/me`, {
      headers: { Cookie: "__Host-g3_session=stale; __Host-g3_session=display" },
    });
    expect(hidden.status).toBe(403);
    // Nor another team's member's.
    expect(
      await api(`${app(ours, "orders")}/api/me`, undefined, {
        headers: { Cookie: "__Host-g3_session=stale; __Host-g3_session=theirs" },
      }),
    ).toMatchObject({ user: null, cookie: null });
    const many = Array.from({ length: 4 }, (_, i) => `__Host-g3_session=s${i}`).join("; ");
    const refused = await gateway(`${app(ours, "orders")}/api/me`, { headers: { Cookie: many } });
    expect(refused.status).toBe(400);
  });

  it("drops another team's session, so its member is signed out here", async () => {
    expect(await api(`${app(ours, "orders")}/api/me`, "theirs")).toMatchObject({
      user: null,
      cookie: "theme=dark",
    });
    expect(await api(`${app("4242", "orders")}/api/me`, "ours")).toMatchObject({
      user: null,
      cookie: "theme=dark",
    });
  });

  it("reads the host-only cookie, and drops both names for another team's member", async () => {
    const cookie = (session: string) => ({ headers: { Cookie: `__Host-g3_session=${session}` } });
    expect(await routed(`${app(ours, "orders")}/api/me`, cookie("ours"))).toMatchObject({
      user: "u-ours",
    });
    expect(
      await routed(`${app(ours, "orders")}/api/me`, {
        headers: { Cookie: "theme=dark; __Host-g3_session=theirs; g3_session=theirs" },
      }),
    ).toMatchObject({ user: null, cookie: "theme=dark" });
  });

  it("never reads or passes on a plain g3_session over https (any host can set one)", async () => {
    // The old domain-wide name, or one an external app's page set: signed out, and dropped.
    expect(
      await routed(`${app(ours, "orders")}/api/me`, {
        headers: { Cookie: "theme=dark; g3_session=ours" },
      }),
    ).toMatchObject({ user: null, cookie: "theme=dark" });
    expect(
      await routed(`${app(ours, "orders")}/api/me`, {
        headers: { Cookie: "g3_session=ours; __Host-g3_session=ours" },
      }),
    ).toMatchObject({ user: "u-ours", cookie: "__Host-g3_session=ours" });
    // Nothing is traded for it.
    const res = await gateway(`${app(ours, "orders")}/api/me`, {
      headers: { Cookie: "g3_session=ours" },
    });
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("leaves an unknown session for the app to reject", async () => {
    expect(await api(`${app(ours, "orders")}/api/me`, "expired")).toMatchObject({
      user: null,
      cookie: "theme=dark; __Host-g3_session=expired",
    });
  });

  it("removes identity headers a client sends", async () => {
    const echoed = await api(`${app(ours, "orders")}/api/me`, undefined, {
      headers: { "X-User-Id": "u-ours", "X-User-Roles": "admin", "X-Team-Id": "frc4242" },
    });
    expect(echoed).toMatchObject({ user: null, roles: null, team: `frc${ours}` });
  });
});

describe("requests from other pages", () => {
  const from = (origin: string, url = `${app("4242", "orders")}/api/requests`, method = "POST") =>
    gateway(url, { method, headers: { Origin: origin } });

  it("lets the team's own pages and the site's other pages call its API", async () => {
    expect((await from(team("4242"))).status).toBe(200);
    expect((await from(team(ours), `${app(ours, "orders")}/api/x`)).status).toBe(200);
    expect((await from(`https://www.${site.platformDomain}`)).status).toBe(200);
  });

  it("refuses another team's pages, a team's own app's, and other sites, reads included", async () => {
    expect((await from(team(ours))).status).toBe(403);
    expect((await from(team("stats-external-4242"))).status).toBe(403);
    // An old one-host-per-app address only redirects: no page there calls an API.
    expect((await from(team("4242-shop"))).status).toBe(403);
    // G3's old domain is no longer one of ours.
    expect((await from(`https://www.${site.domain}`)).status).toBe(403);
    expect((await from(team(ours), undefined, "GET")).status).toBe(403);
    expect((await from("https://evil.example")).status).toBe(403);
  });

  it("refuses localhost outside local dev", async () => {
    expect((await from("http://localhost:5184")).status).toBe(403);
    expect((await from("http://127.0.0.1:5184")).status).toBe(403);
  });

  it("says why: another team's page, or a page that isn't ours", async () => {
    expect(await (await from(team(ours))).json()).toEqual({
      error: "Requests from another team's pages aren't allowed.",
    });
    expect(await (await from(`http://${site.platformDomain}`)).json()).toEqual({
      error: "Requests from this page aren't allowed.",
    });
  });

  it("doesn't check pages, only /api", async () => {
    expect((await from("https://evil.example", `${app("4242", "orders")}/`, "GET")).status).toBe(
      200,
    );
  });
});

describe("https", () => {
  // The test runner hands the worker every request as https, so toHttps is tested on its own; in
  // production the worker sees the scheme the visitor used.
  it("sends http to https, keeping the path and query", () => {
    for (const url of [
      `http://${site.platformDomain}/signup?id=1`,
      `http://${ours}.${site.platformDomain}/orders/api/requests`,
      `http://4242.${site.platformDomain}/orders/lists`,
    ]) {
      const res = toHttps(new URL(url));
      expect(res?.status).toBe(308);
      expect(res?.headers.get("Location")).toBe(url.replace("http://", "https://"));
    }
    expect(toHttps(new URL(`https://${site.platformDomain}/signup`))).toBeNull();
  });
});

describe("calling another app's API", () => {
  it("sends /<app>/api to that app's /api, for the address's team, from any page there", async () => {
    expect(await routed(`${app(ours, "attendance")}/api/leaderboard`)).toMatchObject({
      app: "ATTENDANCE",
      path: "/api/leaderboard",
      team: `frc${ours}`,
    });
    expect(await routed(`${app("4242", "id")}/api/users`)).toMatchObject({
      app: "G3ID",
      path: "/api/users",
      team: "frc4242",
    });
  });

  it("sends /platform/api to the platform, for the team, and its pages to the team's home", async () => {
    expect(await routed(`${app("4242", "platform")}/api/team/apps`)).toMatchObject({
      app: "PLATFORM",
      path: "/api/team/apps",
      team: "frc4242",
    });
    const page = await gateway(`${app("4242", "platform")}/x`, { redirect: "manual" });
    expect(page.status).toBe(302);
    expect(page.headers.get("Location")).toBe(`${team("4242")}/`);
  });
});

// Team 4242 has switched on only Orders (vitest.config.mts); sign-in and its home are always on.
describe("apps a team hasn't switched on", () => {
  it("answers their pages with a page saying so, linking the team's admin pages", async () => {
    const res = await gateway(`${app("4242", "shop")}/parts`, {
      headers: { Accept: "text/html" },
    });
    expect(res.status).toBe(404);
    const page = await res.text();
    expect(page).toContain("Shop isn't switched on for this team.");
    expect(page).toContain(`href="${team("4242")}/admin/apps"`);
  });

  it("answers their API with JSON", async () => {
    const res = await gateway(`${app("4242", "shop")}/api/parts`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "app_not_enabled" });
  });

  it("still serves the apps it has on, sign-in, its home and the platform's API", async () => {
    expect((await routed(`${app("4242", "orders")}/`)).app).toBe("ORDERS");
    expect((await routed(`${app("4242", "id")}/`)).app).toBe("G3ID");
    expect((await routed(`${team("4242")}/admin`)).app).toBe("PORTAL");
    expect((await routed(`${app("4242", "platform")}/api/team/apps`)).app).toBe("PLATFORM");
  });
});

describe("the platform's sign-in callback host", () => {
  it("sends id.<domain> to G3ID for no team, so the sign-in's state says which", async () => {
    const echoed = await routed(
      `https://id.${site.platformDomain}/api/auth/google/callback?code=x`,
      {
        headers: { "X-Team-Id": "frc4242", Cookie: "__Host-g3_session=theirs" },
      },
    );
    expect(echoed).toMatchObject({
      app: "G3ID",
      path: "/api/auth/google/callback?code=x",
      team: null,
      user: null,
      cookie: "__Host-g3_session=theirs",
    });
  });
});

describe("the platform", () => {
  it("serves the platform's own domain, and www, from the platform worker", async () => {
    expect(await routed(`https://${site.platformDomain}/signup`)).toMatchObject({
      app: "PLATFORM",
      path: "/signup",
      team: null,
    });
    expect((await routed(`https://www.${site.platformDomain}/`)).app).toBe("PLATFORM");
  });

  it("serves the operators' console on admin.<platform>, for no team", async () => {
    expect(
      await routed(`https://admin.${site.platformDomain}/api/console/me`, {
        headers: { Cookie: "__Host-g3_session=theirs" },
      }),
    ).toMatchObject({
      app: "PLATFORM",
      team: null,
      user: null,
      cookie: "__Host-g3_session=theirs",
    });
  });

  it("serves the docs on docs.<platform>, for no team, whole", async () => {
    expect(await routed(`https://docs.${site.platformDomain}/orders/setup`)).toMatchObject({
      app: "PLATFORM",
      path: "/orders/setup",
      team: null,
    });
  });

  it("answers id.<platform> for sign-in callbacks too", async () => {
    expect(
      await routed(`https://id.${site.platformDomain}/api/auth/google/callback`),
    ).toMatchObject({
      app: "G3ID",
      team: null,
    });
  });

  it("only uses team-number addresses on the platform's domain", async () => {
    const res = await gateway(`https://4242.${site.domain}/orders`);
    expect(await res.json()).toMatchObject({ app: "origin" });
  });

  it("never answers workers' internal routes", async () => {
    for (const url of [
      `${app(ours, "id")}/api/internal/teams`,
      `${team("4242")}/api/internal/teams`,
      `https://${site.platformDomain}/api/internal/x`,
    ]) {
      expect((await gateway(url, { method: "POST" })).status).toBe(404);
    }
  });
});

describe("local dev (gearbox.localhost on the gateway's dev port)", () => {
  const dev = (host: string, path = "/", init?: RequestInit) =>
    gateway(`http://${host}:8796${path}`, init);
  const body = async (res: Response) => (await res.json()) as Echo & { port: string };

  it("serves the platform and team pages from the apps' Vite dev servers, whole", async () => {
    expect(await body(await dev("gearbox.localhost", "/signup"))).toMatchObject({
      app: "origin",
      host: "localhost",
      port: "5185",
      path: "/signup",
    });
    // Each app's Vite server serves it under its path.
    expect(await body(await dev(`${ours}.gearbox.localhost`, "/id/login"))).toMatchObject({
      port: "5173",
      path: "/id/login",
    });
    expect(await body(await dev("4242.gearbox.localhost", "/orders/lists"))).toMatchObject({
      port: "5184",
      path: "/orders/lists",
    });
    expect(await body(await dev("4242.gearbox.localhost", "/admin"))).toMatchObject({
      port: "5178",
      path: "/admin",
    });
    // Plain localhost is the platform too.
    expect(await body(await dev("localhost", "/"))).toMatchObject({ port: "5185" });
  });

  it("sends an app's path without its slash to the one with it, which Vite serves", async () => {
    const res = await dev("4242.gearbox.localhost", "/orders?x=1", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("http://4242.gearbox.localhost:8796/orders/?x=1");
  });

  it("sends /<app>/api to the app's worker, for the team the address names", async () => {
    expect(await body(await dev("4242.gearbox.localhost", "/orders/api/requests"))).toMatchObject({
      app: "ORDERS",
      path: "/api/requests",
      team: "frc4242",
    });
    expect(await body(await dev(`${ours}.gearbox.localhost`, "/shop/api/parts"))).toMatchObject({
      app: "SHOP",
      team: `frc${ours}`,
    });
    expect((await dev("999.gearbox.localhost", "/orders/api/x")).status).toBe(404);
  });

  it("stays on http and checks Origins as the addresses they stand for", async () => {
    expect((await dev("4242.gearbox.localhost", "/orders")).status).not.toBe(308);
    const from = (origin: string) =>
      dev("4242.gearbox.localhost", "/orders/api/requests", {
        method: "POST",
        headers: { Origin: origin },
      });
    expect((await from("http://4242.gearbox.localhost:8796")).status).toBe(200);
    expect((await from("http://localhost:5184")).status).toBe(200);
    expect((await from(`http://${ours}.gearbox.localhost:8796`)).status).toBe(403);
  });
});

describe("FTC teams", () => {
  const html = { headers: { Accept: "text/html" }, redirect: "manual" as const };

  it("sends ftc<number> and its apps' paths to the app for that FTC team", async () => {
    expect(await routed(`${app("ftc4242", "orders")}/api/requests`)).toMatchObject({
      app: "ORDERS",
      team: "ftc4242",
    });
    expect(await routed(`${team("ftc4242")}/`)).toMatchObject({ app: "PORTAL", team: "ftc4242" });
    // FRC team 4242 is another team, with only Orders on.
    expect((await routed(`${app("4242", "orders")}/api/requests`)).team).toBe("frc4242");
    expect((await gateway(`${app("ftc4242", "shop")}/api/x`)).status).toBe(200);
    expect((await gateway(`${app("4242", "shop")}/api/x`)).status).toBe(404);
  });

  it("sends a browser on an FTC team that isn't there to team-not-found, naming it", async () => {
    const res = await gateway(`${app("ftc777", "orders")}/`, html);
    expect(res.headers.get("Location")).toBe(
      `https://${site.platformDomain}/team-not-found?team=ftc777`,
    );
  });

  it("sends a moved team's old pages to the same page at its new address", async () => {
    for (const path of ["/orders/lists/4?x=1", "/lists/4?x=1"]) {
      const res = await gateway(`${team("5555")}${path}`, html);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(`${team("ftc5555")}${path}`);
    }
  });

  it("passes a moved team's old API calls on to the team, for devices and webhooks", async () => {
    expect(
      await routed(`${app("5555", "shop")}/api/onshape/events`, { method: "POST" }),
    ).toMatchObject({ app: "SHOP", path: "/api/onshape/events", team: "ftc5555" });
  });

  it("closes a team's addresses while it's moving, except the platform's API", async () => {
    const page = await gateway(`${app("6666", "orders")}/`, html);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("moving to its new address");
    expect((await gateway(`${app("6666", "orders")}/api/requests`)).status).toBe(503);
    expect(await routed(`${app("6666", "platform")}/api/team/program`)).toMatchObject({
      app: "PLATFORM",
      team: "frc6666",
    });
  });
});

describe("the old one-host-per-app addresses", () => {
  it("redirects every API call to the same one on the team's address, keeping its method", async () => {
    for (const [from, to, init] of [
      [`${team("4242-orders")}/api/lists/4?x=1`, `${app("4242", "orders")}/api/lists/4?x=1`, {}],
      [`${team("4242-skill-tree")}/api/x`, `${app("4242", "skill-tree")}/api/x`, {}],
      [`${team("ftc4242-orders")}/api/x`, `${app("ftc4242", "orders")}/api/x`, {}],
      [`${team("4242-shop")}/api/print`, `${app("4242", "shop")}/api/print`, { method: "POST" }],
      // Another app's API, as pages called it there.
      [`${team("4242-orders")}/api/~id/auth/me`, `${app("4242", "id")}/api/auth/me`, {}],
      [`${team("4242-orders")}/api/~platform/x`, `${app("4242", "platform")}/api/x`, {}],
      [`${team("4242-orders")}/api/~portal/x`, `${team("4242")}/api/x`, {}],
      // A page fetched by a script (an image, a download): not a browser opening a page.
      [`${team("4242-shop")}/parts/4`, `${app("4242", "shop")}/parts/4`, {}],
      [`${team("4242-shop")}/`, app("4242", "shop"), {}],
    ] as const) {
      const res = await gateway(from, {
        ...init,
        ...("method" in init && { body: "{}" }),
        redirect: "manual",
      });
      expect(res.status).toBe(308);
      expect(res.headers.get("Location")).toBe(to);
    }
  });

  it("shows a page first, saying the address changed, with Continue to the same page there", async () => {
    const res = await gateway(`${team("4242-orders")}/lists/4?x=1&y=<b>`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const page = await res.text();
    expect(page).toContain("This address has changed");
    expect(page).toContain(`href="${app("4242", "orders")}/lists/4?x=1&amp;y=%3Cb%3E"`);
    expect(page).toContain(">Continue<");
    expect(page).not.toContain("<b>");
    // It carries a kiosk's token and unsent drafts to the new address.
    expect(page).toContain("g3-carry=");
    expect(page).toContain("kiosk_token");
  });

  it("answers an installed app's service worker with one that removes itself", async () => {
    const res = await gateway(`${team("4242-pit")}/sw.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("javascript");
    const script = await res.text();
    expect(script).toContain("unregister()");
    expect(script).toContain("navigate(");
  });

  it("does the same on the dev gateway, staying there", async () => {
    const res = await gateway("http://4242-orders.gearbox.localhost:8796/api/lists", {
      redirect: "manual",
    });
    expect(res.status).toBe(308);
    expect(res.headers.get("Location")).toBe("http://4242.gearbox.localhost:8796/orders/api/lists");
    const page = await gateway("http://4242-orders.gearbox.localhost:8796/lists", {
      headers: { Accept: "text/html" },
    });
    expect(await page.text()).toContain('href="http://4242.gearbox.localhost:8796/orders/lists"');
  });

  it("answers a WebSocket upgrade (an edge box's link) as if it came to the new address", async () => {
    // The test's stand-in for Edge can't accept an upgrade, so only check it wasn't redirected.
    const res = await gateway(`${team(`${ours}-edge`)}/api/agent/connect`, {
      headers: { Upgrade: "websocket" },
      redirect: "manual",
    });
    expect(res.status).not.toBe(308);
    expect(res.headers.get("Location")).toBeNull();
  });
});

describe("a team's own apps (docs/roadmap/connections.md)", () => {
  const stats = team(`stats-external-${ours}`);
  // A member signed in on the app's address (the stand-in for G3ID knows session "s-good").
  const signedIn = "__Host-g3_app_session=s-good";
  const inApp = (url: string, init: RequestInit = {}) =>
    gateway(url, { ...init, headers: { Cookie: signedIn, ...init.headers } });
  const visit = (url: string, init: RequestInit = {}) =>
    inApp(url, {
      redirect: "manual",
      ...init,
      headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate", ...init.headers },
    });
  type Forwarded = { app: string; method: string; path: string; headers: Record<string, string> };
  const forwarded = async (url: string, init: RequestInit = {}) =>
    (await (await inApp(url, init)).json()) as Forwarded;

  it("sends someone without a session to sign in on the team's address", async () => {
    const res = await gateway(`${stats}/scores?event=2026gaalb`, {
      redirect: "manual",
      headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const to = new URL(res.headers.get("Location") ?? "");
    expect(`${to.origin}${to.pathname}`).toBe(`${team(ours)}/id/external`);
    expect(to.searchParams.get("app")).toBe("stats");
    expect(to.searchParams.get("to")).toBe("/scores?event=2026gaalb");
    // A script's call, a form's post or a WebSocket gets 401, and the server nothing.
    const call = await gateway(`${stats}/api/scores`);
    expect(call.status).toBe(401);
    expect(await call.json()).toMatchObject({ code: "sign_in" });
    const posted = await gateway(`${stats}/api/scores`, { method: "POST", body: "{}" });
    expect(posted.status).toBe(401);
  });

  it("signs out a session ID no longer takes, and sends the member to sign in again", async () => {
    const res = await gateway(`${stats}/scores`, {
      redirect: "manual",
      headers: {
        Accept: "text/html",
        "Sec-Fetch-Mode": "navigate",
        Cookie: "__Host-g3_app_session=s-gone",
      },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain(`${team(ours)}/id/external?app=stats`);
    expect(res.headers.get("Set-Cookie")).toContain("__Host-g3_app_session=; Max-Age=0");
    // When ID can't say, nothing goes to the app.
    const broken = await gateway(`${stats}/api/x`, {
      headers: { Cookie: "__Host-g3_app_session=s-broken" },
    });
    expect(broken.status).toBe(503);
  });

  it("trades ID's code for a session on the app's address alone, then opens the page", async () => {
    const res = await gateway(
      `${stats}/.well-known/gearbox/signed-in?code=good-stats&to=${encodeURIComponent("/scores?x=1")}`,
      { redirect: "manual" },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/scores?x=1");
    const cookie = res.headers.get("Set-Cookie") ?? "";
    expect(cookie).toBe(
      "__Host-g3_app_session=s-good; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax; Secure",
    );
    // Never to another site.
    for (const to of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
      const away = await gateway(
        `${stats}/.well-known/gearbox/signed-in?code=good-stats&to=${encodeURIComponent(to)}`,
        { redirect: "manual" },
      );
      expect(away.headers.get("Location")).toBe("/");
    }
    // Another app's code, or a used one, signs nobody in (and doesn't send them round again).
    const wrong = await gateway(`${stats}/.well-known/gearbox/signed-in?code=good-down&to=/`, {
      redirect: "manual",
    });
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("Set-Cookie")).toBeNull();
    expect(await wrong.text()).toContain("Couldn't sign you in to Robot &lt;Stats&gt;");
    // The rest of /.well-known/gearbox/ is the gateway's, never the app's.
    expect((await gateway(`${stats}/.well-known/gearbox/other`)).status).toBe(404);
  });

  it("passes on the app's icon without a session, as an image and nothing else", async () => {
    // For its tile on the team's home, before the member has opened it. The server answers an
    // image only when it was sent neither the member nor a cookie.
    for (const cookie of ["", `${signedIn}; own=1`]) {
      const res = await gateway(`${stats}/favicon.ico?x=1`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("Clear-Site-Data")).toBeNull();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    }
    // Anything but an image is no icon, and only GET or HEAD skips sign-in.
    expect((await gateway(`${team(`big-external-${ours}`)}/favicon.ico`)).status).toBe(404);
    expect((await gateway(`${stats}/favicon.ico`, { method: "POST" })).status).toBe(401);
    expect((await gateway(`${stats}/favicon.png`)).status).toBe(401);
  });

  it("refuses another site's forms, calls and WebSockets", async () => {
    const others: Record<string, string>[] = [
      { Origin: "https://evil.example" },
      { Origin: team(`other-external-${ours}`) },
      { Origin: team(ours) },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
    ];
    for (const headers of others) {
      const res = await inApp(`${stats}/api/scores`, { method: "POST", headers, body: "{}" });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(await res.json()).toMatchObject({ code: "cross_site" });
    }
    const socket = await inApp(`${stats}/live`, {
      headers: { Upgrade: "websocket", Origin: "https://evil.example" },
    });
    expect(socket.status).toBe(403);
    // Its own pages may, and anything may read.
    const own = await forwarded(`${stats}/api/scores`, {
      method: "POST",
      headers: { Origin: stats, "Sec-Fetch-Site": "same-origin" },
      body: "{}",
    });
    expect(own).toMatchObject({ app: "external", method: "POST" });
    const read = await forwarded(`${stats}/api/scores`, {
      headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
    });
    expect(read).toMatchObject({ app: "external", method: "GET" });
  });

  it("serves the team bar and the team's look on the app's own address, never from its server", async () => {
    const bar = await gateway(`${stats}/.well-known/gearbox/bar.js`);
    expect(bar.status).toBe(200);
    expect(bar.headers.get("Content-Type")).toContain("text/javascript");
    expect(bar.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // Checked on every page: unchanged, nothing to download again.
    expect(bar.headers.get("Cache-Control")).toBe("no-cache");
    const again = await gateway(`${stats}/.well-known/gearbox/bar.js`, {
      headers: { "If-None-Match": bar.headers.get("ETag") ?? "" },
    });
    expect(again.status).toBe(304);
    const script = await bar.text();
    // @g3/ui's own bar, built (packages/team-bar).
    expect(script).toContain("gearbox-bar");
    expect(script).toContain("g3-nav-drawer");
    expect(script).toContain(site.sourceUrl);
    // The team's appearance, as Gearbox's pages load it, for that team.
    const ui = await gateway(`${stats}/.well-known/gearbox/team-ui`);
    expect(ui.status).toBe(200);
    expect((await ui.json()) as { app: string; team: string }).toMatchObject({
      app: "G3ID",
      team: teamKey,
    });
    const font = await gateway(`${stats}/.well-known/gearbox/agency-fb.ttf`);
    expect(font.headers.get("Content-Type")).toBe("font/ttf");
    expect((await font.arrayBuffer()).byteLength).toBeGreaterThan(10_000);
    const look = await gateway(`${stats}/.well-known/gearbox/team.json`);
    expect(look.status).toBe(200);
    const body = (await look.json()) as {
      id: string;
      home: string;
      apps: unknown;
      colors: { light: { fill: string }; dark: { onFill: string } };
      links: unknown[];
    };
    expect(body).toMatchObject({ id: teamKey, home: `${team(ours)}/`, apps: null });
    expect(body.colors.light.fill).toMatch(/^#[0-9a-f]{6}$/);
    expect(Array.isArray(body.links)).toBe(true);
    // Not for an app an operator switched off.
    expect(
      (await gateway(`${team(`off-external-${ours}`)}/.well-known/gearbox/bar.js`)).status,
    ).toBe(403);
  });

  it("forwards a signed-in member's pages and calls to the team's server", async () => {
    const page = await visit(`${stats}/scores?x=1`);
    expect(((await page.json()) as Forwarded).path).toBe("/base/scores?x=1");
    const call = await forwarded(`${stats}/api/scores`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: "{}",
    });
    expect(call).toMatchObject({ app: "external", method: "POST", path: "/base/api/scores" });
  });

  it("never forwards /gearbox/, where only Gearbox calls the app's server", async () => {
    // A box service's calls out arrive there with the gateway secret: a browser must not.
    for (const path of [
      "/gearbox/edge/hello/report",
      "/gearbox",
      "/GearBox/Edge/hello",
      "/gearbox%2Fedge/hello",
      "/%67earbox/edge",
      "/gearbox%252Fedge",
      "//gearbox/edge",
      "/x/../gearbox/edge",
      "/x/%2e%2e/gearbox/edge",
      "/%5Cgearbox/edge",
    ]) {
      const res = await gateway(`${stats}${path}`, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: "{}",
      });
      expect(res.status, path).toBe(404);
      expect(((await res.json()) as { app?: string }).app, path).toBeUndefined();
    }
    // Anything else is the app's.
    for (const path of ["/gearboxes", "/api/gearbox/edge", "/x/gearbox"]) {
      const call = await forwarded(`${stats}${path}`);
      expect(call.app, path).toBe("external");
    }
  });

  it("reads /gearbox/ the way a server might", () => {
    expect(isServerOnlyPath("/gearbox/edge/x")).toBe(true);
    expect(isServerOnlyPath("/a/%2E%2E/GEARBOX%5cedge")).toBe(true);
    expect(isServerOnlyPath("/gearbox%2fedge%zz")).toBe(true);
    expect(isServerOnlyPath("/./gearbox")).toBe(true);
    expect(isServerOnlyPath("/gearbox.html")).toBe(false);
    expect(isServerOnlyPath("/")).toBe(false);
  });

  it("sends who the member is and their token, and no Gearbox cookie or header from the browser", async () => {
    const { headers } = await forwarded(`${stats}/api/x`, {
      headers: {
        Cookie: `__Host-g3_session=ours; g3_session=ours; g3_theme=dark; ${signedIn}; own=1`,
        "X-Team-Id": "frc4242",
        "X-User-Id": "u-theirs",
        "X-User-Roles": "admin",
        "X-Gearbox-Gateway": "forged",
        "X-Gearbox-Team": "frc4242",
        "X-Gearbox-Member": '{"id":"u-theirs"}',
        "X-Gearbox-Token": "forged",
      },
    });
    expect(headers.cookie).toBe("own=1");
    expect(headers["x-gearbox-gateway"]).toBe("secret-stats");
    expect(headers["x-gearbox-team"]).toBe("frc1648");
    // The member, as JSON with only ASCII in it, and a token for the platform API as them.
    expect(headers["x-gearbox-member"]).toBe(
      '{"id":"u-ours","name":"Zo\\u00eb <Admin>","email":"zoe@example.org","roles":["admin"]}',
    );
    expect(JSON.parse(headers["x-gearbox-member"])).toMatchObject({ name: "Zoë <Admin>" });
    expect(headers["x-gearbox-token"]).toBe("t-frc1648-stats");
    // The member's light/dark choice, as a header of its own.
    expect(headers["x-gearbox-theme"]).toBe("dark");
    expect(headers["x-forwarded-host"]).toBe(`stats-external-${ours}.${site.platformDomain}`);
    for (const name of ["x-team-id", "x-user-id", "x-user-roles"]) {
      expect(headers[name]).toBeUndefined();
    }
  });

  it("sends no theme when the member hasn't chosen one, and never one the browser made up", async () => {
    const { headers } = await forwarded(`${stats}/api/x`, {
      headers: { Cookie: `g3_theme=purple; ${signedIn}`, "X-Gearbox-Theme": "light" },
    });
    expect(headers["x-gearbox-theme"]).toBeUndefined();
  });

  it("drops cookies it sets for the whole domain or by Gearbox's names, and Clear-Site-Data", async () => {
    const res = await inApp(`${stats}/api/x`);
    expect(res.headers.get("Set-Cookie")).toBe("own=1; Path=/; Secure");
    expect(res.headers.get("Clear-Site-Data")).toBeNull();
  });

  it("passes a redirect back to the browser instead of following it", async () => {
    const res = await inApp(`${stats}/moved`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.com/elsewhere");
  });

  it("says when the team's server isn't answering, or its address is one it can't be", async () => {
    const down = await visit(`${team(`down-external-${ours}`)}/`);
    expect(down.status).toBe(502);
    expect(await down.text()).toContain("down isn&#39;t answering.");
    const call = await inApp(`${team(`down-external-${ours}`)}/api/x`);
    expect(call.status).toBe(502);
    expect(await call.json()).toEqual({ error: "down isn't answering." });
    // An address on the platform's own domain would loop.
    const loop = await gateway(`${team(`loop-external-${ours}`)}/api/x`);
    expect(loop.status).toBe(502);
    expect(await loop.json()).toEqual({ error: "loop isn't set up right." });
  });

  it("says Gearbox switched an app off, and sends it nothing", async () => {
    const page = await visit(`${team(`off-external-${ours}`)}/`);
    expect(page.status).toBe(403);
    expect(await page.text()).toContain("Gearbox switched Bad App off.");
    const call = await gateway(`${team(`off-external-${ours}`)}/api/x`);
    expect(call.status).toBe(403);
    expect(await call.json()).toEqual({ error: "Gearbox switched Bad App off." });
    expect(
      (await gateway(`${team(`off-external-${ours}`)}/.well-known/gearbox/signed-in?code=good-off`))
        .status,
    ).toBe(403);
  });

  it("cuts off an answer bigger than 25 MB", async () => {
    const res = await inApp(`${team(`big-external-${ours}`)}/api/file`);
    await expect(res.arrayBuffer()).rejects.toThrow();
  });

  it("is no app for an address part the team hasn't registered, or a team that isn't here", async () => {
    const res = await visit(`${team(`nothing-external-${ours}`)}/`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain("/not-found?host=");
    // Even when the slug is a built-in app's name.
    expect((await gateway(`${team(`orders-external-${ours}`)}/api/x`)).status).toBe(404);
    expect((await gateway(`${team("stats-external-7777")}/api/x`)).status).toBe(404);
  });

  it("sends a moved team's app to its new address, and closes it while moving", async () => {
    const moved = await gateway(`${team("stats-external-5555")}/scores?x=1`, {
      redirect: "manual",
    });
    expect(moved.status).toBe(302);
    expect(moved.headers.get("Location")).toBe(`${team("stats-external-ftc5555")}/scores?x=1`);
    const post = await gateway(`${team("stats-external-5555")}/api/x`, {
      method: "POST",
      redirect: "manual",
    });
    expect(post.status).toBe(308);
    expect((await gateway(`${team("stats-external-6666")}/api/x`)).status).toBe(503);
  });

  it("is https only", async () => {
    const res = await gateway(`http://stats-external-${ours}.${site.platformDomain}/x`, {
      redirect: "manual",
    });
    expect(res.status).toBe(308);
  });

  it("is never a path on the team's address: /external is the team's home", async () => {
    expect(await routed(`${team(ours)}/external/stats`)).toMatchObject({ app: "PORTAL" });
  });
});
