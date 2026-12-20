// SPDX-License-Identifier: AGPL-3.0-only
import { teamAppUrlVia } from "@g3/site-config";
import type { AppEnv } from "../types";

// Signing a box's display in (docs/roadmap/edge.md, E.12): a screen with `session: "display"`
// (Attendance's QR codes, Pit's Monitor) is opened through ID's GET /auth/display, with the
// display's own token (`edge_box_displays.sign_in_token`, new on every save). ID asks Edge
// whether the token is right (POST /internal/teams/:id/displays/sign-in) and makes a session that
// only reads, as the admin who chose the screen (workers/g3id/src/lib/display-sessions.ts). Saving
// or clearing the display, or removing its box, ends its sessions.

/** A new display's sign-in token: 32 random bytes, hex. */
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
  display: { boxId: string; output: string; token: string },
): string {
  const params = new URLSearchParams({
    box: display.boxId,
    output: display.output,
    token: display.token,
  });
  return `${teamAppUrlVia(env.LOCAL_GATEWAY_URL, teamId, "id")}/api/auth/display?${params}`;
}

/**
 * A display's address as the box's page shows it: a sign-in address without its token, which
 * would let whoever reads it (any of the team's admins, even from an older agent) sign in as the
 * display. Every other address as it is.
 */
export function withoutSignInToken(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.endsWith("/api/auth/display") || !parsed.searchParams.has("token")) {
      return url;
    }
    parsed.searchParams.delete("token");
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Why ID signed a display out (its admin is no longer an active admin), or null. Never fails. */
export async function displaySignedOut(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
): Promise<{ reason: "admin"; adminName: string | null; at: number } | null> {
  try {
    const res = await env.G3ID.fetch(
      new Request(
        `http://g3id/api/internal/teams/${encodeURIComponent(teamId)}/display-sessions/${encodeURIComponent(boxId)}/${encodeURIComponent(output)}`,
      ),
    );
    if (!res.ok) return null;
    const { signedOut } = (await res.json()) as {
      signedOut?: { reason?: unknown; adminName?: unknown; at?: unknown } | null;
    };
    if (signedOut?.reason !== "admin") return null;
    return {
      reason: "admin",
      adminName: typeof signedOut.adminName === "string" ? signedOut.adminName : null,
      at: typeof signedOut.at === "number" ? signedOut.at : 0,
    };
  } catch {
    return null;
  }
}

/** Ends the ID sessions of these displays of a box. Never fails what called it. */
export async function endDisplaySessions(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  outputs: string[],
) {
  await Promise.all(
    outputs.map((output) =>
      env.G3ID.fetch(
        new Request(
          `http://g3id/api/internal/teams/${encodeURIComponent(teamId)}/display-sessions/${encodeURIComponent(boxId)}/${encodeURIComponent(output)}`,
          { method: "DELETE" },
        ),
      ).catch((err) => console.error("[edge] ending display sessions", err)),
    ),
  );
}
