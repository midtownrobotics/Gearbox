// SPDX-License-Identifier: AGPL-3.0-only
// Hello World: the smallest external app for a Gearbox team.
//
// What it does:
//   1. Checks that every request came through Gearbox's gateway.
//   2. Signs members in by itself: a visitor without a session is sent to ID and comes straight
//      back, already signed in (ID only asks the first time, to allow the app).
//   3. Shows Gearbox's team bar at the top (pages.tsx), so it looks like the team's other apps.
//
// The full contract is apps/platform/docs/reference/external-apps.md.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as oidc from "openid-client";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HomePage, type Member, MessagePage, type Team } from "./pages.tsx";

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

// Addresses for an app added with the web address `hello-world`.
const TEAM_NUMBER = 1648; // your team's number
const GEARBOX = "gearbox.localhost:8796"; // local Gearbox (`pnpm dev`); on the real one, its domain
const APP_URL = `http://hello-world-external-${TEAM_NUMBER}.${GEARBOX}`; // this app
const CALLBACK_URL = `http://hello-world-external-${TEAM_NUMBER}.${GEARBOX}/callback`;
const ID_URL = `http://id.${GEARBOX}/api/oidc`; // ID, which signs members in
const TEAM_API_URL = `http://id.${GEARBOX}/api/connect/team`; // the team, for the bar
// (On the real Gearbox, every address here starts with https:// instead.)

// Where this server listens: the server address you gave Manage Apps.
const PORT = 3002;

// The secrets Manage Apps showed when you added the app, from .env (kept out of git).
const CLIENT_ID = process.env.CLIENT_ID ?? "";
const CLIENT_SECRET = process.env.CLIENT_SECRET ?? "";
const GATEWAY_SECRET = process.env.GATEWAY_SECRET ?? "";
if (!CLIENT_ID || !CLIENT_SECRET || !GATEWAY_SECRET)
  throw new Error("Fill in .env (see example.env).");

// ---------------------------------------------------------------------------------------------
// Signing in with ID (OpenID Connect)
// ---------------------------------------------------------------------------------------------

// Reads ID's settings (its addresses and keys) once, when the app starts.
const id = await oidc.discovery(new URL(ID_URL), CLIENT_ID, CLIENT_SECRET, undefined, {
  execute: [oidc.allowInsecureRequests], // local Gearbox is plain http: leave this out on https
});

/** A signed-in member and their tokens. */
type Session = Member & { accessToken: string; refreshToken?: string; expiresAt: number };
type Tokens = oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;
type Req = IncomingMessage;
type Res = ServerResponse;

// Signed-in members, by session id. In memory to keep the example short: restarting signs
// everyone in again (without them noticing). A real app keeps these in its database.
const sessions = new Map<string, Session>();

// Sign-ins on their way through ID, by their `state`.
const signIns = new Map<string, { verifier: string; nonce: string }>();

/** Sends the visitor to ID. They come back to /callback. */
async function startSignIn(res: Res) {
  const signIn = { verifier: oidc.randomPKCECodeVerifier(), nonce: oidc.randomNonce() };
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
async function finishSignIn(req: Req, res: Res, url: URL) {
  const state = readCookies(req).sign_in ?? "";
  const signIn = signIns.get(state);
  signIns.delete(state);

  // Stop here instead of sending them to ID again, or a refusal would go round in a loop.
  if (!signIn || url.searchParams.has("error")) {
    return render(res, <SignInAgain />, 400);
  }

  const tokens = await oidc.authorizationCodeGrant(
    id,
    url, // the address ID sent them back to, with its code
    {
      pkceCodeVerifier: signIn.verifier,
      expectedState: state,
      expectedNonce: signIn.nonce,
      idTokenExpected: true,
    },
  );

  const sessionId = randomBytes(32).toString("base64url");
  const session = { name: String(tokens.claims()?.name ?? "") } as Session;
  keepTokens(session, tokens);
  sessions.set(sessionId, session);
  redirect(res, "/", [setCookie("session", sessionId, 30 * 86_400), setCookie("sign_in", "", 0)]);
}

const SignInAgain = () => (
  <MessagePage>
    You aren't signed in. <a href="/">Try again</a>
  </MessagePage>
);

/** The member's access token, renewed when it runs out (it lasts an hour). */
async function accessTokenOf(session: Session) {
  if (Date.now() > session.expiresAt - 60_000 && session.refreshToken) {
    keepTokens(session, await oidc.refreshTokenGrant(id, session.refreshToken));
  }
  return session.accessToken;
}

function keepTokens(session: Session, tokens: Tokens) {
  session.accessToken = tokens.access_token;
  session.refreshToken = tokens.refresh_token ?? session.refreshToken;
  session.expiresAt = Date.now() + (tokens.expiresIn() ?? 3600) * 1000;
}

// ---------------------------------------------------------------------------------------------
// The team: its name, colors and the apps this member can open, for the team bar
// ---------------------------------------------------------------------------------------------

async function teamOf(session: Session): Promise<Team | null> {
  const res = await fetch(TEAM_API_URL, {
    headers: { Authorization: `Bearer ${await accessTokenOf(session)}` },
  });
  return res.ok ? await res.json() : null;
}

// ---------------------------------------------------------------------------------------------
// The home page
// ---------------------------------------------------------------------------------------------

async function home(req: Req, res: Res) {
  const session = sessions.get(readCookies(req).session ?? "");
  if (!session) return startSignIn(res); // not signed in yet: off to ID, and straight back

  let team: Team | null;
  try {
    team = await teamOf(session);
  } catch {
    // Their sign-in can't be renewed (they took back the app's access): sign them in again.
    sessions.delete(readCookies(req).session ?? "");
    return startSignIn(res);
  }
  render(res, <HomePage member={session} team={team} />);
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

/** Whether a request came through Gearbox's gateway: only it knows the gateway secret. */
function cameThroughGateway(req: Req) {
  const sent = Buffer.from(String(req.headers["x-gearbox-gateway"] ?? ""));
  const secret = Buffer.from(GATEWAY_SECRET);
  return sent.length === secret.length && timingSafeEqual(sent, secret);
}

function render(res: Res, page: ReactNode, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html>${renderToStaticMarkup(page)}`);
}

function redirect(res: Res, to: string, cookies: string | string[] = []) {
  res.writeHead(303, { Location: to, "Set-Cookie": cookies });
  res.end();
}

function readCookies(req: Req) {
  const cookies: Record<string, string | undefined> = {};
  for (const pair of (req.headers.cookie ?? "").split(";")) {
    const [name, ...value] = pair.trim().split("=");
    if (name) cookies[name] = decodeURIComponent(value.join("="));
  }
  return cookies;
}

/** A cookie for this app's address only. On https, add "; Secure" to the end. */
function setCookie(name: string, value: string, maxAgeSeconds: number) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax`;
}

// ---------------------------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------------------------

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", APP_URL);
  try {
    if (!cameThroughGateway(req)) {
      return render(
        res,
        <MessagePage>Open this app from your team's Gearbox address.</MessagePage>,
        403,
      );
    }
    if (url.pathname === "/") return await home(req, res);
    if (url.pathname === "/callback") return await finishSignIn(req, res, url);
    render(
      res,
      <MessagePage>
        Not found. <a href="/">Home</a>
      </MessagePage>,
      404,
    );
  } catch (err) {
    console.error(err);
    render(res, <MessagePage>Something went wrong.</MessagePage>, 500);
  }
}).listen(PORT, () => console.log(`Hello World on port ${PORT}: open ${APP_URL}`));
