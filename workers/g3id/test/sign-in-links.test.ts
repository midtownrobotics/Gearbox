// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { saveInstallation } from "../src/lib/slack-install";
import { cookieFrom, createTeam, createUser, g3id, sessionCookie, testEnv } from "./helpers";

// One-time sign-in links (lib/sign-in-links.ts): an admin's for a member, an operator's (through
// /internal) for an admin or the owner, spent on ID's /sign-in-link page.

const tokenOf = (url: string) => new URL(url).hash.slice(1);

async function adminLink(team: string, admin: string, memberId: string) {
  return g3id(`/admin/users/${memberId}/sign-in-link`, {
    method: "POST",
    cookie: admin,
    headers: { "X-Team-Id": team },
  });
}

const check = (team: string, token: string) =>
  g3id("/auth/sign-in-link/check", {
    method: "POST",
    body: { token },
    headers: { "X-Team-Id": team },
  });

/** A team on Slack, with a member linked to Slack user `slackId`. */
async function onSlack(team: string, userId: string, slackId: string) {
  const ws = `T${crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
  await saveInstallation(testEnv, {
    teamId: team,
    workspaceId: ws,
    workspaceName: null,
    botUserId: null,
    botToken: "xoxb-links",
    installedBy: null,
  }).catch(() => {});
  const now = Math.floor(Date.now() / 1000);
  await testEnv.DB.prepare(
    "INSERT INTO core_user_identities (id, user_id, provider, provider_id, created_at, updated_at) VALUES (?, ?, 'slack', ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), userId, slackId, now, now)
    .run();
}

/** The Slack DMs sent to a Slack user so far (the fake records them; they go out after the answer). */
async function dmsTo(slackId: string, atLeast: number) {
  for (let i = 0; i < 50; i++) {
    const sent = (await (await fetch("https://slack.com/__sent")).json()) as {
      channel: string;
      text: string;
    }[];
    const mine = sent.filter((m) => m.channel === `D-${slackId}`);
    if (mine.length >= atLeast) return mine;
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

const use = (team: string, token: string) =>
  g3id("/auth/sign-in-link", { method: "POST", body: { token }, headers: { "X-Team-Id": team } });

describe("admins' sign-in links", () => {
  it("signs the member in once, after saying whose it is", async () => {
    const team = await createTeam();
    const admin = await sessionCookie(await createUser({ teamId: team, isAdmin: true }));
    const memberId = await createUser({ teamId: team, displayName: "Robin Member" });
    const res = await adminLink(team, admin, memberId);
    expect(res.status).toBe(200);
    const { url, expiresAt } = (await res.json()) as { url: string; expiresAt: number };
    expect(url).toContain("/sign-in-link#");
    expect(expiresAt).toBeGreaterThan(Date.now() / 1000);
    const token = tokenOf(url);

    // Looking doesn't spend it.
    expect(await (await check(team, token)).json()).toEqual({ displayName: "Robin Member" });
    expect((await check(team, token)).status).toBe(200);

    const signedIn = await use(team, token);
    expect(signedIn.status).toBe(200);
    const cookie = cookieFrom(signedIn);
    expect(cookie).not.toBeNull();
    const me = await g3id("/auth/me", { cookie: cookie as string, headers: { "X-Team-Id": team } });
    expect(((await me.json()) as { id: string }).id).toBe(memberId);

    // Once.
    expect((await use(team, token)).status).toBe(404);
    expect((await check(team, token)).status).toBe(404);
  });

  it("tells every admin, and the member", async () => {
    const team = await createTeam();
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    const makerId = await createUser({ teamId: team, isAdmin: true, displayName: "Ada Admin" });
    const otherAdminId = await createUser({ teamId: team, isAdmin: true });
    const memberId = await createUser({ teamId: team, displayName: "Robin Member" });
    await onSlack(team, makerId, `UA${id}`);
    await onSlack(team, otherAdminId, `UB${id}`);
    await onSlack(team, memberId, `UM${id}`);
    const res = await adminLink(team, await sessionCookie(makerId), memberId);
    expect(res.status).toBe(200);
    for (const admin of [`UA${id}`, `UB${id}`]) {
      const [dm] = await dmsTo(admin, 1);
      expect(dm?.text).toContain("Ada Admin");
      expect(dm?.text).toContain("Robin Member");
    }
    const [toMember] = await dmsTo(`UM${id}`, 1);
    expect(toMember?.text).toContain("your Gearbox account");
  });

  it("works only on the member's own team's address", async () => {
    const team = await createTeam();
    const admin = await sessionCookie(await createUser({ teamId: team, isAdmin: true }));
    const memberId = await createUser({ teamId: team });
    const { url } = (await (await adminLink(team, admin, memberId)).json()) as { url: string };
    const other = await createTeam();
    expect((await use(other, tokenOf(url))).status).toBe(404);
    expect((await use(team, tokenOf(url))).status).toBe(200);
  });

  it("isn't made for yourself, another team's member, someone pending, or by a non-admin", async () => {
    const team = await createTeam();
    const adminId = await createUser({ teamId: team, isAdmin: true });
    const admin = await sessionCookie(adminId);
    expect((await adminLink(team, admin, adminId)).status).toBe(400);
    const other = await createTeam();
    expect((await adminLink(team, admin, await createUser({ teamId: other }))).status).toBe(404);
    const pending = await createUser({ teamId: team, status: "pending" });
    expect((await adminLink(team, admin, pending)).status).toBe(404);
    const student = await sessionCookie(await createUser({ teamId: team }));
    expect((await adminLink(team, student, await createUser({ teamId: team }))).status).toBe(403);
  });

  it("stops working once the member is no longer active", async () => {
    const team = await createTeam();
    const admin = await sessionCookie(await createUser({ teamId: team, isAdmin: true }));
    const memberId = await createUser({ teamId: team });
    const { url } = (await (await adminLink(team, admin, memberId)).json()) as { url: string };
    await testEnv.DB.prepare("UPDATE core_users SET status = 'rejected' WHERE id = ?")
      .bind(memberId)
      .run();
    expect((await use(team, tokenOf(url))).status).toBe(404);
  });
});

describe("operators' sign-in links", () => {
  const operatorLink = (team: string, body: Record<string, unknown>) =>
    g3id(`/internal/teams/${team}/sign-in-links`, { method: "POST", body });

  it("are made only for an admin or the owner, with a reason", async () => {
    const team = await createTeam();
    const adminId = await createUser({ teamId: team, isAdmin: true });
    const ownerId = await createUser({ teamId: team });
    const studentId = await createUser({ teamId: team });

    const forAdmin = await operatorLink(team, { userId: adminId, reason: "Locked out (#400)" });
    expect(forAdmin.status).toBe(200);
    const { url } = (await forAdmin.json()) as { url: string };
    expect((await use(team, tokenOf(url))).status).toBe(200);

    expect(
      (await operatorLink(team, { userId: ownerId, ownerUserId: ownerId, reason: "x" })).status,
    ).toBe(200);
    expect(
      (await operatorLink(team, { userId: studentId, ownerUserId: ownerId, reason: "x" })).status,
    ).toBe(403);
    expect((await operatorLink(team, { userId: adminId, reason: " " })).status).toBe(400);
  });
});
