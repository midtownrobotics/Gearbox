// SPDX-License-Identifier: AGPL-3.0-only
import { teamLabel } from "@g3/site-config";
import { Hono } from "hono";
import type { Context } from "hono";
import {
  type AppClient,
  type Member,
  appToken,
  approve,
  cantOpen,
  checkSession,
  clientById,
  clientOfTeam,
  clientSecretMatches,
  clientSettingsOf,
  consentItems,
  consented,
  deleteClient,
  grantsOf,
  openSession,
  revokeGrant,
  rotateClientSecret,
  saveClient,
  scopesOf,
  signedIn,
  switchClient,
} from "../lib/external-apps";
import { requestTeamId, teamUrl } from "../lib/team";
import type { AppEnv } from "../types";

// Signing members in to a team's external apps (lib/external-apps.ts; docs/roadmap/connections.md,
// "Sign-in through the gateway").
//
// On the team's own address (/id/api), where the member's session is:
//   GET  /external/consent?app=&to=   what ID's /external page shows: who's asking for what
//   POST /external/consent            the member's yes or no (JSON only): where to go next
//   GET  /external/grants, DELETE /external/grants/:clientId   the apps a member allowed (Portal's
//                                     Account page), and taking one back
// On id.<platform>, for the app's server:
//   POST /connect/token               the app's own token (client credentials)
// For the gateway and the platform, over service bindings only (/api/internal):
//   POST /internal/teams/:id/app-sessions         { slug, code }: the code for a session
//   POST /internal/teams/:id/app-sessions/check   { slug, session }: who it is, and a token
//   PUT  /internal/teams/:id/app-clients, …/:clientId/secret, …/:clientId/switch, DELETE …/:clientId

/** No caching for anything holding a code, token or who's signed in. */
const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };

type ConsentProblem = { status: 401 | 403 | 404; body: { error: string } };

/**
 * The app the member is asking to open (the team's, at `app`), and that a member it's open to is
 * signed in on the team's address (never on a kiosk).
 */
async function consentCheck(
  c: Context<AppEnv>,
  slug: string,
): Promise<{ client: AppClient; member: Member } | ConsentProblem> {
  const client = await clientOfTeam(c.env, requestTeamId(c), slug);
  if (!client) return { status: 404, body: { error: "Your team has no app at that address." } };
  const who = await signedIn(c);
  if (!who) return { status: 401, body: { error: "Sign in first." } };
  if (who.kiosk) return { status: 403, body: { error: "Apps can't be opened from a kiosk." } };
  if (!who.member) return { status: 403, body: { error: "Your account isn't active." } };
  const why = cantOpen(client, who.member);
  if (why) return { status: 403, body: { error: why } };
  return { client, member: who.member };
}

export const externalAppsRouter = new Hono<AppEnv>()
  .get("/consent", async (c) => {
    const checked = await consentCheck(c, c.req.query("app") ?? "");
    if ("status" in checked) return c.json(checked.body, checked.status, noStore);
    const { client, member } = checked;
    return c.json(
      {
        app: client.name,
        team: teamLabel(client.teamId),
        items: consentItems(scopesOf(client)),
        consented: await consented(c.env, client, member.id),
      },
      200,
      noStore,
    );
  })
  .post("/consent", async (c) => {
    // Only the page's own fetch: a form on another page can't send JSON.
    if (!c.req.header("Content-Type")?.startsWith("application/json")) {
      return c.json({ error: "Send JSON." }, 415, noStore);
    }
    const body = (await c.req.json().catch(() => null)) as {
      app?: unknown;
      to?: unknown;
      approve?: unknown;
    } | null;
    const checked = await consentCheck(c, typeof body?.app === "string" ? body.app : "");
    if ("status" in checked) return c.json(checked.body, checked.status, noStore);
    const { client, member } = checked;
    if (body?.approve !== true) {
      return c.json({ to: teamUrl(c.env, client.teamId, "portal") }, 200, noStore);
    }
    const to = await approve(c.env, client, member, typeof body.to === "string" ? body.to : "/");
    return c.json({ to }, 200, noStore);
  });

/** The signed-in member for their own grants: never a kiosk's PIN session. */
async function grantHolder(c: Context<AppEnv>) {
  const who = await signedIn(c);
  if (!who?.member) return { error: c.json({ error: "Sign in first." }, 401, noStore) };
  if (who.kiosk) {
    return { error: c.json({ error: "Not on a kiosk." }, 403, noStore) };
  }
  return { member: who.member };
}

