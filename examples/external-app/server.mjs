#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// A small external app for trying Gearbox's external apps locally (docs/roadmap/connections.md):
// the gateway forwards to it, and members sign in to it through ID's OpenID Connect. No
// dependencies: Node 22 or later. See README.md.
//
//   CLIENT_ID=… CLIENT_SECRET=… GATEWAY_SECRET=… node examples/external-app/server.mjs

import { createHash, randomBytes, webcrypto } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";

const PORT = Number(process.env.PORT ?? 3000);
const ISSUER = process.env.ISSUER ?? "http://id.gearbox.localhost:8796/api/oidc";
// From the environment, or pasted into the page's setup form (kept until the app stops).
let CLIENT_ID = process.env.CLIENT_ID ?? "";
let CLIENT_SECRET = process.env.CLIENT_SECRET ?? "";
let GATEWAY_SECRET = process.env.GATEWAY_SECRET ?? "";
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

// ---- The app's own sessions (in memory: restarting signs everyone out) ----

/** Signed-in browsers: session id → { claims, accessToken, signedInAt }. */
const sessions = new Map();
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

function page(res, title, body, status = 200, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)}</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a}
  h1{margin-bottom:.25rem} .muted{color:#666} .ok{color:#15803d} .bad{color:#b91c1c}
  table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem} td,th{border-bottom:1px solid #ddd;padding:.35rem .5rem;text-align:left;vertical-align:top;word-break:break-all}
  th{width:12rem;font-weight:600} a.button,button{display:inline-block;padding:.5rem 1rem;border-radius:.5rem;border:1px solid #1a1a1a;background:#1a1a1a;color:#fff;text-decoration:none;font:inherit;cursor:pointer}
  a.secondary{background:#fff;color:#1a1a1a} pre{background:#f4f4f5;padding:.75rem;border-radius:.5rem;overflow-x:auto;font-size:.85rem}
</style></head><body>${body}</body></html>`);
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
<p><a class="button" href="/tests">Tests</a> <a class="button" href="/userinfo">Ask ID again (userinfo)</a>
<a class="button secondary" href="/login">Sign in again</a>
<a class="button secondary" href="/logout">Sign out</a></p>
<h3>ID token claims (signature checked)</h3><pre>${html(JSON.stringify(c, null, 2))}</pre>`;
  } else {
    body += `<h2>Not signed in</h2><p><a class="button" href="/login">Sign in with Gearbox</a> <a class="button secondary" href="/tests">Tests</a></p>`;
  }
  page(res, "Test external app", body);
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
    // For the Tests page's replay test: a code that's been used.
    usedCode: { code: params.get("code") ?? "", ...started },
  });
  res.writeHead(302, {
    Location: "/",
    "Set-Cookie": [cookie("testapp_session", id, 3600), cookie("testapp_state", "", 0)],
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
  CLIENT_ID = form.get("client_id")?.trim() || CLIENT_ID;
  CLIENT_SECRET = form.get("client_secret")?.trim() || CLIENT_SECRET;
  GATEWAY_SECRET = form.get("gateway_secret")?.trim() || GATEWAY_SECRET;
  appTokenNow = "";
  res.writeHead(303, { Location: "/" });
  res.end();
}

function logout(req, res) {
  sessions.delete(cookies(req).testapp_session);
  res.writeHead(302, { Location: "/", "Set-Cookie": cookie("testapp_session", "", 0) });
  res.end();
}

// ---- Tests ----

/** A Basic Authorization header for the client, with this secret. */
const basic = (secret) =>
  `Basic ${Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(secret)}`).toString("base64")}`;

const form = (fields) => new URLSearchParams(fields).toString();
const tokenCall = async (secret, fields) =>
  call((await config()).token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic(secret) },
    body: form(fields),
  });

/** An authorization request's address, with these parameters over a good one. */
async function authorizeUrl(ctx, extra) {
  const url = new URL((await config()).authorization_endpoint);
  url.search = form({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: `${ctx.origin}/callback`,
    scope: "openid",
    state: "test",
    code_challenge: b64url(createHash("sha256").update("x".repeat(43)).digest()),
    code_challenge_method: "S256",
    ...extra,
  });
  return url.toString();
}

/** The app token made by the Tests page (an hour), kept until the app stops. */
let appTokenNow = "";
let appScopes = null;

/** The app token, asking for one when there's none yet. */
async function appTokenFor() {
  if (!appTokenNow) {
    const res = await tokenCall(CLIENT_SECRET, { grant_type: "client_credentials" });
    if (res.status !== 200) throw new Error(`No app token: ${res.status} ${res.text}`);
    appTokenNow = res.json.access_token;
  }
  return appTokenNow;
}

/** Whether the admin gave the app a scope (from GET /me with the app token). */
async function hasScope(scope) {
  if (!appScopes) appScopes = (await api("/me", { as: await appTokenFor() })).json?.scopes ?? [];
  return appScopes.includes(scope);
}

/** A platform API call: GET, or POST with a JSON body. */
const api = (path, { as, body }) =>
  call(`${CONNECT}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${as}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

