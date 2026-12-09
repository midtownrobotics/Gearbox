#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// A small external app for trying Gearbox's external apps locally (docs/roadmap/connections.md):
// the gateway forwards to it, and members sign in to it through ID's OpenID Connect. No
// dependencies: Node 22 or later. See README.md.
//
//   CLIENT_ID=… CLIENT_SECRET=… GATEWAY_SECRET=… node examples/external-app/server.mjs

import { createHash, randomBytes, timingSafeEqual, webcrypto } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";

const PORT = Number(process.env.PORT ?? 3000);
const ISSUER = process.env.ISSUER ?? "http://id.gearbox.localhost:8796/api/oidc";
// From the environment, or pasted into the page's setup form, which saves them in .secrets.json
// beside this file (kept out of git) for the next start.
const SAVED = new URL("./.secrets.json", import.meta.url);
const saved = existsSync(SAVED) ? JSON.parse(readFileSync(SAVED, "utf8")) : {};
let CLIENT_ID = process.env.CLIENT_ID ?? saved.clientId ?? "";
let CLIENT_SECRET = process.env.CLIENT_SECRET ?? saved.clientSecret ?? "";
let GATEWAY_SECRET = process.env.GATEWAY_SECRET ?? saved.gatewaySecret ?? "";
const SCOPE = process.env.SCOPE ?? "openid profile email";
/** The platform API (C.6): beside the issuer, at /api/connect. */
const CONNECT = ISSUER.replace(/\/oidc$/, "/connect");
/** Where `*.localhost` names are: the dev gateway listens on 127.0.0.1. */
const LOCALHOST = process.env.LOCALHOST ?? "127.0.0.1";

// ---- Talking to Gearbox ----

/**
 * An HTTP request, sent to 127.0.0.1 for a `*.localhost` name (Node doesn't always resolve
 * those) with the name in the Host header. Answers the status and the body as JSON (or text).
 */
function call(url, { method = "GET", headers = {}, body } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname.endsWith("localhost") ? LOCALHOST : target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method,
        headers: { Host: target.host, Accept: "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

let discovery = null;
/** ID's discovery document, fetched once. */
async function config() {
  if (discovery) return discovery;
  const res = await call(`${ISSUER}/.well-known/openid-configuration`);
  if (res.status !== 200 || !res.json) {
    throw new Error(`Discovery answered ${res.status}: ${res.text.slice(0, 200)}`);
  }
  discovery = res.json;
  return discovery;
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const fromB64url = (text) => Buffer.from(text, "base64url");

/** Checks an ID token's signature against ID's keys and its claims; answers the claims. */
async function verifyIdToken(idToken, nonce) {
  const [head, body, signature] = idToken.split(".");
  const header = JSON.parse(fromB64url(head).toString());
  const claims = JSON.parse(fromB64url(body).toString());
  const { jwks_uri } = await config();
  const { json } = await call(jwks_uri);
  const jwk = json?.keys?.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error(`No key ${header.kid} in ${jwks_uri}`);
  const key = await webcrypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await webcrypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromB64url(signature),
    new TextEncoder().encode(`${head}.${body}`),
  );
  const problems = [
    !ok && "the signature is wrong",
    claims.iss !== ISSUER && `iss is ${claims.iss}`,
    claims.aud !== CLIENT_ID && `aud is ${claims.aud}`,
    claims.exp * 1000 < Date.now() && "it has expired",
    claims.nonce !== nonce && "the nonce doesn't match",
  ].filter(Boolean);
  if (problems.length) throw new Error(`ID token rejected: ${problems.join(", ")}`);
  return claims;
}

// ---- The app's own sessions (kept in .sessions.json beside this file, out of git, so restarting
// the app doesn't sign everyone out) ----

const SESSIONS_FILE = new URL("./.sessions.json", import.meta.url);

/** Signed-in browsers: session id → { claims, accessToken, refreshToken, scope, signedInAt }. */
class SavedSessions extends Map {
  set(id, session) {
    super.set(id, session);
    this.save();
    return this;
  }
  delete(id) {
    const had = super.delete(id);
    this.save();
    return had;
  }
  save() {
    if (!this.loaded) return;
    writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(this)), { mode: 0o600 });
  }
}
const sessions = new SavedSessions();
if (existsSync(SESSIONS_FILE)) {
  for (const [id, session] of Object.entries(JSON.parse(readFileSync(SESSIONS_FILE, "utf8")))) {
    sessions.set(id, session);
  }
}
sessions.loaded = true;
/** Sign-ins under way: state → { verifier, nonce, redirectUri }. */
const pending = new Map();

function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([name]) => name),
  );
}

const cookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

// ---- Pages ----

const html = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
  );

/**
 * Gearbox's team bar, served by the gateway on this app's own address (`/.well-known/gearbox/bar.js`).
 * Given the member's `GET /connect/team` answer it lists the apps they can open; without it, it
 * shows the team's look and links (the gateway's `team.json`).
 */
/** The bar for a signed-in member: with their GET /connect/team answer, so it lists their apps. */
async function barFor(session) {
  if (!session) return teamBar(null, null);
  const ask = () =>
    call(`${CONNECT}/team`, {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    }).catch(() => null);
  let answer = await ask();
  // The access token lasts an hour: trade the refresh token for a new one, once.
  if (answer?.status === 401 && (await refreshSession(session))) answer = await ask();
  return teamBar(answer?.status === 200 ? answer.json : null, session);
}