externalAppsRouter
  .get("/grants", async (c) => {
    const who = await grantHolder(c);
    if ("error" in who) return who.error;
    return c.json(await grantsOf(c.env, who.member.id), 200, noStore);
  })
  .delete("/grants/:clientId", async (c) => {
    const who = await grantHolder(c);
    if ("error" in who) return who.error;
    if (!(await revokeGrant(c.env, who.member.id, c.req.param("clientId")))) {
      return c.json({ error: "You haven't allowed that app." }, 404, noStore);
    }
    return c.json({ ok: true }, 200, noStore);
  });

/** The app's own token, for its server (`/connect/token`, before the platform API's token check). */
export const connectTokenRouter = new Hono<AppEnv>().post("/token", async (c) => {
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const field = (name: string) => (typeof form[name] === "string" ? (form[name] as string) : "");
  // The client's id and secret: HTTP Basic (each form-encoded, RFC 6749 2.3.1), or the body.
  let clientId = field("client_id");
  let secret = field("client_secret");
  const basic = c.req.header("Authorization")?.match(/^Basic\s+(.+)$/i)?.[1];
  if (basic) {
    try {
      const pair = atob(basic);
      const colon = pair.indexOf(":");
      const decode = (text: string) => decodeURIComponent(text.replace(/\+/g, " "));
      clientId = decode(colon < 0 ? pair : pair.slice(0, colon));
      secret = colon < 0 ? "" : decode(pair.slice(colon + 1));
    } catch {
      clientId = "";
    }
  }
  const client = await clientById(c.env, clientId);
  if (!client || !secret || !(await clientSecretMatches(client, secret))) {
    return c.json(
      { error: "invalid_client", error_description: "The app's id or secret is wrong." },
      401,
      { ...noStore, "WWW-Authenticate": 'Basic realm="gearbox"' },
    );
  }
  if (field("grant_type") !== "client_credentials") {
    return c.json(
      { error: "unsupported_grant_type", error_description: "Use client_credentials." },
      400,
      noStore,
    );
  }
  return c.json(await appToken(c.env, client, field("scope")), 200, noStore);
});

/** A JSON body's string field, or "". */
async function fields(c: Context<AppEnv>, ...names: string[]) {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  return names.map((name) => (typeof body?.[name] === "string" ? (body[name] as string) : ""));
}

/** For the gateway and the platform, over service bindings only. */
export const externalAppsInternalRouter = new Hono<AppEnv>()
  // The gateway: the code ID sent back to the app's address, for a session there.
  .post("/teams/:id/app-sessions", async (c) => {
    const [slug, code] = await fields(c, "slug", "code");
    const opened = await openSession(c.env, c.req.param("id"), slug, code);
    if ("error" in opened) return c.json(opened, 400, noStore);
    return c.json(opened, 200, noStore);
  })
  // The gateway: who a session is, and a token to hand to the app's server.
  .post("/teams/:id/app-sessions/check", async (c) => {
    const [slug, session] = await fields(c, "slug", "session");
    const checked = await checkSession(c.env, c.req.param("id"), slug, session);
    if ("error" in checked) return c.json(checked, 401, noStore);
    return c.json(checked, 200, noStore);
  })
  // The platform: each external app's client.
  .put("/teams/:id/app-clients", async (c) => {
    const settings = clientSettingsOf(await c.req.json().catch(() => null));
    if (!settings) {
      return c.json({ error: "Give the app's slug, name, who it's open to and scopes." }, 400);
    }
    try {
      return c.json(await saveClient(c.env, c.req.param("id"), settings));
    } catch (err) {
      console.error("[external-apps] save client", err);
      return c.json({ error: "No such team." }, 404);
    }
  })
  .post("/teams/:id/app-clients/:clientId/secret", async (c) => {
    const secret = await rotateClientSecret(c.env, c.req.param("id"), c.req.param("clientId"));
    if (!secret) return c.json({ error: "No such app." }, 404);
    return c.json({ clientSecret: secret });
  })
  // A Gearbox operator switches the app off (`{ off: true }`) or back on.
  .post("/teams/:id/app-clients/:clientId/switch", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { off?: unknown } | null;
    if (typeof body?.off !== "boolean") return c.json({ error: "Say off true or false." }, 400);
    const done = await switchClient(c.env, c.req.param("id"), c.req.param("clientId"), body.off);
    if (!done) return c.json({ error: "No such app." }, 404);
    return c.json({ ok: true });
  })
  .delete("/teams/:id/app-clients/:clientId", async (c) => {
    const deleted = await deleteClient(c.env, c.req.param("id"), c.req.param("clientId"));
    if (!deleted) return c.json({ error: "No such app." }, 404);
    return c.json({ ok: true });
  });
