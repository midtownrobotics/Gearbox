// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db";
import { coreUsers } from "../src/db/schema";
import {
  activateKiosk,
  cookieFrom,
  createTeam,
  createUser,
  createUserWithPin,
  g3id,
  sessionCookie,
  testEnv,
} from "./helpers";

// A box's display signing in (src/lib/display-sessions.ts, src/routes/auth/display.ts): Edge (a
// stand-in in vitest.config.mts) says whether the code is right; the display is itself, never a
// member, only reads, and ends when Edge says the display changed.

const signIn = (code: string, init: Parameters<typeof g3id>[1] = {}) =>
  g3id(`/auth/display?box=box1&output=HDMI-A-1&code=${encodeURIComponent(code)}`, {
    redirect: "manual",
    ...init,
  });
const DISPLAY = "display-box1-HDMI-A-1";

describe("display sessions", () => {
  it("signs a display in as itself, not the admin who chose its screen, and opens it", async () => {
    const adminId = await createUser({ isAdmin: true, isMentor: true });
    const res = await signIn(`good:${adminId}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/\/attendance\/kiosk$/);
    const cookie = cookieFrom(res);
    expect(cookie).not.toBeNull();
    const me = (await (await g3id("/auth/me", { cookie: cookie ?? "" })).json()) as Record<
      string,
      unknown
    >;
    // Nothing of the admin's: not their id, email or sign-ins.
    expect(me).toMatchObject({
      id: DISPLAY,
      teamId: "frc1648",
      displayName: "Shop TV's display",
      email: "",
      identities: [],
      isAdmin: false,
      isMentor: false,
      sessionType: "display",
      displayApp: "attendance",
      displayApps: ["attendance"],
    });
  });

  it("names every app a display may call: its screen's and what that screen reads", async () => {
    const adminId = await createUser({ isAdmin: true });
    const res = await signIn(`pit:${adminId}`);
    expect(res.headers.get("Location")).toMatch(/\/pit\/monitor\?fullscreen$/);
    const cookie = cookieFrom(res) ?? "";
    expect(await (await g3id("/auth/me", { cookie })).json()).toMatchObject({
      displayApp: "pit",
      displayApps: ["pit", "schedule"],
    });
  });

  it("only reads, and from ID only who it is", async () => {
    const adminId = await createUser({ isAdmin: true });
    const cookie = cookieFrom(await signIn(`good:${adminId}`)) ?? "";
    expect((await g3id("/admin/users", { cookie })).status).toBe(403);
    const pin = await g3id("/auth/pin/regenerate", { method: "POST", cookie });
    expect(pin.status).toBe(403);
    for (const path of ["/users/attendance-eligible", "/auth/users?ids=x", "/external/grants"]) {
      const { status } = await g3id(path, { cookie });
      expect([path, status === 401 || status === 403]).toEqual([path, true]);
    }
    expect((await g3id("/team/ui", { cookie })).status).toBe(200);
  });

  it("opens its screen again without a code while it's signed in", async () => {
    const adminId = await createUser({ isAdmin: true });
    const cookie = cookieFrom(await signIn(`good:${adminId}`)) ?? "";
    // Its browser started again with the address it had: the code is spent, the session isn't.
    const again = await signIn("spent", { cookie });
    expect(again.headers.get("Location")).toMatch(/\/attendance\/kiosk$/);
    expect(
      await (await g3id("/internal/teams/frc1648/display-sessions/box1/HDMI-A-1")).json(),
    ).toMatchObject({ live: true });
    // Without its session, a spent code is just an old address.
    expect(problemOf(await signIn("spent"))).toEqual({ reason: "address" });
  });

  // Where the display goes instead of its screen: ID's /display page, with the reason.
  const problemOf = (res: Response) => {
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location") ?? "");
    expect(to.pathname).toMatch(/\/display$/);
    return Object.fromEntries(to.searchParams);
  };
  const markOf = (res: Response) =>
    (res.headers.get("Set-Cookie") ?? "").match(/g3_display=[^;]+/)?.[0] ?? "";

  it("says why it can't sign in: an old address, the app off, or an admin no longer one", async () => {
    expect(problemOf(await signIn("bad"))).toEqual({ reason: "address" });
    expect(problemOf(await signIn("off"))).toEqual({ reason: "app_off", app: "Pit" });
    const gone = await createUser({ isAdmin: true, status: "rejected" });
    expect(problemOf(await signIn(`good:${gone}`))).toEqual({ reason: "admin" });
    const member = await createUser({ displayName: "Sam Member" });
    const res = await signIn(`good:${member}`);
    expect(problemOf(res)).toEqual({ reason: "admin" });
    // No session, but the browser is marked as the display, so its pages can say who and why.
    expect(cookieFrom(res)).toBeNull();
    expect(await (await g3id("/auth/display/state", { cookie: markOf(res) })).json()).toEqual({
      display: true,
      reason: "admin",
      adminName: "Sam Member",
    });
  });

  it("tells any other browser it isn't a display", async () => {
    expect(await (await g3id("/auth/display/state")).json()).toEqual({
      display: false,
      reason: null,
      adminName: null,
    });
  });

  it("is signed out once the admin who chose the screen is demoted, and says so", async () => {
    const adminId = await createUser({ isAdmin: true, displayName: "Alex Admin" });
    const res = await signIn(`good:${adminId}`);
    const cookie = `${cookieFrom(res) ?? ""}; ${markOf(res)}`;
    expect((await g3id("/auth/me", { cookie })).status).toBe(200);
    // Signed in, it has no reason to show.
    expect(await (await g3id("/auth/display/state", { cookie })).json()).toMatchObject({
      reason: "ended",
    });
    await createDb(testEnv.DB)
      .update(coreUsers)
      .set({ isAdmin: 0 })
      .where(eq(coreUsers.id, adminId));
    const me = await g3id("/auth/me", { cookie });
    expect(me.status).toBe(401);
    expect(await me.json()).toMatchObject({ code: "display_signed_out" });
    // Why, for the display's own page and for the box's page in Portal (through Edge).
    expect(await (await g3id("/auth/display/state", { cookie })).json()).toEqual({
      display: true,
      reason: "admin",
      adminName: "Alex Admin",
    });
    const state = "/internal/teams/frc1648/display-sessions/box1/HDMI-A-1";
    expect(await (await g3id(state)).json()).toMatchObject({
      signedOut: { reason: "admin", adminName: "Alex Admin" },
    });
    // Saving its screen again is a new start: the reason is gone.
    await g3id(state, { method: "DELETE" });
    expect(await (await g3id(state)).json()).toEqual({ signedOut: null, live: false });
  });

  // Linking a sign-in starts with a GET: whoever holds a display's or a kiosk's session could add
  // their own Google (or Slack) account to the member's and sign in as them for real.
  const LINKS = [
    "/auth/google/link",
    "/auth/github/link",
    "/auth/steam/link",
    "/auth/discord/link",
    "/auth/slack/link",
  ];

  it("never starts linking a sign-in to the account", async () => {
    const adminId = await createUser({ isAdmin: true });
    const cookie = cookieFrom(await signIn(`good:${adminId}`)) ?? "";
    for (const path of LINKS) {
      expect([path, (await g3id(path, { cookie, redirect: "manual" })).status]).toEqual([
        path,
        403,
      ]);
    }
  });

  it("nor does a kiosk's PIN session, while an ordinary session can", async () => {
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const kioskToken = await activateKiosk(admin);
    const { pin } = await createUserWithPin();
    const pinRes = await g3id("/auth/pin", { method: "POST", kioskToken, body: { pin } });
    const cookie = cookieFrom(pinRes) ?? "";
    for (const path of LINKS) {
      expect([path, (await g3id(path, { cookie, redirect: "manual" })).status]).toEqual([
        path,
        403,
      ]);
    }
    const google = await g3id("/auth/google/link", { cookie: admin, redirect: "manual" });
    expect(google.status).toBe(302);
    expect((await g3id("/auth/slack/link", { cookie: admin })).status).toBe(200);
  });

  it("ends a display's sessions when Edge says so", async () => {
    const adminId = await createUser({ isAdmin: true });
    const cookie = cookieFrom(await signIn(`good:${adminId}`)) ?? "";
    expect((await g3id("/auth/me", { cookie })).status).toBe(200);
    const end = await g3id("/internal/teams/frc1648/display-sessions/box1/HDMI-A-1", {
      method: "DELETE",
    });
    expect(end.status).toBe(200);
    expect((await g3id("/auth/me", { cookie })).status).toBe(401);
  });

  it("ends every session a display has, however many times it signed in", async () => {
    const adminId = await createUser({ isAdmin: true });
    const output = "HDMI-A-1";
    const cookies = await Promise.all(
      [1, 2, 3].map(async () => cookieFrom(await signIn(`good:${adminId}`)) ?? ""),
    );
    for (const cookie of cookies) expect((await g3id("/auth/me", { cookie })).status).toBe(200);
    await g3id(`/internal/teams/frc1648/display-sessions/box1/${output}`, { method: "DELETE" });
    for (const cookie of cookies) expect((await g3id("/auth/me", { cookie })).status).toBe(401);
    const left = await testEnv.DB.prepare(
      "SELECT count(*) AS n FROM display_sessions WHERE box_id = 'box1' AND output = ?",
    )
      .bind(output)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("ends a display's sessions when its team moves", async () => {
    const from = await createTeam();
    const adminId = await createUser({ isAdmin: true, teamId: from });
    const cookie =
      cookieFrom(await signIn(`good:${adminId}`, { headers: { "X-Team-Id": from } })) ?? "";
    expect((await g3id("/auth/me", { cookie })).status).toBe(200);
    const to = from.replace(/^frc/, "ftc");
    const moved = await g3id(`/api/internal/teams/${from}/move`, { method: "POST", body: { to } });
    expect(moved.status).toBe(200);
    expect((await g3id("/auth/me", { cookie })).status).toBe(401);
  });

  it("stops counting a member's session once they're turned away or deleted", async () => {
    for (const change of [{ status: "rejected" }, { deletedAt: 1 }] as const) {
      const id = await createUser();
      const cookie = await sessionCookie(id);
      expect((await g3id("/auth/me", { cookie })).status).toBe(200);
      await createDb(testEnv.DB).update(coreUsers).set(change).where(eq(coreUsers.id, id));
      expect((await g3id("/auth/me", { cookie })).status).toBe(401);
    }
  });
});