/** A member's new tokens for their refresh token; false if it didn't work (sign in again). */
async function refreshSession(session) {
  if (!session.refreshToken || !CLIENT_ID || !CLIENT_SECRET) return false;
  const { token_endpoint } = await config();
  const res = await call(token_endpoint, {
    method: "POST",
    headers: { Authorization: basic(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: session.refreshToken,
    }).toString(),
  }).catch(() => null);
  if (res?.status !== 200) return false;
  session.accessToken = res.json.access_token;
  session.refreshToken = res.json.refresh_token ?? session.refreshToken;
  sessions.save();
  return true;
}

function teamBar(team, session) {
  const data = team
    ? `<script type="application/json">${JSON.stringify(team).replace(/</g, "\\u003c")}</script>`
    : "";
  const member = session ? ` member="${html(session.claims.name ?? "")}"` : "";
  // The app's own pages, across the bar like a built-in app's (the bar marks the one you're on).
  const pages = '<a href="/">Overview</a><a href="/api">API</a>';
  return `<gearbox-bar app-name="Test app"${member}>${pages}${data}</gearbox-bar>`;
}

/**
 * The page's styles: every color is the team's, from the `--gearbox-*` variables the team bar sets
 * for the theme it shows (with a neutral look in each theme until it has loaded, or on plain
 * localhost, where there's no bar). Red and green only for errors and for things that worked.
 */
const STYLES = `
:root{color-scheme:light;--page:var(--gearbox-page,#f7f7f8);--surface:var(--gearbox-surface,#fff);--inset:var(--gearbox-inset,#f0f0f2);--line:var(--gearbox-line,#e3e3e7);--text:var(--gearbox-text,#18181b);--muted:var(--gearbox-muted,#6b6b74);--accent:var(--gearbox-accent,#3f3f46);--fill:var(--gearbox-fill,#27272a);--on-fill:var(--gearbox-on-fill,#fff);--good:#15803d;--bad:#b91c1c}
html[data-theme=dark]{color-scheme:dark;--page:var(--gearbox-page,#121214);--surface:var(--gearbox-surface,#1c1c20);--inset:var(--gearbox-inset,#26262b);--line:var(--gearbox-line,#33333a);--text:var(--gearbox-text,#ececef);--muted:var(--gearbox-muted,#a1a1aa);--accent:var(--gearbox-accent,#d4d4d8);--fill:var(--gearbox-fill,#e4e4e7);--on-fill:var(--gearbox-on-fill,#18181b);--good:#4ade80;--bad:#f87171}
*{box-sizing:border-box} [hidden]{display:none!important}
body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--page);color:var(--text)}
main{max-width:48rem;margin:1.5rem auto 4rem;padding:0 1rem}
a{color:var(--accent)} h1{font-size:1.75rem;line-height:1.2;margin:0 0 .35rem} h2{font-size:1.1rem;margin:2rem 0 .6rem} h3{font-size:1rem;margin:1.5rem 0 .5rem}
p{margin:.5rem 0} .muted{color:var(--muted)} .ok{color:var(--good)} .bad{color:var(--bad)}
table{width:100%;border-collapse:separate;border-spacing:0;margin:.5rem 0 1.25rem;background:var(--surface);border:1px solid var(--line);border-radius:.6rem}
td,th{padding:.55rem .8rem;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:anywhere} tr:last-child>*{border-bottom:0}
th{width:13rem;font-weight:600;font-size:.9rem;color:var(--muted)}
a.button,button{display:inline-flex;align-items:center;gap:.4rem;padding:.5rem 1rem;border-radius:.5rem;border:1px solid var(--fill);background:var(--fill);color:var(--on-fill);text-decoration:none;font:inherit;font-weight:600;cursor:pointer}
a.button:hover,button:hover{filter:brightness(1.08)} a.button.secondary,button.secondary{background:var(--surface);color:var(--text);border-color:var(--line)}
button.small{padding:.2rem .65rem;font-size:.85rem} button:disabled{opacity:.5;cursor:wait}
label{display:grid;gap:.2rem;font-size:.9rem;color:var(--muted)}
input,select{font:inherit;color:var(--text);background:var(--surface);padding:.45rem .6rem;border:1px solid var(--line);border-radius:.4rem;max-width:100%}
input:focus,select:focus,button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
details{background:var(--surface);border:1px solid var(--line);border-radius:.6rem;padding:.6rem .8rem;margin:.75rem 0} summary{cursor:pointer;font-weight:600}
.out details{background:none;border:0;padding:0;margin:.25rem 0} .out summary{font-weight:400}
code{font:.88em ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:var(--inset);color:var(--text);padding:.75rem;border-radius:.5rem;overflow:auto;max-height:28rem;font-size:.85rem;margin:.25rem 0}
form.endpoint{display:grid;gap:.55rem;background:var(--surface);border:1px solid var(--line);border-radius:.6rem;padding:.9rem;margin:.75rem 0}
.head{display:flex;flex-wrap:wrap;align-items:center;gap:.45rem}
.method{font:700 .72rem ui-monospace,monospace;padding:.12rem .45rem;border-radius:.3rem;background:var(--inset);color:var(--muted)}
.method.get{background:rgba(59,130,246,.15);color:#3b82f6} .method.post{background:rgba(34,197,94,.15);color:#16a34a}
.method.put{background:rgba(245,158,11,.18);color:#d97706} .method.delete{background:rgba(239,68,68,.15);color:#ef4444}
.scope{font-size:.78rem;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:0 .55rem}
.out{border-top:1px solid var(--line);padding-top:.6rem} .status{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;overflow-wrap:anywhere}
.badge{font-weight:700;padding:.05rem .5rem;border-radius:.3rem;color:#fff} .badge.good{background:#15803d} .badge.fail{background:#b91c1c}
.answer{display:flex;align-items:center;gap:.5rem;margin-top:.5rem}
.searchbar{position:sticky;top:3.5rem;z-index:1;background:var(--page);padding:.6rem 0} #search{width:100%} #count{font-size:.85rem;color:var(--muted);margin:.25rem 0 0}
`;

