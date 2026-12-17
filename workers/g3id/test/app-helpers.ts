// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { externalAppOriginVia } from "@g3/site-config";
import { expect } from "vitest";
import { siteTeamId } from "../src/lib/team";
import { g3id, sessionCookie } from "./helpers";

// Opening a team's external app, for the sign-in and platform API tests: a client as the
// platform makes one, the member's yes on ID's /external page, and the gateway's session.

let slugs = 0;

/** A client for an app of the team's (G3's by default), as the platform makes one. */
export async function newClient(
  settings: { teamId?: string; openTo?: string; scopes?: string[]; chatChannel?: string } = {},
): Promise<{
  clientId: string;
  clientSecret: string;
  teamId: string;
  slug: string;
  origin: string;
}> {
  const teamId = settings.teamId ?? siteTeamId;
  const slug = `app${++slugs}${Math.random().toString(36).slice(2, 7)}`;
  const res = await g3id(`/internal/teams/${teamId}/app-clients`, {
    method: "PUT",
    body: {
      slug,
      name: "Robot Stats",
      openTo: settings.openTo ?? "everyone",
      scopes: settings.scopes ?? [],
      chatChannel: settings.chatChannel,
    },
  });
  expect(res.status).toBe(200);
  const { clientId, clientSecret } = (await res.json()) as {
    clientId: string;
    clientSecret: string;
  };
  return {
    clientId,
    clientSecret,
    teamId,
    slug,
    origin: externalAppOriginVia(undefined, teamId, slug),
  };
}

type Client = Awaited<ReturnType<typeof newClient>>;

/** The member's answer on ID's /external page, on their team's address. */
export const answer = (client: Client, cookie: string, approve = true, to = "/") =>
  g3id("/external/consent", {
    method: "POST",
    cookie,
    headers: { "X-Team-Id": client.teamId },
    body: { app: client.slug, to, approve },
  });

/** The code from the address the page sends the browser back to. */
export async function codeFrom(client: Client, res: Response, to = "/"): Promise<string> {
  expect(res.status).toBe(200);
  const back = new URL(((await res.json()) as { to: string }).to);
  expect(`${back.origin}${back.pathname}`).toBe(`${client.origin}/.well-known/gearbox/signed-in`);
  expect(back.searchParams.get("to")).toBe(to);
  return back.searchParams.get("code") ?? "";
}

/** The gateway trading a code for a session. */
export const openSession = (client: Client, code: string) =>
  g3id(`/internal/teams/${client.teamId}/app-sessions`, {
    method: "POST",
    body: { slug: client.slug, code },
  });

/** The gateway checking a session: who it is, and a token for the app. */
export const checkSession = (client: Client, session: string, teamId = client.teamId) =>
  g3id(`/internal/teams/${teamId}/app-sessions/check`, {
    method: "POST",
    body: { slug: client.slug, session },
  });

export type Checked = {
  member: { id: string; name: string; email: string | null; roles: string[] };
  token: string;
  expiresIn: number;
};

/** Signs a member in to the app, as the page and the gateway do: their session, and its check. */
export async function signIn(client: Client, userId: string) {
  const code = await codeFrom(client, await answer(client, await sessionCookie(userId)));
  const opened = await openSession(client, code);
  expect(opened.status).toBe(200);
  const { session } = (await opened.json()) as { session: string };
  const checked = await checkSession(client, session);
  expect(checked.status).toBe(200);
  return { session, ...((await checked.json()) as Checked) };
}

/** The app's own token, from /connect/token. */
export function token(form: Record<string, string>, basic?: { id: string; secret: string }) {
  const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
  if (basic) headers.set("Authorization", `Basic ${btoa(`${basic.id}:${basic.secret}`)}`);
  return exports.default.fetch(
    new Request("http://g3id/api/connect/token", {
      method: "POST",
      headers,
      body: new URLSearchParams(form).toString(),
    }),
  );
}
