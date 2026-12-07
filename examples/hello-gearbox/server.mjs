// SPDX-License-Identifier: AGPL-3.0-only
// Hello Gearbox: a small external app for a Gearbox team (apps/platform/docs/reference/external-apps.md).
//
// It shows the parts every external app needs:
// - checking each request came through Gearbox's gateway (the gateway secret);
// - signing members in with ID, over OpenID Connect (openid-client: discovery, PKCE, refresh);
// - calling the platform API as the member (their team's members, a DM to themselves) and as
//   the app itself (a post in the channel the team's admins chose);
// - refusing a form sent from another site's page.
//
// Sessions are kept in memory, so restarting signs everyone out: a real app keeps them in its
// database or a store.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import * as oidc from "openid-client";

// ---- Settings (environment, or .env: see example.env) ----

const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see example.env).`);
  return value;
};
const APP_URL = new URL(need("APP_URL"));
const ISSUER = new URL(need("ISSUER"));
const CLIENT_ID = need("CLIENT_ID");
const CLIENT_SECRET = need("CLIENT_SECRET");
const GATEWAY_SECRET = need("GATEWAY_SECRET");
const PORT = Number(process.env.PORT ?? 3001);

/** The platform API: beside the issuer, at /api/connect. */
const CONNECT = ISSUER.href.replace(/\/oidc\/?$/, "/connect");
/** What sign-in asks for: who they are, and what the app does as them. */
const SCOPE = "openid profile email members:read chat:dm";
const REDIRECT_URI = new URL("/callback", APP_URL).href;
/** Local dev's gateway is plain http; everywhere else is https. */
const LOCAL = APP_URL.protocol === "http:";

// ---- ID, as an OpenID Connect provider ----

const config = await oidc.discovery(ISSUER, CLIENT_ID, CLIENT_SECRET, undefined, {
  execute: LOCAL ? [oidc.allowInsecureRequests] : [],
});

/** A member's access token, refreshed when it has run out (or is about to). */
async function memberToken(session) {
  if (Date.now() < session.expiresAt - 60_000) return session.accessToken;
  const tokens = await oidc.refreshTokenGrant(config, session.refreshToken);
  keepTokens(session, tokens);
  return session.accessToken;
}

function keepTokens(session, tokens) {
  session.accessToken = tokens.access_token;
  session.refreshToken = tokens.refresh_token ?? session.refreshToken;
  session.expiresAt = Date.now() + (tokens.expiresIn() ?? 3600) * 1000;
}

/** The app's own token (client credentials), for what it does without a member. */
let appToken = { value: "", expiresAt: 0 };
async function appAccessToken() {
  if (Date.now() < appToken.expiresAt - 60_000) return appToken.value;
  const tokens = await oidc.clientCredentialsGrant(config);
  appToken = {
    value: tokens.access_token,
    expiresAt: Date.now() + (tokens.expiresIn() ?? 3600) * 1000,
  };
  return appToken.value;
}

/** A platform API call: GET, or POST with a JSON body. Answers the status and the JSON. */
async function platform(path, accessToken, body) {
  const res = await fetch(`${CONNECT}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// ---- Sessions (in memory) ----

/** Signed-in members, by session id: their claims and tokens. */
const sessions = new Map();
/** Sign-ins started, by state: the PKCE verifier and nonce. Ten minutes each. */
const pending = new Map();

const SESSION_COOKIE = "hello_session";
const LOGIN_COOKIE = "hello_login";

function cookiesOf(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? "")
      .split(";")
      .map((pair) => pair.trim().split("="))
      .filter(([name]) => name)
      .map(([name, ...value]) => [name, decodeURIComponent(value.join("="))]),
  );
}

/** A host-only cookie on the app's own address (the gateway drops any with a Domain). */
const cookie = (name, value, maxAge) =>
  `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${LOCAL ? "" : "; Secure"}`;

const sessionOf = (req) => sessions.get(cookiesOf(req)[SESSION_COOKIE]);

// ---- Checks on every request ----

/** Whether the request came through Gearbox's gateway: it carries the app's gateway secret. */
function fromGateway(req) {
  const sent = Buffer.from(String(req.headers["x-gearbox-gateway"] ?? ""));
  const secret = Buffer.from(GATEWAY_SECRET);
  return sent.length === secret.length && timingSafeEqual(sent, secret);
}

/**
 * Whether a form was sent from this app's own pages. Other teams' apps are on the same site
 * (the platform's domain), so a SameSite=Lax cookie doesn't stop their pages from posting here.
 */
const fromOwnPage = (req) => req.headers.origin === APP_URL.origin;

// ---- Pages ----

const html = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