/** Before the page draws: the member's saved choice (Gearbox's shared cookie), else the device's. */
const THEME_FIRST = `document.documentElement.dataset.theme=(document.cookie.match(/(?:^|; *)g3_theme=(light|dark)/)||[])[1]||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");`;

function page(res, title, body, status = 200, headers = {}, bar = "") {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)}</title>
<script>${THEME_FIRST}</script><style>${STYLES}</style>
<script src="/.well-known/gearbox/bar.js" defer></script></head>
<body>${bar || teamBar(null, null)}<main>${body}</main></body></html>`);
}

const rows = (entries) =>
  `<table>${entries
    .map(([name, value]) => `<tr><th>${html(name)}</th><td>${value}</td></tr>`)
    .join("")}</table>`;
const yes = (text) => `<span class="ok">✔ ${html(text)}</span>`;
const no = (text) => `<span class="bad">✘ ${html(text)}</span>`;

/** What the gateway told us about this request. */
function gatewayFacts(req) {
  const secret = req.headers["x-gearbox-gateway"];
  return [
    [
      "Came through the gateway",
      !secret
        ? no("no X-Gearbox-Gateway: open the app at its Gearbox address, not localhost")
        : !GATEWAY_SECRET
          ? `${html("X-Gearbox-Gateway is set, but GATEWAY_SECRET isn't, so it can't be checked")}`
          : secret === GATEWAY_SECRET
            ? yes("X-Gearbox-Gateway matches GATEWAY_SECRET")
            : no("X-Gearbox-Gateway doesn't match GATEWAY_SECRET"),
    ],
    ["Team (X-Gearbox-Team)", html(req.headers["x-gearbox-team"] ?? "—")],
    [
      "Theme (X-Gearbox-Theme)",
      html(req.headers["x-gearbox-theme"] ?? "— (not chosen: the team's default)"),
    ],
    ["Address (X-Forwarded-Host)", html(req.headers["x-forwarded-host"] ?? "—")],
    [
      "Gearbox cookies reached it",
      /(^|;\s*)(__Host-)?g3_/.test(req.headers.cookie ?? "")
        ? no("yes: the gateway should have removed them")
        : yes("none"),
    ],
  ];
}

/** The address the browser sees this app at (its Gearbox address, through the gateway). */
function appOrigin(req) {
  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  return `${proto}://${host}`;
}

async function home(req, res) {
  const session = sessions.get(cookies(req).testapp_session);
  const setup = [
    ["Issuer", html(ISSUER)],
    ["Client ID", CLIENT_ID ? html(CLIENT_ID) : no("CLIENT_ID isn't set")],
    ["Client secret", CLIENT_SECRET ? yes("set") : no("CLIENT_SECRET isn't set")],
    ["Scopes asked for", html(SCOPE)],
  ];
  let body = `<h1>Test external app</h1>
<p class="muted">A team's own app, served from <code>localhost:${PORT}</code> through Gearbox's gateway.</p>
<h2>This request</h2>${rows(gatewayFacts(req))}<h2>Sign-in setup</h2>${rows(setup)}
<details${CLIENT_ID && CLIENT_SECRET ? "" : " open"}><summary>Paste the secrets Manage Apps showed</summary>
<form method="post" action="/setup" style="display:grid;gap:.5rem;max-width:30rem;margin:.75rem 0 1.5rem">
<label>Client ID <input name="client_id" value="${html(CLIENT_ID)}" style="width:100%"></label>
<label>Client secret <input name="client_secret" type="password" placeholder="${CLIENT_SECRET ? "(set: leave empty to keep)" : ""}" style="width:100%"></label>
<label>Gateway secret <input name="gateway_secret" type="password" placeholder="${GATEWAY_SECRET ? "(set: leave empty to keep)" : ""}" style="width:100%"></label>
<button type="submit">Save</button></form></details>`;
  if (session) {
    const c = session.claims;
    body += `<h2>Signed in</h2>${rows([
      ["Name", html(c.name ?? "— (no profile scope)")],
      ["Email", html(c.email ?? "— (no email scope)")],
      ["Team", html(c.team)],
      ["Roles", html(c.roles?.length ? c.roles.join(", ") : "member")],
      ["User id (sub)", html(c.sub)],
      ["Session type", html(c.session_type)],
      ["Scopes granted", html(session.scope ?? "—")],
      ["Signed in", html(new Date(session.signedInAt).toLocaleString())],
    ])}
<p><a class="button" href="/api">API</a> <a class="button" href="/userinfo">Ask ID again (userinfo)</a>
<a class="button secondary" href="/login">Sign in again</a>
<a class="button secondary" href="/logout">Sign out</a></p>
<h3>ID token claims (signature checked)</h3><pre>${html(JSON.stringify(c, null, 2))}</pre>`;
  } else {
    body += `<h2>Not signed in</h2><p><a class="button" href="/login">Sign in with Gearbox</a> <a class="button secondary" href="/api">API</a></p>`;
  }
  body += serviceSection();
  // The team's bar, from the platform API (any member token can ask).
  page(res, "Test external app", body, 200, {}, await barFor(session));
}

