// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { consoleUrlVia, site } from "@g3/site-config";
import { describe, expect, it } from "vitest";
import { plainSessionCookie } from "../src/lib/cookie";
import { createHandoff } from "../src/lib/handoff";
import { createSession } from "../src/lib/session";
import { siteTeamId, teamFrontend } from "../src/lib/team";
import { createUser, testEnv } from "./helpers";

// The session cookie is host-only on the address it's set on (docs/roadmap/connections.md C.1b):
// __Host-g3_session over https, a plain g3_session over http (local dev). Never for a whole
// domain, which every external app's host is on.

const at = (url: string, init: RequestInit = {}) =>
  exports.default.fetch(
    new Request(url, {
      redirect: "manual",
      ...init,
      headers: { "X-Team-Id": siteTeamId, ...init.headers },
    }),
  );

// Every Set-Cookie on a response. Workers have getSetCookie; the worker's Headers type doesn't.
const setCookies = (res: Response): string[] =>
  (res.headers as Headers & { getSetCookie(): string[] }).getSetCookie();

const ours = `https://${site.team.number}.${site.platformDomain}`;
// The console's address, and the site team's ID address and API, as the worker builds them.
const consoleHost = new URL(consoleUrlVia(testEnv.LOCAL_GATEWAY_URL)).origin;
const teamId = teamFrontend(testEnv, siteTeamId);
const teamIdApi = `${teamId}/api`;

async function signedIn() {
  const userId = await createUser({ isAdmin: true });
  return { userId, sessionId: await createSession(userId, testEnv) };
}

describe("the session cookie", () => {
  it("is host-only __Host-g3_session over https, clearing the old domain-wide one", async () => {
    const { sessionId } = await signedIn();
    const token = await createHandoff(testEnv, siteTeamId, sessionId);
    const res = await at(`${ours}/auth/handoff?token=${token}`);
    const set = setCookies(res);
    const session = set.find((c) => c.startsWith("__Host-g3_session="));
    expect(session).toContain(`__Host-g3_session=${sessionId};`);
    expect(session).toContain("Secure");
    expect(session).toContain("Path=/");
    expect(session).not.toContain("Domain=");
    expect(
      set.some((c) => c.startsWith("g3_session=;") && c.includes(`Domain=${site.platformDomain}`)),
    ).toBe(true);
  });

  it("is a host-only g3_session over http (local dev)", async () => {
    const { sessionId } = await signedIn();
    const token = await createHandoff(testEnv, siteTeamId, sessionId);
    const res = await at(`http://1648.gearbox.localhost:8796/auth/handoff?token=${token}`);
    const set = setCookies(res);
    const session = set.find((c) => c.startsWith(`g3_session=${sessionId}`));
    expect(session).toBeDefined();
    expect(session).not.toContain("Domain=");
    // The dev gateway's old cookie for all of gearbox.localhost goes.
    expect(
      set.some((c) => c.startsWith("g3_session=;") && c.includes("Domain=gearbox.localhost")),
    ).toBe(true);
  });

  it("is read by either name, the host-only one first", async () => {
    const { userId, sessionId } = await signedIn();
    const me = (cookie: string) => at(`${ours}/auth/me`, { headers: { Cookie: cookie } });
    expect(((await (await me(`__Host-g3_session=${sessionId}`)).json()) as { id: string }).id).toBe(
      userId,
    );
    // A plain g3_session counts here only because tests run as local dev (it's dev's name).
    expect((await me(`g3_session=${sessionId}`)).status).toBe(200);
    // A host-only cookie that's no longer signed in gives way to one that is.
    expect((await me(`__Host-g3_session=gone; g3_session=${sessionId}`)).status).toBe(200);
  });

  it("is never read by its plain name outside local dev", () => {
    expect(plainSessionCookie({ ...testEnv, ENVIRONMENT: "development" })).toBe(true);
    expect(plainSessionCookie({ ...testEnv, ENVIRONMENT: "staging" })).toBe(false);
    expect(plainSessionCookie({ ...testEnv, ENVIRONMENT: "production" })).toBe(false);
  });

  it("is cleared by both names, and the old domain-wide one, on signing out", async () => {
    const { sessionId } = await signedIn();
    const res = await at(`${ours}/auth/logout`, {
      method: "POST",
      headers: { Cookie: `__Host-g3_session=${sessionId}`, Origin: ours },
    });
    const set = setCookies(res);
    expect(set.some((c) => c.startsWith("__Host-g3_session=;"))).toBe(true);
    expect(set.some((c) => c.startsWith("g3_session=;") && !c.includes("Domain="))).toBe(true);
    expect(
      set.some((c) => c.startsWith("g3_session=;") && c.includes(`Domain=${site.platformDomain}`)),
    ).toBe(true);
    expect(
      (await at(`${ours}/auth/me`, { headers: { Cookie: `__Host-g3_session=${sessionId}` } }))
        .status,
    ).toBe(401);
  });
});

describe("signing in to the console", () => {
  it("signs a signed-out operator in on their team's address first", async () => {
    const res = await at(`${teamIdApi}/auth/console`);
    expect(res.headers.get("Location")).toBe(
      `${teamId}/login?redirect=${encodeURIComponent(`${teamId}/api/auth/console`)}`,
    );
  });

  it("hands the team address's session to the console's", async () => {
    const { userId, sessionId } = await signedIn();
    const start = await at(`${teamIdApi}/auth/console`, {
      headers: { Cookie: `g3_session=${sessionId}` },
    });
    const location = new URL(start.headers.get("Location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(`${consoleHost}/api/auth/handoff`);
    const token = location.searchParams.get("token");

    // On any other host the console's handoff isn't there, and the token isn't spent.
    expect((await at(`${ours}/auth/handoff/console?token=${token}`)).status).toBe(404);

    const handed = await at(`${consoleHost}/api/auth/handoff/console?token=${token}`);
    expect(handed.headers.get("Location")).toBe(`${consoleHost}/console`);
    const cookie = setCookies(handed).find((c) => c.startsWith(`__Host-g3_session=${sessionId}`));
    expect(cookie).toBeDefined();
    expect(cookie).not.toContain("Domain=");
    const me = await at(`${consoleHost}/api/auth/me`, {
      headers: { Cookie: `__Host-g3_session=${sessionId}` },
    });
    expect(((await me.json()) as { id: string }).id).toBe(userId);
    // Once only.
    expect((await at(`${consoleHost}/api/auth/handoff/console?token=${token}`)).status).toBe(400);
  });
});