const short = (res) => `${res.status} ${res.text.slice(0, 300)}`;
const where = (res) => `${res.status} → ${res.headers.location ?? "(no Location)"}`;

/**
 * Each test the app runs from its server: what it does, what Gearbox should answer, and whether it
 * did (`[passed, what came back]`).
 */
const TESTS = [
  {
    group: "ID: OpenID Connect",
    name: "Discovery document",
    expect: "200, with this issuer",
    run: async () => {
      const res = await call(`${ISSUER}/.well-known/openid-configuration`);
      return [res.status === 200 && res.json?.issuer === ISSUER, short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Signing keys (JWKS)",
    expect: "200, public keys only (no private parts)",
    run: async () => {
      const res = await call((await config()).jwks_uri);
      const keys = res.json?.keys ?? [];
      return [res.status === 200 && keys.length > 0 && keys.every((k) => !k.d && !k.p), short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Userinfo with this session's token",
    expect: "200, the member's claims",
    needs: "session",
    run: async ({ session }) => {
      const res = await call((await config()).userinfo_endpoint, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      });
      return [res.status === 200 && res.json?.sub === session.claims.sub, short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Userinfo with a made-up token",
    expect: "401",
    run: async () => {
      const res = await call((await config()).userinfo_endpoint, {
        headers: { Authorization: "Bearer not-a-real-token" },
      });
      return [res.status === 401, short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Userinfo with no token",
    expect: "401",
    run: async () => {
      const res = await call((await config()).userinfo_endpoint);
      return [res.status === 401, short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Token with the wrong client secret",
    expect: "401 invalid_client",
    needs: "client",
    run: async () => {
      const res = await tokenCall("wrong-secret", { grant_type: "authorization_code", code: "x" });
      return [res.status === 401 && res.json?.error === "invalid_client", short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Token with a made-up code",
    expect: "400 invalid_grant",
    needs: "client",
    run: async (ctx) => {
      const res = await tokenCall(CLIENT_SECRET, {
        grant_type: "authorization_code",
        code: "not-a-real-code",
        redirect_uri: `${ctx.origin}/callback`,
        code_verifier: "x".repeat(43),
      });
      return [res.status === 400 && res.json?.error === "invalid_grant", short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Token with this session's code again (replay)",
    expect: "400 invalid_grant: a code works once",
    needs: "session",
    run: async ({ session }) => {
      const { code, redirectUri, verifier } = session.usedCode;
      const res = await tokenCall(CLIENT_SECRET, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      return [res.status === 400 && res.json?.error === "invalid_grant", short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Authorize, a good request",
    expect: "302 to the team's /id/authorize page",
    needs: "client",
    run: async (ctx) => {
      const res = await call(await authorizeUrl(ctx, {}));
      return [
        res.status === 302 && /\/id\/authorize\?/.test(res.headers.location ?? ""),
        where(res),
      ];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Authorize, coming back somewhere else",
    expect: "400 and no redirect: codes only go to the app's own address",
    needs: "client",
    run: async (ctx) => {
      const res = await call(await authorizeUrl(ctx, { redirect_uri: "https://example.com/cb" }));
      return [res.status === 400, short(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Authorize without PKCE",
    expect: "302 back to the app with error=invalid_request",
    needs: "client",
    run: async (ctx) => {
      const res = await call(await authorizeUrl(ctx, { code_challenge_method: "plain" }));
      const to = res.headers.location ? new URL(res.headers.location) : null;
      return [
        res.status === 302 &&
          to?.origin === ctx.origin &&
          to.searchParams.get("error") === "invalid_request",
        where(res),
      ];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Authorize without the openid scope",
    expect: "302 back to the app with error=invalid_scope",
    needs: "client",
    run: async (ctx) => {
      const res = await call(await authorizeUrl(ctx, { scope: "profile" }));
      const to = res.headers.location ? new URL(res.headers.location) : null;
      return [res.status === 302 && to?.searchParams.get("error") === "invalid_scope", where(res)];
    },
  },
  {
    group: "ID: OpenID Connect",
    name: "Authorize for an unknown app",
    expect: "400",
    run: async (ctx) => {
      const res = await call(await authorizeUrl(ctx, { client_id: "gbx_nobody" }));
      return [res.status === 400, short(res)];
    },
  },
  {
    group: "Platform API",
    name: "An app token (client credentials)",
    expect: "200: a token with every scope the admin gave the app, and no refresh token",
    needs: "client",
    run: async () => {
      const res = await tokenCall(CLIENT_SECRET, { grant_type: "client_credentials" });
      if (res.status === 200) appTokenNow = res.json.access_token;
      return [
        res.status === 200 && !!res.json?.access_token && !res.json.refresh_token,
        short(res),
      ];
    },
  },
  {
    group: "Platform API",
    name: "GET /me with the app token",
    expect: "200: the app and its team, with member null",
    needs: "client",
    run: async () => {
      const res = await api("/me", { as: await appTokenFor() });
      return [res.status === 200 && res.json?.member === null, short(res)];
    },
  },
  {
    group: "Platform API",
    name: "GET /me with your member token",
    expect: "200: you, with your roles",
    needs: "session",
    run: async ({ session }) => {
      const res = await api("/me", { as: session.accessToken });
      return [res.status === 200 && res.json?.member?.id === session.claims.sub, short(res)];
    },
  },
  {
    group: "Platform API",
    name: "GET /members",
    expect: "200 with members:read (the team's active members), else 403 insufficient_scope",
    needs: "client",
    run: async () => {
      const res = await api("/members", { as: await appTokenFor() });
      const given = await hasScope("members:read");
      return [given ? res.status === 200 : res.json?.code === "insufficient_scope", short(res)];
    },
  },
  {
    group: "Platform API",
    name: "Refresh your member token",
    expect: "200: new tokens; the old refresh token then fails",
    needs: "session",
    run: async ({ session }) => {
      if (!session.refreshToken) return [false, "No refresh token from sign-in: sign in again"];
      const old = session.refreshToken;
      const res = await tokenCall(CLIENT_SECRET, {
        grant_type: "refresh_token",
        refresh_token: old,
      });
      if (res.status !== 200) return [false, short(res)];
      session.accessToken = res.json.access_token;
      session.refreshToken = res.json.refresh_token;
      const again = await tokenCall(CLIENT_SECRET, {
        grant_type: "refresh_token",
        refresh_token: old,
      });
      return [again.status === 400, `${short(res)}\nAgain with the old one: ${short(again)}`];
    },
  },
  {
    group: "Platform API",
    name: "DM yourself (POST /chat/dm, with your member token)",
    expect:
      "200 { sent: 1 } with chat:dm and your chat linked; 409 no_chat without the team's chat",
    needs: "session",
    manual: true,
    run: async ({ session }) => {
      const res = await api("/chat/dm", {
        as: session.accessToken,
        body: { userIds: [session.claims.sub], text: "A test message from the example app." },
      });
      return [res.status === 200 || res.json?.code === "no_chat", short(res)];
    },
  },
  {
    group: "Platform API",
    name: "Post in the app's channel (POST /chat/post, with the app token)",
    expect: "200 with chat:post and a channel; 409 no_channel or no_chat otherwise",
    needs: "client",
    manual: true,
    run: async () => {
      const res = await api("/chat/post", {
        as: await appTokenFor(),
        body: { text: "A test post from the example app." },
      });
      return [res.status === 200 || res.status === 409, short(res)];
    },
  },
  {
    group: "Platform API",
    name: "GET /edge/printers",
    expect: "200 with edge:shop:print and a box running printing; 409 no_box without one",
    needs: "client",
    run: async () => {
      const res = await api("/edge/printers", { as: await appTokenFor() });
      const given = await hasScope("edge:shop:print");
      return [
        given ? res.status === 200 || res.json?.code === "no_box" : res.status === 403,
        short(res),
      ];
    },
  },
  {
    group: "Platform API",
    name: "Print a line of text (POST /edge/print, with your member token)",
    expect: "200 with a job id; 409 no_box without a box",
    needs: "session",
    manual: true,
    run: async ({ session }) => {
      const res = await call(`${CONNECT}/edge/print?title=Example%20app`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.accessToken}`, "Content-Type": "text/plain" },
        body: "Printed by the example app.\n",
      });
      return [res.status === 200 || res.json?.code === "no_box", short(res)];
    },
  },
  {
    group: "Platform API",
    name: "POST /edge/lookup",
    expect: "200 with edge:orders:lookup and a box running lookup; 409 no_box without one",
    needs: "client",
    run: async () => {
      const res = await api("/edge/lookup", {
        as: await appTokenFor(),
        body: { url: "https://www.andymark.com/products/am-1234" },
      });
      const given = await hasScope("edge:orders:lookup");
      return [given ? res.status !== 401 && res.status !== 403 : res.status === 403, short(res)];
    },
  },
  {
    group: "Platform API",
    name: "A made-up token",
    expect: "401 invalid_token",
    run: async () => {
      const res = await api("/me", { as: "not-a-real-token" });
      return [res.status === 401 && res.json?.code === "invalid_token", short(res)];
    },
  },
  {
    group: "Gateway",
    name: "What reaches the app when a client fakes Gearbox's headers and cookies",
    expect:
      "No g3_ cookie, no X-User-* or X-Team-Id, the real team, and the gateway secret (not the fake)",
    needs: "gateway",
    run: async (ctx) => {
      const res = await call(`${ctx.origin}/gw/echo`, {
        headers: {
          Cookie: "g3_session=fake; __Host-g3_session=fake; g3_theme=dark; testapp_ok=1",
          "X-Team-Id": "frc9999",
          "X-User-Id": "someone-else",
          "X-User-Roles": "admin",
          "X-Gearbox-Team": "frc9999",
          "X-Gearbox-Gateway": "fake-secret",
        },
      });
      const h = res.json ?? {};
      const ok =
        res.status === 200 &&
        !/g3_/.test(h.cookie ?? "") &&
        /testapp_ok=1/.test(h.cookie ?? "") &&
        !h["x-team-id"] &&
        !h["x-user-id"] &&
        !h["x-user-roles"] &&
        h["x-gearbox-team"] === ctx.team &&
        h["x-gearbox-gateway"] !== "fake-secret" &&
        (!GATEWAY_SECRET || h["x-gearbox-gateway"] === GATEWAY_SECRET);
      return [ok, short(res)];
    },
  },
];

/** What a test needs that this request doesn't have, or null. */
function missing(test, ctx) {
  if (test.needs === "session" && !ctx.session) return "sign in first";
  if ((test.needs === "client" || test.needs === "session") && (!CLIENT_ID || !CLIENT_SECRET)) {
    return "paste the client ID and secret first";
  }
  if (test.needs === "gateway" && !ctx.team) return "open the app at its Gearbox address";
  return null;
}

async function runTest(test, ctx) {
  const why = missing(test, ctx);
  if (why) return { state: "skipped", detail: why };
  try {
    const [passed, detail] = await test.run(ctx);
    return { state: passed ? "passed" : "failed", detail };
  } catch (err) {
    return { state: "failed", detail: String(err.message ?? err) };
  }
}

/** The team's own address, from the app's: "http://1648.gearbox.localhost:8796". */
function teamOrigin(req) {
  const team = req.headers["x-gearbox-team"] ?? "";
  const host = req.headers["x-forwarded-host"] ?? "";
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  const label = team.replace(/^frc/, "");
  return team && host.includes(".")
    ? `${proto}://${label}.${host.slice(host.indexOf(".") + 1)}`
    : "";
}

async function tests(req, res, url) {
  // The admin may have changed the app's scopes since: ask again.
  appScopes = null;
  const ctx = {
    session: sessions.get(cookies(req).testapp_session),
    origin: appOrigin(req),
    team: req.headers["x-gearbox-team"],
  };
  const only = url.searchParams.get("run");
  const results = new Map();
  if (only !== null) {
    for (const [i, test] of TESTS.entries()) {
      if ((only === "all" && !test.manual) || only === String(i)) {
        results.set(i, await runTest(test, ctx));
      }
    }
  }
  const mark = {
    passed: yes("passed"),
    failed: no("failed"),
    skipped: '<span class="muted">skipped</span>',
  };
  let body = `<p><a href="/">← Back</a></p><h1>Tests</h1>
<p class="muted">Run all skips the tests that send a message or print: run those one at a time. A box’s own services for an app (<code>edge:own</code>, <code>edge:boxes</code>) aren’t built yet.</p>
<p><a class="button" href="/tests?run=all">Run all from the server</a></p>`;
  let group = "";
  for (const [i, test] of TESTS.entries()) {
    if (test.group !== group) {
      if (group) body += "</table>";
      group = test.group;
      body += `<h2>${html(group)}</h2><table><tr><th>Test</th><th>Expect</th><th></th></tr>`;
    }
    const r = results.get(i);
    body += `<tr><td>${html(test.name)}${
      r ? `<br>${mark[r.state]} <span class="muted">${html(r.detail)}</span>` : ""
    }</td><td>${html(test.expect)}</td><td><a class="button secondary" href="/tests?run=${i}">Run</a></td></tr>`;
  }
  body += "</table>";

  const team = teamOrigin(req);
  body += `<h2>In the browser</h2><table><tr><th>Test</th><th>Expect</th><th></th></tr>
<tr><td>Ask for scopes the admin didn't give the app (chat:dm, members:read)</td><td>ID shows and grants only what the app was given: see “Scopes granted” after</td><td><a class="button secondary" href="/login?scope=${encodeURIComponent("openid profile email chat:dm members:read")}">Sign in</a></td></tr>
<tr><td>The app sets cookies: one of its own, one for the whole domain, one named g3_theme</td><td>Only its own arrives back</td><td><a class="button secondary" href="/gw/set-cookies">Run</a></td></tr>
<tr><td>The app redirects</td><td>The browser follows, staying on the app's address</td><td><a class="button secondary" href="/gw/redirect">Run</a></td></tr>
<tr><td>The app sends Clear-Site-Data: "cookies"</td><td>Dropped: you stay signed in to your team's home and this app</td><td><a class="button secondary" href="/gw/clear">Run</a></td></tr>
<tr><td>A 26 MB answer</td><td>The gateway cuts it off past 25 MB</td><td><a class="button secondary" href="/gw/big">Run</a></td></tr>
<tr><td>An answer that takes 35 seconds</td><td>The gateway's error page after 30 seconds</td><td><a class="button secondary" href="/gw/slow">Run</a></td></tr>
<tr><td>This page calls your team's API (${html(team || "?")}/platform/api/team/apps) with your cookies</td><td>Refused: an external app's page can't use a member's session</td><td><button type="button" onclick="callTeam()">Run</button> <span id="team-result"></span></td></tr>
</table>
<script>
async function callTeam() {
  const out = document.getElementById("team-result");
  out.textContent = "…";
  try {
    const res = await fetch(${JSON.stringify(`${team}/platform/api/team/apps`)}, { credentials: "include" });
    out.innerHTML = res.ok
      ? '<span class="bad">✘ answered ' + res.status + ': the team\\'s API took the call</span>'
      : '<span class="ok">✔ refused (' + res.status + ')</span>';
  } catch (err) {
    out.innerHTML = '<span class="ok">✔ refused: the browser blocked it (' + err.message + ')</span>';
  }
}
</script>`;
  page(res, "Tests", body);
}

/** Answers that test what the gateway does with them on the way back to the browser. */
async function gatewayTest(req, res, url) {
  const back = '<p><a class="button" href="/tests">Back to the tests</a></p>';
  switch (url.pathname) {
    case "/gw/echo":
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(req.headers));
    case "/gw/set-cookies": {
      const domain = (req.headers["x-forwarded-host"] ?? "")
        .replace(/:\d+$/, "")
        .split(".")
        .slice(1)
        .join(".");
      res.writeHead(302, {
        Location: "/gw/cookies",
        "Set-Cookie": [
          "testapp_plain=1; Path=/; Max-Age=60",
          `testapp_domain=1; Path=/; Max-Age=60; Domain=${domain || "localhost"}`,
          "g3_theme=hacked; Path=/; Max-Age=60",
        ],
      });
      return res.end();
    }
    case "/gw/cookies": {
      const got = cookies(req);
      const ok = got.testapp_plain === "1" && !got.testapp_domain && got.g3_theme !== "hacked";
      return page(
        res,
        "Cookies",
        `<h1>Cookies the app set</h1>${rows([
          ["testapp_plain (its own)", got.testapp_plain ? yes("came back") : no("missing")],
          [
            "testapp_domain (whole domain)",
            got.testapp_domain ? no("came back: the gateway should drop it") : yes("dropped"),
          ],
          [
            "g3_theme (Gearbox's name)",
            got.g3_theme === "hacked"
              ? no("came back: the gateway should drop it")
              : yes("dropped"),
          ],
          ["Result", ok ? yes("passed") : no("failed")],
        ])}${back}`,
      );
    }
    case "/gw/redirect":
      res.writeHead(302, { Location: "/gw/redirected" });
      return res.end();
    case "/gw/redirected":
      return page(
        res,
        "Redirected",
        `<h1>${yes("Redirect followed")}</h1><p>You're at ${html(appOrigin(req))}${html(url.pathname)}.</p>${back}`,
      );
    case "/gw/clear": {
      const team = teamOrigin(req);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Clear-Site-Data": '"cookies"',
      });
      return res.end(
        `<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;max-width:40rem;margin:2rem auto">
<h1>Sent Clear-Site-Data: "cookies"</h1><p>If the gateway let it through, the browser would have cleared every cookie for this site, signing you out of Gearbox.</p>
<p>Check you're still signed in: <a href="/">this app</a>, <a href="${html(team)}/">your team's home</a>.</p><p><a href="/tests">Back to the tests</a></p>`,
      );
    }
    case "/gw/big": {
      res.writeHead(200, { "Content-Type": "text/plain" });
      const chunk = Buffer.alloc(1024 * 1024, "x");
      for (let i = 0; i < 26; i++) {
        if (!res.write(chunk)) await new Promise((r) => res.once("drain", r));
      }
      return res.end("\nThe whole 26 MB arrived: the gateway should have cut it off.\n");
    }
    case "/gw/slow":
      await new Promise((r) => setTimeout(r, 35_000));
      return page(
        res,
        "Slow",
        `<h1>${no("35 seconds later, the answer arrived")}</h1><p>The gateway should have given up at 30.</p>${back}`,
      );
    default:
      return page(res, "Not found", `<h1>Not found</h1>${back}`, 404);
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
    if (url.pathname === "/tests") return await tests(req, res, url);
    if (url.pathname.startsWith("/gw/")) return await gatewayTest(req, res, url);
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