async function login(req, res, here) {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    return page(res, "Not set up", "<h1>Set CLIENT_ID and CLIENT_SECRET first</h1>", 500);
  }
  const { authorization_endpoint } = await config();
  const state = b64url(randomBytes(16));
  const nonce = b64url(randomBytes(16));
  const verifier = b64url(randomBytes(32));
  const redirectUri = `${appOrigin(req)}/callback`;
  pending.set(state, { verifier, nonce, redirectUri });
  const url = new URL(authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: here.searchParams.get("scope") || SCOPE,
    state,
    nonce,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
  }).toString();
  res.writeHead(302, {
    Location: url.toString(),
    "Set-Cookie": cookie("testapp_state", state, 600),
  });
  res.end();
}

async function callback(req, res, url) {
  const params = url.searchParams;
  const state = params.get("state") ?? "";
  const started = pending.get(state);
  const fail = (why) =>
    page(
      res,
      "Sign-in failed",
      `<h1>Sign-in failed</h1><p class="bad">${html(why)}</p><p><a class="button" href="/">Back</a></p>`,
      400,
    );
  if (!started || cookies(req).testapp_state !== state) {
    return fail("Unknown or reused state: start again from the app.");
  }
  pending.delete(state);
  if (params.get("iss") !== ISSUER) return fail(`iss is ${params.get("iss")}, not ${ISSUER}.`);
  if (params.get("error")) {
    return fail(`${params.get("error")}: ${params.get("error_description") ?? "(no description)"}`);
  }
  const { token_endpoint } = await config();
  const token = await call(token_endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${Buffer.from(
        `${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`,
      ).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: params.get("code") ?? "",
      redirect_uri: started.redirectUri,
      code_verifier: started.verifier,
    }).toString(),
  });
  if (token.status !== 200)
    return fail(`The token endpoint answered ${token.status}: ${token.text}`);
  let claims;
  try {
    claims = await verifyIdToken(token.json.id_token, started.nonce);
  } catch (err) {
    return fail(err.message);
  }
  const id = b64url(randomBytes(24));
  sessions.set(id, {
    claims,
    accessToken: token.json.access_token,
    refreshToken: token.json.refresh_token,
    scope: token.json.scope,
    signedInAt: Date.now(),
  });
  res.writeHead(302, {
    Location: "/",
    "Set-Cookie": [cookie("testapp_session", id, 30 * 86400), cookie("testapp_state", "", 0)],
  });
  res.end();
}

async function userinfo(req, res) {
  const session = sessions.get(cookies(req).testapp_session);
  if (!session)
    return page(res, "Not signed in", '<h1>Not signed in</h1><a href="/">Back</a>', 401);
  const { userinfo_endpoint } = await config();
  const answer = await call(userinfo_endpoint, {
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  page(
    res,
    "Userinfo",
    `<h1>Userinfo</h1><p>${
      answer.status === 200
        ? yes("The access token still works")
        : no(
            `ID answered ${answer.status}: the token was revoked or expired, or the member can't use the app any more`,
          )
    }</p><pre>${html(answer.text)}</pre><p><a class="button" href="/">Back</a></p>`,
  );
}

/** The setup form: the client and gateway secrets, until the app stops. */
async function setupForm(req, res) {
  let text = "";
  for await (const chunk of req) text += chunk;
  const form = new URLSearchParams(text);
  const clientId = form.get("client_id")?.trim();
  if (clientId && !clientId.startsWith("gbx_")) {
    return page(
      res,
      "Not a client ID",
      `<h1>That isn't a client ID</h1><p>A client ID starts with <code>gbx_</code>. The longer values are the secrets.</p><p><a href="/">Back</a></p>`,
      400,
    );
  }
  CLIENT_ID = clientId || CLIENT_ID;
  CLIENT_SECRET = form.get("client_secret")?.trim() || CLIENT_SECRET;
  GATEWAY_SECRET = form.get("gateway_secret")?.trim() || GATEWAY_SECRET;
  appTokenNow = "";
  writeFileSync(
    SAVED,
    `${JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, gatewaySecret: GATEWAY_SECRET }, null, 2)}\n`,
    { mode: 0o600 },
  );
  res.writeHead(303, { Location: "/" });
  res.end();
}

function logout(req, res) {
  sessions.delete(cookies(req).testapp_session);
  res.writeHead(302, { Location: "/", "Set-Cookie": cookie("testapp_session", "", 0) });
  res.end();
}