function page(res, body, status = 200, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Hello Gearbox</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.5}
  button{font:inherit;padding:.45rem .9rem;border-radius:.5rem;border:1px solid #222;background:#222;color:#fff;cursor:pointer}
  form{display:inline} .muted{color:#666} .note{background:#f4f4f5;padding:.5rem .75rem;border-radius:.5rem}
</style></head><body><h1>Hello Gearbox</h1>${body}</body></html>`);
}

const redirect = (res, to, headers = {}) => {
  res.writeHead(303, { Location: to, ...headers });
  res.end();
};

async function home(req, res, url) {
  const session = sessionOf(req);
  if (!session) {
    return page(
      res,
      `<p>An example app for your team.</p>
<form method="post" action="/login"><button>Sign in with Gearbox</button></form>`,
    );
  }
  const { name, roles, team } = session.claims;
  const note = url.searchParams.get("note");
  let body = `<p>Signed in as <strong>${html(name ?? "a member")}</strong> of ${html(team)}${
    roles?.length ? ` (${html(roles.join(", "))})` : ""
  }.</p>${note ? `<p class="note">${html(note)}</p>` : ""}`;

  // The team's members, as the signed-in member sees them (members:read).
  const members = await platform("/members", await memberToken(session));
  body +=
    members.status === 200
      ? `<h2>Your team</h2><ul>${members.data.members
          .map(
            (m) =>
              `<li>${html(m.name)} <span class="muted">${html(m.roles.join(", "))}</span></li>`,
          )
          .join("")}</ul>`
      : `<p class="muted">Members: ${html(members.data.error ?? members.status)}</p>`;

  body += `<h2>Try it</h2>
<p><form method="post" action="/dm-me"><button>Send me a DM</button></form>
<form method="post" action="/post"><button>Post in the team's channel</button></form>
<form method="post" action="/logout"><button>Sign out</button></form></p>`;
  page(res, body);
}

/** Starts a sign-in: off to ID, with PKCE and a nonce. */
async function login(req, res) {
  for (const [state, started] of pending) {
    if (Date.now() - started.startedAt > 600_000) pending.delete(state);
  }
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  pending.set(state, { verifier, nonce, startedAt: Date.now() });
  const to = oidc.buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });
  redirect(res, to.href, { "Set-Cookie": cookie(LOGIN_COOKIE, state, 600) });
}

/** ID sends the member back here with a code: trade it for their tokens. */
async function callback(req, res, url) {
  const state = cookiesOf(req)[LOGIN_COOKIE];
  const started = state && pending.get(state);
  pending.delete(state);
  if (!started || Date.now() - started.startedAt > 600_000) {
    return page(res, `<p>That sign-in ran out. <a href="/">Start again</a>.</p>`, 400);
  }
  if (url.searchParams.get("error") === "access_denied") {
    return page(res, `<p>You didn't allow the app. <a href="/">Back</a></p>`);
  }
  let tokens;
  try {
    tokens = await oidc.authorizationCodeGrant(
      config,
      new URL(url.pathname + url.search, APP_URL),
      {
        pkceCodeVerifier: started.verifier,
        expectedState: state,
        expectedNonce: started.nonce,
        idTokenExpected: true,
      },
    );
  } catch (err) {
    return page(res, `<p>Sign-in failed: ${html(err.message)}. <a href="/">Back</a></p>`, 400);
  }
  const id = randomBytes(32).toString("base64url");
  const session = { claims: tokens.claims() };
  keepTokens(session, tokens);
  sessions.set(id, session);
  redirect(res, "/", {
    "Set-Cookie": [cookie(SESSION_COOKIE, id, 30 * 86_400), cookie(LOGIN_COOKIE, "", 0)],
  });
}

/** A DM to the signed-in member, sent as them (chat:dm). */
async function dmMe(req, res) {
  const session = sessionOf(req);
  if (!session) return redirect(res, "/");
  const sent = await platform("/chat/dm", await memberToken(session), {
    userIds: [session.claims.sub],
    text: "Hello from Hello Gearbox!",
  });
  const note =
    sent.status === 200
      ? sent.data.sent
        ? "Sent: check your team's chat."
        : "Not sent: link your team's chat on your Account page."
      : `Not sent: ${sent.data.error}`;
  redirect(res, `/?note=${encodeURIComponent(note)}`);
}

/** A post in the channel the team's admins chose, as the app itself (chat:post, app token). */
async function post(req, res) {
  const session = sessionOf(req);
  if (!session) return redirect(res, "/");
  const posted = await platform("/chat/post", await appAccessToken(), {
    text: `${session.claims.name ?? "A member"} says hello from Hello Gearbox.`,
  });
  const note = posted.status === 200 ? "Posted." : `Not posted: ${posted.data.error}`;
  redirect(res, `/?note=${encodeURIComponent(note)}`);
}

function logout(req, res) {
  sessions.delete(cookiesOf(req)[SESSION_COOKIE]);
  redirect(res, "/", { "Set-Cookie": cookie(SESSION_COOKIE, "", 0) });
}

// ---- The server ----

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", APP_URL);
  try {
    if (!fromGateway(req)) {
      return page(res, `<p>Open this app from your team's Gearbox address.</p>`, 403);
    }
    if (req.method === "GET" && url.pathname === "/") return await home(req, res, url);
    if (req.method === "GET" && url.pathname === "/callback") return await callback(req, res, url);
    if (req.method === "POST") {
      if (!fromOwnPage(req)) return page(res, "<p>That form came from another page.</p>", 403);
      if (url.pathname === "/login") return await login(req, res);
      if (url.pathname === "/dm-me") return await dmMe(req, res);
      if (url.pathname === "/post") return await post(req, res);
      if (url.pathname === "/logout") return logout(req, res);
    }
    page(res, `<p>Not found. <a href="/">Home</a></p>`, 404);
  } catch (err) {
    console.error(err);
    page(res, "<p>Something went wrong.</p>", 500);
  }
}).listen(PORT, () => {
  console.log(`Hello Gearbox on port ${PORT}, at ${APP_URL.href}`);
});
