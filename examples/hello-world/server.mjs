// SPDX-License-Identifier: AGPL-3.0-only
// Hello World: the smallest external app for a Gearbox team.
//
// What it does:
//   1. Checks that every request came through Gearbox's gateway.
//   2. Signs members in by itself: a visitor without a session is sent to ID and comes straight
//      back, already signed in (ID only asks the first time, to allow the app).
//   3. Shows Gearbox's team bar at the top, so it looks like the team's other apps.
//
// The full contract is apps/platform/docs/reference/external-apps.md ("Building an external
// app" on the docs site).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import * as oidc from "openid-client";

// ---------------------------------------------------------------------------------------------
// Settings, from the environment or .env (see example.env)
// ---------------------------------------------------------------------------------------------

for (const name of ["APP_URL", "ISSUER", "CLIENT_ID", "CLIENT_SECRET", "GATEWAY_SECRET"]) {
  if (!process.env[name]) throw new Error(`Set ${name} in .env (see example.env).`);
}

const APP_URL = new URL(process.env.APP_URL); // this app's address on Gearbox
const ISSUER = new URL(process.env.ISSUER); // ID's OpenID Connect address
const CLIENT_ID = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
const GATEWAY_SECRET = process.env.GATEWAY_SECRET;
const PORT = Number(process.env.PORT ?? 3002);

const APP_NAME = "Hello World";
const CALLBACK_URL = new URL("/callback", APP_URL).href;
const PLATFORM_API = ISSUER.href.replace(/\/oidc\/?$/, "/connect"); // beside the issuer
const IS_LOCAL = APP_URL.protocol === "http:"; // only local dev runs without https

// ---------------------------------------------------------------------------------------------
// Signing in with ID (OpenID Connect)
// ---------------------------------------------------------------------------------------------

// Reads ID's settings (its addresses and keys) once, when the app starts.
const id = await oidc.discovery(ISSUER, CLIENT_ID, CLIENT_SECRET, undefined, {
  execute: IS_LOCAL ? [oidc.allowInsecureRequests] : [],
});

// Signed-in members, by session id. In memory to keep the example short: restarting signs
// everyone in again (without them noticing). A real app keeps these in its database.
const sessions = new Map();

// Sign-ins on their way through ID, by their `state`.
const signIns = new Map();

/** Sends the visitor to ID. They come back to /callback. */
async function startSignIn(res) {
  const signIn = {
    verifier: oidc.randomPKCECodeVerifier(),
    nonce: oidc.randomNonce(),
  };
  const state = oidc.randomState();
  signIns.set(state, signIn);
  setTimeout(() => signIns.delete(state), 10 * 60_000); // ten minutes to finish

  const idPage = oidc.buildAuthorizationUrl(id, {
    redirect_uri: CALLBACK_URL,
    scope: "openid profile",
    state,
    nonce: signIn.nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(signIn.verifier),
    code_challenge_method: "S256",
  });
  redirect(res, idPage.href, setCookie("sign_in", state, 10 * 60));
}

/** ID sends the member back here: trade the code for their tokens and start a session. */
async function finishSignIn(req, res, url) {
  const state = readCookies(req).sign_in;
  const signIn = signIns.get(state);
  signIns.delete(state);

  // Stop here instead of sending them to ID again, or a refusal would go round in a loop.
  if (!signIn || url.searchParams.has("error")) {
    return showPage(res, null, `<p>You aren't signed in. <a href="/">Try again</a></p>`, 400);
  }

  const tokens = await oidc.authorizationCodeGrant(
    id,
    new URL(url.pathname + url.search, APP_URL),
    {
      pkceCodeVerifier: signIn.verifier,
      expectedState: state,
      expectedNonce: signIn.nonce,
      idTokenExpected: true,
    },
  );

  const sessionId = randomBytes(32).toString("base64url");
  sessions.set(sessionId, {
    name: tokens.claims().name,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expiresIn() ?? 3600) * 1000,
  });
  redirect(res, "/", [setCookie("session", sessionId, 30 * 86_400), setCookie("sign_in", "", 0)]);
}

/** The member's access token, renewed when it runs out (it lasts an hour). */
async function accessTokenOf(session) {
  if (Date.now() > session.expiresAt - 60_000) {
    const tokens = await oidc.refreshTokenGrant(id, session.refreshToken);
    session.accessToken = tokens.access_token;
    session.refreshToken = tokens.refresh_token ?? session.refreshToken;
    session.expiresAt = Date.now() + (tokens.expiresIn() ?? 3600) * 1000;
  }
  return session.accessToken;
}