// ---- API page: run an endpoint, see its answer ----

/** A Basic Authorization header for the client. */
const basic = () =>
  `Basic ${Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`).toString("base64")}`;

/** The app token from the last "App token" run (an hour), kept until the app stops. */
let appTokenNow = "";

/**
 * Each endpoint the page can run. `as`: which token it's called with ("member", "app", or
 * "either" for a choice; "client" for the token endpoint, with the client's secret). `fields`: the
 * boxes it asks for, with what's in them to start.
 */
const ENDPOINTS = [
  {
    id: "app-token",
    method: "POST",
    path: () => "/oidc/token",
    title: "App token (client credentials)",
    note: "Gets a token that acts as the app. The calls below with “as the app” use it.",
    as: "client",
    fields: [{ name: "scope", label: "Scopes (empty: every one the app was given)", value: "" }],
    form: (f) => ({ grant_type: "client_credentials", ...(f.scope ? { scope: f.scope } : {}) }),
  },
  {
    id: "refresh",
    method: "POST",
    path: () => "/oidc/token",
    title: "Refresh your member token",
    note: "Trades your refresh token for new tokens. The old refresh token stops working.",
    as: "client",
    needsSession: true,
    form: (_f, session) => ({ grant_type: "refresh_token", refresh_token: session.refreshToken }),
  },
  {
    id: "userinfo",
    method: "GET",
    path: () => "/oidc/userinfo",
    title: "Userinfo",
    as: "member",
  },
  { id: "me", method: "GET", path: () => "/connect/me", title: "Who the token is", as: "either" },
  {
    id: "team",
    method: "GET",
    path: () => "/connect/team",
    title: "The team: names, colors, links and apps",
    as: "either",
  },
  {
    id: "members",
    method: "GET",
    path: () => "/connect/members",
    title: "Team members",
    scope: "members:read",
    as: "either",
  },
  {
    id: "dm",
    method: "POST",
    path: () => "/connect/chat/dm",
    title: "DM members",
    scope: "chat:dm",
    as: "either",
    fields: [
      { name: "userIds", label: "Member ids, comma-separated (empty: you)", value: "" },
      { name: "text", label: "Message", value: "Hello from the example app." },
    ],
    json: (f, session) => ({
      userIds: f.userIds
        ? f.userIds
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : [session?.claims.sub].filter(Boolean),
      text: f.text,
    }),
  },
  {
    id: "post",
    method: "POST",
    path: () => "/connect/chat/post",
    title: "Post in the app's channel",
    scope: "chat:post",
    as: "either",
    fields: [{ name: "text", label: "Message", value: "Hello from the example app." }],
    json: (f) => ({ text: f.text }),
  },
  {
    id: "printers",
    method: "GET",
    path: () => "/connect/edge/printers",
    title: "Printers",
    scope: "edge:shop:print",
    as: "either",
  },
  {
    id: "print",
    method: "POST",
    path: (f) =>
      `/connect/edge/print?${new URLSearchParams({ title: "Example app", ...(f.printer ? { printer: f.printer } : {}) })}`,
    title: "Print a line of text",
    scope: "edge:shop:print",
    as: "either",
    fields: [
      { name: "printer", label: "Printer (empty: the default)", value: "" },
      { name: "text", label: "Text", value: "Printed by the example app." },
    ],
    text: (f) => `${f.text}\n`,
  },
  {
    id: "lookup",
    method: "POST",
    path: () => "/connect/edge/lookup",
    title: "Look up a part",
    scope: "edge:orders:lookup",
    as: "either",
    fields: [{ name: "url", label: "Part's page", value: "https://www.andymark.com/" }],
    json: (f) => ({ url: f.url }),
  },
  {
    id: "own-boxes",
    method: "GET",
    path: () => "/connect/edge/boxes",
    title: "The app's services and the team's boxes",
    note: "As you, only an admin can.",
    scope: "edge:boxes",
    as: "either",
  },
  {
    id: "own-choose",
    method: "PUT",
    path: () => "/connect/edge/boxes/hello",
    title: "Choose the boxes that run Hello",
    note: "Box ids from the call above. Empty: Hello runs on no box. As you, only an admin can.",
    scope: "edge:boxes",
    as: "either",
    fields: [
      { name: "boxIds", label: "Box ids, comma-separated", value: "" },
      { name: "greeting", label: "Greeting on those boxes (empty: Hello)", value: "" },
    ],
    json: (f) => {
      const boxIds = f.boxIds
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const options = f.greeting ? { greeting: f.greeting } : {};
      return { boxIds, options: Object.fromEntries(boxIds.map((id) => [id, options])) };
    },
  },
  {
    id: "own-hello",
    method: "GET",
    path: (f) => `/connect/edge/own/hello/hello?${new URLSearchParams({ name: f.name ?? "" })}`,
    title: "Say hello to the service",
    note: "Reaches Hello on its box (the first connected one, when several run it).",
    scope: "edge:own",
    as: "either",
    fields: [{ name: "name", label: "Your name", value: "Ada" }],
  },
  {
    id: "own-report",
    method: "POST",
    path: () => "/connect/edge/own/hello/report",
    title: "Ask the service to report",
    note: "The service calls out to this app; the home page lists what it sent.",
    scope: "edge:own",
    as: "either",
  },
];

/** The API's address for a path: ID's, beside the issuer. */
const idApi = (path) => `${ISSUER.replace(/\/oidc$/, "")}${path}`;

/** Runs an endpoint; answers what was sent and what came back, or why it couldn't run. */
async function runEndpoint(endpoint, fields, as, session) {
  const url = idApi(endpoint.path(fields));
  const headers = {};
  let body;
  if (endpoint.as === "client") {
    if (!CLIENT_ID || !CLIENT_SECRET) return { error: "Paste the client ID and secret first." };
    if (endpoint.needsSession && !session?.refreshToken) return { error: "Sign in first." };
    headers.Authorization = basic();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(endpoint.form(fields, session)).toString();
  } else {
    const useApp = endpoint.as === "app" || (endpoint.as === "either" && as === "app");
    const token = useApp ? appTokenNow : session?.accessToken;
    if (!token) {
      return { error: useApp ? "Run “App token” first." : "Sign in first (or choose the app)." };
    }
    headers.Authorization = `Bearer ${token}`;
    if (endpoint.json) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(endpoint.json(fields, session));
    } else if (endpoint.text) {
      headers["Content-Type"] = "text/plain";
      body = endpoint.text(fields);
    }
  }
  const started = Date.now();
  const res = await call(url, { method: endpoint.method, headers, body });
  const ms = Date.now() - started;
  // Keep what the token endpoint gave, for the calls after.
  if (res.status === 200 && endpoint.id === "app-token") appTokenNow = res.json.access_token;
  if (res.status === 200 && endpoint.id === "refresh") {
    session.accessToken = res.json.access_token;
    session.refreshToken = res.json.refresh_token;
    sessions.save();
  }
  return {
    url,
    method: endpoint.method,
    body,
    status: res.status,
    ms,
    answer: res.json ?? res.text,
  };
}

const pretty = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

/** What a run sent and got, shown under its endpoint. */
function resultHtml(out) {
  if (out.error) return `<p class="bad">${html(out.error)}</p>`;
  const answer = pretty(out.answer);
  return `<div class="status"><span class="badge ${out.status < 300 ? "good" : "fail"}">${out.status}</span>
