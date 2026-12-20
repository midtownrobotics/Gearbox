// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { createDb } from "../../db";
import { coreUserIdentities, coreUsers } from "../../db/schema";
import { LIMITED_SESSION, sessionHolder } from "../../lib/full-session";
import { finishSignIn } from "../../lib/handoff";
import { newId } from "../../lib/id";
import { decodeState, encodeState } from "../../lib/oauth-state";
import {
  openSignupOn,
  pendingPage,
  signUpWithProvider,
  turnstilePassed,
} from "../../lib/open-signup";
import { sanitizeRedirect } from "../../lib/redirect";
import { createSession } from "../../lib/session";
import { methodOff } from "../../lib/sign-in-methods";
import {
  providerRedirectUri,
  requestTeamId,
  teamFrontend,
  teamOfUser,
  teamUrl,
} from "../../lib/team";
import type { AppEnv } from "../../types";

function buildGoogleUrl(env: AppEnv["Bindings"], state: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    access_type: "offline",
    prompt: "consent",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function generateState(env: AppEnv["Bindings"], value: string): Promise<string> {
  const state = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await env.RATE_LIMIT.put(`oauth_state:${state}`, value, { expirationTtl: 600 });
  return state;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const base64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(base64));
}

export const googleAuthRouter = new Hono<AppEnv>()
  // Sign-in initiation
  .get("/google", async (c) => {
    const team = requestTeamId(c);
    const off = await methodOff(c.env, team, "google");
    if (off) {
      return c.redirect(
        `${teamFrontend(c.env, team)}/login/error?error=${encodeURIComponent(off)}`,
      );
    }
    const redirect = sanitizeRedirect(c.req.query("redirect"), team);
    // From the sign-up page: someone new, who passed its Turnstile check, may sign up.
    const signup = c.req.query("signup") === "1";
    if (signup) {
      const error = !(await openSignupOn(c.env, team))
        ? "Your team doesn't let people sign up with Google."
        : !(await turnstilePassed(
              c.env,
              c.req.query("turnstile"),
              c.req.header("CF-Connecting-IP"),
            ))
          ? "We couldn't check that you're a person. Go back and try again."
          : null;
      if (error) {
        return c.redirect(
          `${teamFrontend(c.env, team)}/login/error?error=${encodeURIComponent(error)}`,
        );
      }
    }
    const state = await generateState(
      c.env,
      encodeState({ team, redirect, linkUserId: null, ...(signup ? { signup: true } : {}) }),
    );
    return c.redirect(buildGoogleUrl(c.env, state, providerRedirectUri(c.env, "google", team)));
  })
  // Link initiation — user must already be signed in
  .get("/google/link", async (c) => {
    const app = (path: string) => `${c.env.FRONTEND_URL}${path}`;
    const holder = await sessionHolder(c);
    if (!holder) return c.redirect(app("/login"));
    // Never from a kiosk or a box's display: whoever holds it could add their own sign-in.
    if (holder.limited) return c.text(LIMITED_SESSION, 403);
    const { userId } = holder;

    const team = await teamOfUser(createDb(c.env.DB), userId);
    const off = await methodOff(c.env, team, "google");
    if (off) {
      return c.redirect(
        `${teamFrontend(c.env, team)}/login/error?error=${encodeURIComponent(off)}`,
      );
    }
    const state = await generateState(
      c.env,
      encodeState({ team, redirect: null, linkUserId: userId }),
    );
    return c.redirect(buildGoogleUrl(c.env, state, providerRedirectUri(c.env, "google", team)));
  })
  // Shared callback
  .get("/google/callback", async (c) => {
    // Until the state says which team this is, errors go to the site team's page.
    let frontend = c.env.FRONTEND_URL;
    const app = (path: string) => `${frontend}${path}`;
    const oauthError = c.req.query("error");
    const code = c.req.query("code");
    const state = c.req.query("state");

    const err = (msg: string) => c.redirect(app(`/login/error?error=${encodeURIComponent(msg)}`));

    if (oauthError) return err("Sign-in was canceled or denied.");
    if (!code || !state) return err("Missing code or state.");

    const stateValue = await c.env.RATE_LIMIT.get(`oauth_state:${state}`);
    await c.env.RATE_LIMIT.delete(`oauth_state:${state}`);
    if (!stateValue) return err("This sign-in link has expired. Please try again.");

    const st = decodeState(stateValue);
    frontend = teamFrontend(c.env, st.team);
    const off = await methodOff(c.env, st.team, "google");
    if (off) return err(off);
    const linkUserId = st.linkUserId;
    const isLink = linkUserId !== null;
    const redirectTo = st.redirect?.startsWith("/") ? app(st.redirect) : st.redirect;

    // Exchange code for tokens
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: c.env.GOOGLE_CLIENT_ID,
        client_secret: c.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: providerRedirectUri(c.env, "google", st.team),
        grant_type: "authorization_code",
      }),
    });

    if (!tokenRes.ok) return err("Failed to complete sign-in with Google. Please try again.");

    const tokens = (await tokenRes.json()) as {
      id_token: string;
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    };

    const payload = decodeJwtPayload(tokens.id_token);
    const sub = payload.sub as string;
    const email = payload.email as string | undefined;

    const db = createDb(c.env.DB);
    const now = Math.floor(Date.now() / 1000);

    const identityValues = {
      id: newId(),
      provider: "google" as const,
      providerId: sub,
      providerEmail: email ?? null,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      tokenExpiresAt: now + tokens.expires_in,
      createdAt: now,
      updatedAt: now,
    };

    // --- Link flow ---
    if (isLink && linkUserId) {
      const linkUser = await db
        .select({ id: coreUsers.id, status: coreUsers.status })
        .from(coreUsers)
        .where(eq(coreUsers.id, linkUserId))
        .get();

      if (!linkUser || linkUser.status !== "active") {
        return err("Your account is not active.");
      }

      const existingIdentity = await db
        .select({ userId: coreUserIdentities.userId })
        .from(coreUserIdentities)
        .where(
          and(eq(coreUserIdentities.provider, "google"), eq(coreUserIdentities.providerId, sub)),
        )
        .get();

      if (existingIdentity) {
        if (existingIdentity.userId === linkUserId) {
          return c.redirect(`${teamUrl(c.env, st.team, "portal")}/account`); // already linked, no-op
        }
        return err("This Google account is already linked to a different account.");
      }

      await db.insert(coreUserIdentities).values({ ...identityValues, userId: linkUserId });
      return c.redirect(`${teamUrl(c.env, st.team, "portal")}/account`);
    }

    // --- Sign-in flow ---
    const identity = await db
      .select({ userId: coreUserIdentities.userId })
      .from(coreUserIdentities)
      .where(and(eq(coreUserIdentities.provider, "google"), eq(coreUserIdentities.providerId, sub)))
      .get();

    if (identity) {
      const user = await db
        .select({ id: coreUsers.id, teamId: coreUsers.teamId, status: coreUsers.status })
        .from(coreUsers)
        .where(eq(coreUsers.id, identity.userId))
        .get();

      if (user && user.teamId !== st.team) {
        return err("This account belongs to another team. Sign in on your own team's page.");
      }

      // Signed up with Google and still waiting: their name step, or the waiting page.
      if (user?.status === "pending") {
        return c.redirect(await pendingPage(c.env, frontend, user.id, "google"));
      }

      if (!user || user.status !== "active") {
        const message =
          user?.status === "pending"
            ? "Your account is awaiting admin approval."
            : "Your account is not active.";
        return err(message);
      }

      const sessionId = await createSession(user.id, c.env);
      return finishSignIn(
        c,
        st.team,
        sessionId,
        redirectTo ?? `${teamUrl(c.env, st.team, "portal")}/`,
      );
    }

    // Someone new: only from the sign-up page, when the team lets people sign up with Google.
    if (st.signup) {
      const signUp = await signUpWithProvider(c.env, st.team, {
        provider: "google",
        providerId: sub,
        email: payload.email_verified === true ? (email ?? null) : null,
        name: typeof payload.name === "string" ? payload.name : "",
        identity: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token ?? null,
          tokenExpiresAt: now + tokens.expires_in,
        },
      });
      if (signUp.result === "failed") return err(signUp.message);
      return c.redirect(
        signUp.token
          ? `${frontend}/signup/name?token=${signUp.token}&with=google`
          : `${frontend}/signup/pending?with=google`,
      );
    }

    return err(
      "No account found with this Google account. Sign up first, or sign in another way and link Google from your account page.",
    );
  });
