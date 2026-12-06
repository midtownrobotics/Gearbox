// SPDX-License-Identifier: AGPL-3.0-only
// The session cookie (docs/roadmap/connections.md, C.1b). Over https it's host-only,
// __Host-g3_session: set by the team's own address with no Domain, so browsers send it only there,
// and no other host on the platform's domain (an external app's) can set one by that name. Over
// http (local dev, where __Host- would need Secure) it's a plain host-only g3_session.
//
// Before, g3_session was set for the whole platform domain. During the switch-over that one is
// still read over https (and the gateway trades it for the new one); it must stop being read
// before the first external app goes live, since any page on the domain can set a cookie by that
// name.

/** The session cookie's name over https. */
export const SESSION_COOKIE = "__Host-g3_session";

/** Its name over http (local dev), and the old domain-wide cookie's. */
export const PLAIN_SESSION_COOKIE = "g3_session";

/**
 * Whether the old domain-wide g3_session is still read over https (the switch-over, from
 * C.1b's release until its sessions have run out, 7 days). Set false before an external app goes
 * live.
 */
export const ACCEPT_OLD_SESSION_COOKIE = true;

const isHttps = (url: string | undefined) => {
  try {
    return url !== undefined && new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

/** The session cookie's name for a request at `url`: __Host-g3_session over https. */
export function sessionCookieName(url: string): string {
  return isHttps(url) ? SESSION_COOKIE : PLAIN_SESSION_COOKIE;
}

/**
 * The session ids a Cookie header carries, the host-only cookie's first. A plain g3_session
 * counts when `plain`: local dev (where it's the only name) or the switch-over
 * (ACCEPT_OLD_SESSION_COOKIE). Not from the request's URL: other workers call G3ID over http.
 */
export function sessionIdsIn(cookieHeader: string, plain = ACCEPT_OLD_SESSION_COOKIE): string[] {
  const named = (name: string) =>
    cookieHeader
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${name}=`))
      .map((part) => part.slice(name.length + 1))
      .filter(Boolean);
  return [...named(SESSION_COOKIE), ...(plain ? named(PLAIN_SESSION_COOKIE) : [])];
}

/** A Cookie header without any session cookie (both names). */
export function withoutSessionCookies(cookieHeader: string): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(
      (part) =>
        part &&
        !part.startsWith(`${SESSION_COOKIE}=`) &&
        !part.startsWith(`${PLAIN_SESSION_COOKIE}=`),
    )
    .join("; ");
}