<code>${html(out.method)} ${html(out.url)}</code> <span class="muted">${out.ms} ms</span></div>${
    out.body
      ? `<details><summary class="muted">Sent</summary><pre>${html(prettyBody(out.body))}</pre></details>`
      : ""
  }<div class="answer"><span class="muted">Answer</span> <button type="button" class="small copy">Copy</button></div><pre>${html(answer)}</pre>`;
}

/** Which part of the page an endpoint goes in. */
const groupOf = (e) =>
  e.path({}).startsWith("/oidc")
    ? "Sign-in (OpenID Connect)"
    : /^\/connect\/edge\/(own|boxes)/.test(e.path({}))
      ? "This app's box service"
      : e.path({}).startsWith("/connect/edge")
        ? "Built-in box services"
        : "Platform API";

/** The page's script: runs an endpoint in place, filters by the search box. */
const API_SCRIPT = `
const search = document.getElementById("search");
function filter() {
  const words = search.value.toLowerCase().split(/[\\s/]+/).filter(Boolean);
  const forms = [...document.querySelectorAll("form.endpoint")];
  let shown = 0;
  for (const form of forms) {
    const text = form.dataset.search;
    form.hidden = !words.every((w) => text.includes(w));
    if (!form.hidden) shown++;
  }
  document.getElementById("count").textContent = words.length
    ? shown + " of " + forms.length + " endpoints"
    : "";
  for (const group of document.querySelectorAll("section.group")) {
    group.hidden = !group.querySelector("form.endpoint:not([hidden])");
  }
  document.getElementById("none").hidden = !!document.querySelector("form.endpoint:not([hidden])");
}
search.addEventListener("input", filter);
document.addEventListener("keydown", (event) => {
  if (event.key === "/" && document.activeElement?.tagName !== "INPUT") {
    event.preventDefault();
    search.focus();
  }
  if (event.key === "Escape" && document.activeElement === search) {
    search.value = "";
    filter();
  }
});
for (const form of document.querySelectorAll("form.endpoint")) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const out = form.querySelector(".out");
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    out.hidden = false;
    out.innerHTML = '<p class="muted">Running…</p>';
    try {
      const res = await fetch("api/run", { method: "POST", body: new URLSearchParams(new FormData(form)) });
      out.innerHTML = (await res.json()).html;
    } catch (err) {
      out.innerHTML = '<p class="bad">The example app didn’t answer.</p>';
    }
    button.disabled = false;
  });
}
document.addEventListener("click", async (event) => {
  const copy = event.target.closest?.("button.copy");
  if (copy) {
    await navigator.clipboard.writeText(copy.parentElement.nextElementSibling.textContent);
    copy.textContent = "Copied";
    setTimeout(() => (copy.textContent = "Copy"), 1200);
  }
  const clear = event.target.closest?.("button.clear");
  if (clear) {
    const out = clear.closest("form").querySelector(".out");
    out.hidden = true;
    out.innerHTML = "";
  }
});
filter();
`;

/** POST /api/run: runs one endpoint for the page's script, answering the result's HTML. */
async function apiRun(req, res) {
  const session = sessions.get(cookies(req).testapp_session);
  let text = "";
  for await (const chunk of req) text += chunk;
  const form = Object.fromEntries(new URLSearchParams(text));
  const endpoint = ENDPOINTS.find((e) => e.id === form.endpoint);
  const out = endpoint
    ? await runEndpoint(endpoint, form, form.as, session)
    : { error: "No such endpoint." };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ html: resultHtml(out) }));
}

async function apiPage(req, res) {
  const session = sessions.get(cookies(req).testapp_session);
  // Without the script, a form posts here and its result shows under it.
  let ran = "";
  let sent = {};
  let result = "";
  if (req.method === "POST") {
    let text = "";
    for await (const chunk of req) text += chunk;
    const form = Object.fromEntries(new URLSearchParams(text));
    const endpoint = ENDPOINTS.find((e) => e.id === form.endpoint);
    if (endpoint) {
      ran = endpoint.id;
      sent = form;
      result = resultHtml(await runEndpoint(endpoint, form, form.as, session));
    }
  }
  const who = session
    ? `Signed in as ${html(session.claims.name ?? session.claims.sub)}, with ${html(session.scope ?? "")}.`
    : "Not signed in: calls as a member need you to sign in.";
  let body = `<p><a href="/">← Back</a></p><h1>API</h1>
