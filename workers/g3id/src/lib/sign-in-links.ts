// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNull } from "drizzle-orm";
import { createDb } from "../db";
import { coreUsers } from "../db/schema";
import type { AppEnv } from "../types";
import { dmAdmins, dmMember } from "./member-dm";
import { teamFrontend } from "./team";

// One-time sign-in links, for a member who can't sign in any other way (their chat was switched,
// or the team lost it): a team's admin makes one for any other member (Portal's member page,
// /admin/users/:id/sign-in-link), a Gearbox operator one for a team's admin or owner (the console,
// through /internal/teams/:id/sign-in-links). Each is good for an hour and one sign-in, kept in KV
// by its SHA-256 only. The token is in the link's fragment, so it never reaches a server's logs,
// and ID's /sign-in-link page only spends it when the member presses its button: a chat's link
// preview opens the page without using it up.

type Env = AppEnv["Bindings"];

export const SIGN_IN_LINK_SECONDS = 60 * 60;

/** Who made a link: one of the team's admins, or a Gearbox operator. */
export type SignInLinkMaker = "admin" | "operator";

type Saved = { teamId: string; userId: string; by: SignInLinkMaker };

async function keyOf(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sign_in_link:${hex}`;
}

/** Makes a link for one of the team's members: its address and when it stops working (seconds). */
export async function createSignInLink(
  env: Env,
  teamId: string,
  userId: string,
  by: SignInLinkMaker,
): Promise<{ url: string; expiresAt: number }> {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const saved: Saved = { teamId, userId, by };
  await env.RATE_LIMIT.put(await keyOf(token), JSON.stringify(saved), {
    expirationTtl: SIGN_IN_LINK_SECONDS,
  });
  return {
    url: `${teamFrontend(env, teamId)}/sign-in-link#${token}`,
    expiresAt: Math.floor(Date.now() / 1000) + SIGN_IN_LINK_SECONDS,
  };
}

/** An active member of the team, by id: their name, or null. */
export async function activeMember(env: Env, teamId: string, userId: string) {
  return (
    (await createDb(env.DB)
      .select({ id: coreUsers.id, displayName: coreUsers.displayName, isAdmin: coreUsers.isAdmin })
      .from(coreUsers)
      .where(
        and(
          eq(coreUsers.id, userId),
          eq(coreUsers.teamId, teamId),
          eq(coreUsers.status, "active"),
          isNull(coreUsers.deletedAt),
        ),
      )
      .get()) ?? null
  );
}

/**
 * The member a link on this team's address signs in, without spending it; null when it's unknown,
 * spent, expired, another team's or for someone who's no longer an active member.
 */
export async function peekSignInLink(env: Env, teamId: string, token: string) {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const value = await env.RATE_LIMIT.get(await keyOf(token));
  if (!value) return null;
  const saved = JSON.parse(value) as Saved;
  if (saved.teamId !== teamId) return null;
  const member = await activeMember(env, teamId, saved.userId);
  return member ? { ...saved, displayName: member.displayName } : null;
}

/** Spends a link (see peekSignInLink): the member it signs in, once. */
export async function takeSignInLink(env: Env, teamId: string, token: string) {
  const found = await peekSignInLink(env, teamId, token);
  if (found) await env.RATE_LIMIT.delete(await keyOf(token));
  return found;
}

/**
 * Tells the team about a link once it's made: every active admin with the team's chat linked, and
 * the member it's for (unless they're an admin, who hears it with the others). Never throws.
 */
export async function tellAboutSignInLink(
  env: Env,
  teamId: string,
  member: { id: string; displayName: string; isAdmin: number },
  by: { admin: string } | { operatorReason: string },
) {
  const who = "admin" in by ? `${by.admin}, one of your team's admins,` : "A Gearbox operator";
  const why = "operatorReason" in by ? ` Their reason: ${by.operatorReason}` : "";
  const sends: Promise<unknown>[] = [
    dmAdmins(
      env,
      teamId,
      `🔑 ${who} made a one-time link to sign in as **${member.displayName}**.${why}`,
    ),
  ];
  if (member.isAdmin !== 1) {
    sends.push(
      dmMember(
        env,
        teamId,
        member.id,
        `🔑 ${who} made a one-time link to sign in to your Gearbox account.${why}\n\nIf you didn't ask for one, tell your team's admins.`,
      ),
    );
  }
  for (const result of await Promise.allSettled(sends)) {
    if (result.status === "rejected") console.error("[chat] sign-in link DM failed", result.reason);
  }
}
