// SPDX-License-Identifier: AGPL-3.0-only
import { EXTERNAL_APP_SCOPES, teamLabel } from "@g3/site-config";
import { Hono } from "hono";
import {
  type AuthRequest,
  type Member,
  appToken,
  approve,
  backToApp,
  cantSignIn,
  checkAuthRequest,
  claimsOf,
  clientById,
  clientSecretMatches,
  clientSettingsOf,
  consentItems,
  consented,
  deleteClient,
  exchangeCode,
  grantsOf,
  issuer,
  oidcReady,
  publicKeys,
  refreshMemberToken,
  revokeGrant,
  rotateClientSecret,
  saveClient,
  signedIn,
  switchClient,
  tokenHolder,
} from "../lib/oidc";
import { teamFrontend } from "../lib/team";
import type { AppEnv } from "../types";

// ID as an OpenID Connect provider for a team's external apps (lib/oidc.ts;
// docs/roadmap/connections.md C.4). The issuer is https://id.<platform>/api/oidc:
//   GET  /oidc/.well-known/openid-configuration, GET /oidc/jwks   discovery and keys
//   GET  /oidc/authorize   checks the request and sends the browser to the app's team's address,
//                          ID's /authorize page there, the only place its session cookie goes
//   GET  /oidc/consent     (the team's address) what the page shows: who's asking for what
//   POST /oidc/consent     (the team's address) the member's yes or no: back to the app
//   POST /oidc/token       the app's server trades the code for an ID token, access token and
//                          refresh token; or a refresh token for new ones; or asks for an app
//                          token (client credentials), which acts as the app itself
//   GET  /oidc/userinfo    the member's claims, for an access token
//   GET  /oidc/grants, DELETE /oidc/grants/:clientId   (the team's address) the apps a member
//                          allowed, for Portal's Account page, and taking one back
// The platform makes, changes and deletes each app's client at /internal/teams/:id/oidc-clients.

const notReady = {
  error: "temporarily_unavailable",
  error_description: "Sign-in for apps is off.",
};

/** No caching for anything holding a code, token or who's signed in. */
const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };

export const oidcRouter = new Hono<AppEnv>()
  .get("/.well-known/openid-configuration", (c) => {
    if (!oidcReady(c.env)) return c.json(notReady, 503);
    const base = issuer(c.env);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      userinfo_endpoint: `${base}/userinfo`,
      jwks_uri: `${base}/jwks`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      scopes_supported: ["openid", "profile", "email", ...Object.keys(EXTERNAL_APP_SCOPES)],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      claims_supported: [
        "iss",
        "sub",
        "aud",
        "exp",
        "iat",
        "auth_time",
        "nonce",
        "name",
        "email",
        "team",
        "roles",
        "session_type",
      ],
      authorization_response_iss_parameter_supported: true,
    });
  })
  .get("/jwks", (c) => {
    if (!oidcReady(c.env)) return c.json(notReady, 503);
    return c.json({ keys: publicKeys(c.env) });
  })
  // The app sends the member here. A request that can't go back to the app is answered here.
  .get("/authorize", async (c) => {
    if (!oidcReady(c.env)) return c.text("Signing in to apps is off right now.", 503);
    const params = new URL(c.req.url).searchParams;
    const checked = await checkAuthRequest(c.env, params);
    if ("error" in checked) {
      if (!checked.redirect) return c.text(checked.description, 400);
      return c.redirect(
        backToApp(c.env, checked.redirect.redirectUri, {
          error: checked.error,
          error_description: checked.description,
          state: checked.redirect.state,
        }),
        302,
      );
    }
    const page = new URL(`${teamFrontend(c.env, checked.client.teamId)}/authorize`);
    page.search = params.toString();
    return c.redirect(page.toString(), 302);
  })
  .get("/consent", async (c) => {
    const params = new URL(c.req.url).searchParams;
    const checked = await consentCheck(c, params);
    if ("status" in checked) return c.json(checked.body, checked.status, noStore);
    const { request, member } = checked;
    return c.json(
      {
        app: request.client.name,
        team: teamLabel(request.client.teamId),
        items: consentItems(request.scope),
        consented: await consented(c.env, request.client.id, member.id, request.scope),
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
      query?: unknown;
      approve?: unknown;
    } | null;
    const params = new URLSearchParams(typeof body?.query === "string" ? body.query : "");
    const checked = await consentCheck(c, params);
    if ("status" in checked) return c.json(checked.body, checked.status, noStore);
    const { request, member } = checked;
    if (body?.approve !== true) {
      return c.json(
        {
          to: backToApp(c.env, request.redirectUri, {
            error: "access_denied",
            state: request.state,
          }),
        },
        200,
        noStore,
      );
    }
    const code = await approve(c.env, request, member);
    return c.json(
      { to: backToApp(c.env, request.redirectUri, { code, state: request.state }) },
      200,
      noStore,
    );
  })
  .post("/token", async (c) => {
    if (!oidcReady(c.env)) return c.json(notReady, 503);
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
    const grant = field("grant_type");
    if (grant === "client_credentials") {
      return c.json(await appToken(c.env, client, field("scope")), 200, noStore);
    }
    if (grant === "refresh_token") {
      const refreshed = await refreshMemberToken(c.env, client, field("refresh_token"));
      if ("error" in refreshed) {
        return c.json(
          { error: refreshed.error, error_description: refreshed.description },
          refreshed.status,
          noStore,
        );
      }
      return c.json(refreshed, 200, noStore);
    }
    if (grant !== "authorization_code") {
      return c.json(
        {
          error: "unsupported_grant_type",
          error_description: "Use authorization_code, refresh_token or client_credentials.",
        },
        400,
        noStore,
      );
    }
    const result = await exchangeCode(
      c.env,
      client,
      field("code"),
      field("redirect_uri"),
      field("code_verifier"),
    );
    if ("error" in result) {
      return c.json(
        { error: result.error, error_description: result.description },
        result.status,
        noStore,
      );
    }
    return c.json(result, 200, noStore);
  })
  .on(["GET", "POST"], "/userinfo", async (c) => {
    const token = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
    const holder = token ? await tokenHolder(c.env, token) : null;
    // A member's claims: an app's own token has no member.
    if (!holder?.member) {
      return c.json({ error: "invalid_token" }, 401, {
        ...noStore,
        "WWW-Authenticate": 'Bearer error="invalid_token"',
      });
    }
    return c.json(claimsOf(holder.member, holder.scope), 200, noStore);
  });

/** The signed-in member for their own grants: never a kiosk's PIN session. */
async function grantHolder(c: Parameters<typeof signedIn>[0]) {
  const who = await signedIn(c);
  if (!who?.member) return { error: c.json({ error: "Sign in first." }, 401, noStore) };
  if (who.kiosk) {
    return { error: c.json({ error: "Not on a kiosk." }, 403, noStore) };
  }
  return { member: who.member };
}

oidcRouter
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

type ConsentProblem = {
  status: 400 | 401 | 403 | 503;
  body: { error: string; back?: string };
};

/**
 * Checks a consent request from the team's address: the authorization request, and that a member
 * the app is open to is signed in there (never on a kiosk). When it's the member who can't, `back`
 * takes them to the app with access_denied.
 */
async function consentCheck(
  c: Parameters<typeof signedIn>[0],
  params: URLSearchParams,
): Promise<{ request: AuthRequest; member: Member } | ConsentProblem> {
  if (!oidcReady(c.env))
    return { status: 503, body: { error: "Signing in to apps is off right now." } };
  const checked = await checkAuthRequest(c.env, params);
  if ("error" in checked) return { status: 400, body: { error: checked.description } };
  const back = backToApp(c.env, checked.redirectUri, {
    error: "access_denied",
    state: checked.state,
  });
  const who = await signedIn(c);
  if (!who) return { status: 401, body: { error: "Sign in first." } };
  if (who.kiosk) {
    return { status: 403, body: { error: "Apps can't be opened from a kiosk.", back } };
  }
  if (!who.member) return { status: 403, body: { error: "Your account isn't active.", back } };
  const why = cantSignIn(checked.client, who.member);
  if (why) return { status: 403, body: { error: why, back } };
  return { request: checked, member: who.member };
}

/** For the platform, over the service binding only: each external app's client. */
export const oidcInternalRouter = new Hono<AppEnv>()
  .put("/teams/:id/oidc-clients", async (c) => {
    const settings = clientSettingsOf(await c.req.json().catch(() => null));
    if (!settings)
      return c.json({ error: "Give the app's slug, name, who it's open to and scopes." }, 400);
    try {
      return c.json(await saveClient(c.env, c.req.param("id"), settings));
    } catch (err) {
      console.error("[oidc] save client", err);
      return c.json({ error: "No such team." }, 404);
    }
  })
  .post("/teams/:id/oidc-clients/:clientId/secret", async (c) => {
    const secret = await rotateClientSecret(c.env, c.req.param("id"), c.req.param("clientId"));
    if (!secret) return c.json({ error: "No such app." }, 404);
    return c.json({ clientSecret: secret });
  })
  // A Gearbox operator switches the app off (`{ off: true }`) or back on.
  .post("/teams/:id/oidc-clients/:clientId/switch", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { off?: unknown } | null;
    if (typeof body?.off !== "boolean") return c.json({ error: "Say off true or false." }, 400);
    const done = await switchClient(c.env, c.req.param("id"), c.req.param("clientId"), body.off);
    if (!done) return c.json({ error: "No such app." }, 404);
    return c.json({ ok: true });
  })
  .delete("/teams/:id/oidc-clients/:clientId", async (c) => {
    const deleted = await deleteClient(c.env, c.req.param("id"), c.req.param("clientId"));
    if (!deleted) return c.json({ error: "No such app." }, 404);
    return c.json({ ok: true });
  });