<p class="muted">${who} ${appTokenNow ? "Have an app token." : "No app token yet."}</p>
<p><a class="button secondary" href="/login?scope=${encodeURIComponent(
    "openid profile email members:read chat:dm chat:post edge:shop:print edge:orders:lookup edge:own edge:boxes",
  )}">Sign in asking for every scope</a> <span class="muted">(you get only those the admin gave the app)</span></p>
<div class="searchbar"><input id="search" type="search" placeholder="Search endpoints by name, path or scope (press /)" autocomplete="off"><p id="count"></p></div>
<p id="none" class="muted" hidden>No endpoint matches.</p>`;
  const groups = [...new Set(ENDPOINTS.map(groupOf))];
  for (const group of groups) {
    body += `<section class="group"><h2>${html(group)}</h2>`;
    for (const e of ENDPOINTS.filter((x) => groupOf(x) === group)) body += endpointForm(e);
    body += "</section>";
  }
  body += `<script>${API_SCRIPT}</script>`;
  page(res, "API", body, 200, {}, await barFor(session));

  function endpointForm(e) {
    let out = "";
    const value = (f) => (ran === e.id && sent[f.name] !== undefined ? sent[f.name] : f.value);
    const choose =
      e.as === "either"
        ? `<select name="as"><option value="member"${
            ran === e.id && sent.as === "app" ? "" : " selected"
          }>as you</option><option value="app"${
            ran === e.id && sent.as === "app" ? " selected" : ""
          }>as the app</option></select>`
        : `<span class="muted">${e.as === "member" ? "as you" : "with the client secret"}</span>`;
    const path = e.path({}).split("?")[0];
    // What the search box matches: its name, method, path and scope (not its note: common words
    // there would match nearly everything).
    const search = [e.title, e.method, path, path.replaceAll("/", " "), e.scope ?? ""]
      .join(" ")
      .toLowerCase();
    out += `<form method="post" action="api#${e.id}" class="endpoint" id="${e.id}" data-search="${html(search)}">
<input type="hidden" name="endpoint" value="${e.id}">
<div class="head"><span class="method ${e.method.toLowerCase()}">${e.method}</span> <code>${html(path)}</code> <strong>${html(e.title)}</strong>${
      e.scope ? ` <span class="scope">${html(e.scope)}</span>` : ""
    }</div>
${e.note ? `<div class="muted">${html(e.note)}</div>` : ""}
${(e.fields ?? [])
  .map((f) => `<label>${html(f.label)}<input name="${f.name}" value="${html(value(f))}"></label>`)
  .join("")}