// ---------------------------------------------------------------------------------------------
// The team: its name, colors and the apps this member can open, for the team bar
// ---------------------------------------------------------------------------------------------

async function teamOf(session) {
  const res = await fetch(`${PLATFORM_API}/team`, {
    headers: { Authorization: `Bearer ${await accessTokenOf(session)}` },
  });
  return res.ok ? await res.json() : null;
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

/** A page with the team bar at the top. */
function showPage(res, bar, content, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${APP_NAME}</title>
  <!-- The team bar, served by Gearbox on this app's own address. -->
  <script src="/.well-known/gearbox/bar.js" defer></script>
  <style>
    /* The bar sets these to the team's colors, light or dark. */
    body { margin: 0; font-family: system-ui, sans-serif; background: var(--gearbox-page); color: var(--gearbox-text); }
    main { max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
    .card { background: var(--gearbox-surface); border: 1px solid var(--gearbox-line); border-radius: 0.75rem; padding: 1.25rem; }
    a { color: var(--gearbox-accent); }
  </style>
</head>
<body>
  ${bar ?? ""}
  <main>${content}</main>
</body>
</html>`);
}

/** The team bar: the app's name, its pages, who's signed in, and the team for the menu. */
function teamBar(session, team) {
  // Inside <script>, "</" would end it early: write it as an escape instead.
  const teamJson = JSON.stringify(team).replaceAll("<", "\\u003c");
  return `<gearbox-bar app-name="${escapeHtml(APP_NAME)}" member="${escapeHtml(session.name)}">
    <a href="/">Home</a>
    <script type="application/json">${teamJson}</script>
  </gearbox-bar>`;
}

async function homePage(req, res) {
  const session = sessions.get(readCookies(req).session);
  if (!session) return startSignIn(res); // not signed in yet: off to ID, and straight back

  let team;
  try {
    team = await teamOf(session);
  } catch {
    // Their sign-in can't be renewed (they took back the app's access): sign them in again.
    sessions.delete(readCookies(req).session);
    return startSignIn(res);
  }
  showPage(
    res,
    teamBar(session, team),
    `<div class="card">
      <h1>Hello, ${escapeHtml(session.name)}!</h1>
      <p>Welcome to ${escapeHtml(team?.name ?? "your team")}'s Hello World app.</p>
    </div>`,
  );
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

/** Whether a request came through Gearbox's gateway: only it knows the gateway secret. */
function cameThroughGateway(req) {
  const sent = Buffer.from(req.headers["x-gearbox-gateway"] ?? "");
  const secret = Buffer.from(GATEWAY_SECRET);
  return sent.length === secret.length && timingSafeEqual(sent, secret);
}

function readCookies(req) {
  const cookies = {};
  for (const pair of (req.headers.cookie ?? "").split(";")) {
    const [name, ...value] = pair.trim().split("=");
    if (name) cookies[name] = decodeURIComponent(value.join("="));
  }
  return cookies;
}

/** A cookie for this app's address only. */
function setCookie(name, value, maxAgeSeconds) {
  const secure = IS_LOCAL ? "" : "; Secure";
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure}`;
}

function redirect(res, to, cookies = []) {
  res.writeHead(303, { Location: to, "Set-Cookie": cookies });
  res.end();
}

function escapeHtml(text = "") {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(text).replace(/[&<>"']/g, (ch) => entities[ch]);
}

// ---------------------------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------------------------

createServer(async (req, res) => {
  const url = new URL(req.url, APP_URL);
  try {
    if (!cameThroughGateway(req)) {
      return showPage(res, null, "<p>Open this app from your team's Gearbox address.</p>", 403);
    }
    if (url.pathname === "/") return await homePage(req, res);
    if (url.pathname === "/callback") return await finishSignIn(req, res, url);
    showPage(res, null, `<p>Not found. <a href="/">Home</a></p>`, 404);
  } catch (err) {
    console.error(err);
    showPage(res, null, "<p>Something went wrong.</p>", 500);
  }
}).listen(PORT, () => console.log(`${APP_NAME} on port ${PORT}: open ${APP_URL.href}`));
