// SPDX-License-Identifier: AGPL-3.0-only
import { teamAppUrlVia } from "@g3/site-config";
import type { AppEnv } from "../types";

// Signing a box's display in (docs/roadmap/edge.md, E.12): a screen with `session: "display"`
// (Attendance's QR codes, Pit's Monitor) is opened through ID's GET /auth/display, with a one-time
// code (`edge_box_displays.sign_in_token`, CODE_TTL). ID asks Edge whether the code is right and
// unused (POST /internal/teams/:id/displays/sign-in, which uses it up) and makes a session for the
// display that only reads, vouched for by the admin who chose the screen
// (workers/g3id/src/lib/display-sessions.ts). While that session lasts the box keeps the address
// it has (ID opens the screen without a code); once it ends, the box's next ask gets a new code
// (`freshCodes` in routes/displays.ts). Saving or clearing the display, or removing its box, ends
// its sessions first.

/** How long a new code is good: the box should open it within minutes. */
export const CODE_TTL = 15 * 60;

/** A new display's sign-in code: 32 random bytes, hex. */
export function newSignInToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether two tokens are the same, in time that doesn't depend on where they differ. */
export function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The address the box opens for a display that signs in: ID's, on the team's address. */
export function signInUrl(
  env: AppEnv["Bindings"],
  teamId: string,
  display: { boxId: string; output: string; code: string },
): string {
  const params = new URLSearchParams({
    box: display.boxId,
    output: display.output,
    code: display.code,
  });
  return `${teamAppUrlVia(env.LOCAL_GATEWAY_URL, teamId, "id")}/api/auth/display?${params}`;
}

/**
 * A display's address as the box's page shows it: a sign-in address without its code (or an older
 * agent's token), which whoever reads it could otherwise sign in with. Every other address as it
 * is.
 */
export function withoutSignInToken(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.endsWith("/api/auth/display")) return url;
    if (!parsed.searchParams.has("token") && !parsed.searchParams.has("code")) return url;
    parsed.searchParams.delete("token");
    parsed.searchParams.delete("code");
    return parsed.toString();
  } catch {
    return url;
  }
}

const displaySessionsUrl = (teamId: string, boxId: string, output: string) =>
  `http://g3id/api/internal/teams/${encodeURIComponent(teamId)}/display-sessions/${encodeURIComponent(boxId)}/${encodeURIComponent(output)}`;

export type DisplaySessionState = {
  /** Why ID signed it out (its admin is no longer an active admin), or null. */
  signedOut: { reason: "admin"; adminName: string | null; at: number } | null;
  /** Whether it has a session that's still signed in. */
  live: boolean;
};

/** What ID knows of a display's sessions, or null when it can't say. Never fails. */
export async function displaySessionState(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
): Promise<DisplaySessionState | null> {
  try {
    const res = await env.G3ID.fetch(new Request(displaySessionsUrl(teamId, boxId, output)));
    if (!res.ok) return null;
    const body = (await res.json()) as {
      signedOut?: { reason?: unknown; adminName?: unknown; at?: unknown } | null;
      live?: unknown;
    };
    const out = body.signedOut;
    return {
      live: body.live === true,
      signedOut:
        out?.reason === "admin"
          ? {
              reason: "admin",
              adminName: typeof out.adminName === "string" ? out.adminName : null,
              at: typeof out.at === "number" ? out.at : 0,
            }
          : null,
    };
  } catch {
    return null;
  }
}

/** Why ID signed a display out, or null. Never fails. */
export async function displaySignedOut(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
): Promise<DisplaySessionState["signedOut"]> {
  return (await displaySessionState(env, teamId, boxId, output))?.signedOut ?? null;
}

/**
 * Ends the ID sessions of these displays of a box, before what called it changes the display:
 * false when ID couldn't, so it can refuse instead of leaving a display signed in to a screen it
 * no longer shows.
 */
export async function endDisplaySessions(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  outputs: string[],
): Promise<boolean> {
  const ended = await Promise.all(
    outputs.map((output) =>
      env.G3ID.fetch(new Request(displaySessionsUrl(teamId, boxId, output), { method: "DELETE" }))
        .then((res) => res.ok)
        .catch((err) => {
          console.error("[edge] ending display sessions", err);
          return false;
        }),
    ),
  );
  return ended.every(Boolean);
}

/** The answer when ID couldn't end a display's sessions. */
export const SESSIONS_NOT_ENDED = "ID couldn't sign the display out. Try again in a minute.";