<div>${choose} <button type="submit">Run</button> <button type="button" class="small secondary clear">Clear</button></div>
<div class="out"${ran === e.id ? "" : " hidden"}>${ran === e.id ? result : ""}</div>
</form>`;
    return out;
  }
}

// ---- The app's box service (services/hello.mjs) ----

const BUNDLE_FILE = new URL("./services/hello.mjs", import.meta.url);

/**
 * The bundle as it is on disk, and its entry in services.json. Its version carries the file's
 * hash, so an edit to hello.mjs reaches the boxes running it the next time Gearbox reads the list.
 */
function helloService() {
  const bytes = readFileSync(BUNDLE_FILE);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const version = `1.0.0+${sha256.slice(0, 8)}`;
  return {
    bytes,
    entry: {
      name: "hello",
      label: "Hello",
      summary: "Says hello from the box, and reports back to the app.",
      version,
      bundle: `/bundles/hello-${version}.js`,
      sha256,
      size: bytes.length,
      api: 1,
      boxes: "many",
      needs: [],
      permissions: [],
      options: [
        { key: "greeting", label: "Greeting", env: "EDGE_HELLO_GREETING", default: "Hello" },
      ],
    },
  };
}

/** Whether a request carries this app's gateway secret (compared in constant time). */
function hasGatewaySecret(req) {
  const given = Buffer.from(String(req.headers["x-gearbox-gateway"] ?? ""));
  const secret = Buffer.from(GATEWAY_SECRET);
  return secret.length > 0 && given.length === secret.length && timingSafeEqual(given, secret);
}

/**
 * Whether a call out came from a box, through Gearbox's edge service. The gateway also sends the
 * secret with every request a browser makes to the app's address, so the secret alone isn't
 * enough: Edge adds X-Gearbox-Box, which the gateway removes from anything a browser sends.
 */
const fromBox = (req) => hasGatewaySecret(req) && Boolean(req.headers["x-gearbox-box"]);

/** The last calls out the service made, newest first, for the home page. */
const callsOut = [];

const json = (res, status, value) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
};

/** GET /.well-known/gearbox/services.json: Gearbox's edge service reads it, with the secret. */
function serviceList(req, res) {
  if (!hasGatewaySecret(req)) return json(res, 403, { error: "Only Gearbox reads this." });
  json(res, 200, { services: [helloService().entry] });
}

/** GET /bundles/hello-<version>.js: a box downloads it through Gearbox, which checks its hash. */
function bundle(req, res, url) {
  if (!hasGatewaySecret(req)) return json(res, 403, { error: "Only Gearbox downloads this." });
  const { bytes, entry } = helloService();
  if (url.pathname !== entry.bundle) return json(res, 404, { error: "No such version." });
  res.writeHead(200, { "Content-Type": "text/javascript", "Content-Length": bytes.length });
  res.end(bytes);
}

/** POST /gearbox/edge/hello/<path>: a call out from the service, on a team's box. */
async function callOut(req, res, url) {
  if (!fromBox(req)) return json(res, 403, { error: "Only Gearbox's edge service calls this." });
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 64 * 1024) return json(res, 413, { error: "Too big." });
  }
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  const at = new Date().toISOString();
  callsOut.unshift({
    at,
    path: url.pathname.slice("/gearbox/edge/hello".length) || "/",
    team: req.headers["x-gearbox-team"],
    box: req.headers["x-gearbox-box"],
    body,
  });
  callsOut.length = Math.min(callsOut.length, 10);
  json(res, 200, { ok: true, heard: at });
}

/** The box service part of the home page. */
function serviceSection() {
  const { entry } = helloService();
  return `<h2>Box service</h2>
<p class="muted">The app's service for the team's edge boxes, <code>services/hello.mjs</code>. Admins choose its boxes on the team's Boxes page (or on the API page, with <code>edge:boxes</code>).</p>
${rows([
  ["Service", html(`external:<web address>:${entry.name}`)],
  ["Version", html(entry.version)],
  [
    "Bundle",
    `${html(entry.bundle)} <span class="muted">(${entry.size} bytes, SHA-256 ${html(entry.sha256.slice(0, 12))}…)</span>`,
  ],
  [
    "Gearbox read the list",
    GATEWAY_SECRET
      ? "when it needs it (at most every 5 minutes)"
      : no("GATEWAY_SECRET isn't set: Gearbox can't read it"),
  ],
])}
<h3>Calls out from boxes</h3>${
    callsOut.length
      ? `<pre>${html(JSON.stringify(callsOut, null, 2))}</pre>`
      : '<p class="muted">None yet. The service calls out when it starts, and when you run “Ask the service to report” on the API page.</p>'
  }`;
}

/** A form body as its fields, a JSON body formatted; anything else as it is. */
function prettyBody(body) {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    if (body.includes("=") && !body.includes("\n")) {
      return JSON.stringify(Object.fromEntries(new URLSearchParams(body)), null, 2);
    }
    return body;
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://app");
  console.log(`${req.method} ${url.pathname} (via ${req.headers["x-forwarded-host"] ?? "direct"})`);
  try {
    if (url.pathname === "/") return await home(req, res);
    if (url.pathname === "/login") return await login(req, res, url);
    if (url.pathname === "/callback") return await callback(req, res, url);
    if (url.pathname === "/userinfo") return await userinfo(req, res);
    if (url.pathname === "/logout") return logout(req, res);
    if (url.pathname === "/setup" && req.method === "POST") return await setupForm(req, res);
    if (url.pathname === "/api/run" && req.method === "POST") return await apiRun(req, res);
    if (url.pathname === "/api") return await apiPage(req, res);
    // Gearbox's edge service, never a browser (the gateway keeps /.well-known/gearbox/ to itself).
    if (url.pathname === "/.well-known/gearbox/services.json") return serviceList(req, res);
    if (url.pathname.startsWith("/bundles/")) return bundle(req, res, url);
    if (url.pathname.startsWith("/gearbox/edge/hello/") && req.method === "POST") {
      return await callOut(req, res, url);
    }
    page(res, "Not found", '<h1>Not found</h1><a href="/">Home</a>', 404);
  } catch (err) {
    console.error(err);
    page(res, "Error", `<h1>Something went wrong</h1><pre>${html(err.stack ?? err)}</pre>`, 500);
  }
}).listen(PORT, () => {
  console.log(`Test external app on http://localhost:${PORT}`);
  console.log(`Issuer: ${ISSUER}`);
  if (!CLIENT_ID || !CLIENT_SECRET) {
    console.log("No CLIENT_ID or CLIENT_SECRET yet: paste them into the app's page.");
  }
});
