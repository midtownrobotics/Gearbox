// SPDX-License-Identifier: AGPL-3.0-only
import {
  type TeamUiSettings,
  externalServerUrl,
  teamLabel,
  teamLook,
  teamOriginVia,
  teamUiDefaults,
} from "@g3/site-config";
import { TEAM_BAR_ETAG, TEAM_BAR_FONT, TEAM_BAR_SCRIPT } from "./team-bar";

// A team's own app on its own server (docs/roadmap/connections.md, C.3), at
// <slug>-external-<team>.<platform>. The gateway forwards each request to the server the team
// registered (the platform's external_apps), and on the way keeps it away from Gearbox:
// - only the team's members it's open to get through: anyone else is sent to ID's /external page on
//   the team's address to sign in and agree to what the app gets ("Sign-in through the gateway"),
//   and comes back with a session for this address alone (a host-only cookie the app never sees);
// - no Gearbox cookie or identity header from the browser reaches the server: it gets the gateway
//   secret, the team, the host, who the member is (X-Gearbox-Member) and a token that acts as them
//   on the platform API (X-Gearbox-Token), which the gateway asks ID for;
// - a request from another site that could change something (a form, a script's call, a
//   WebSocket) is refused;
// - a cookie it sets for the whole domain is dropped, and so is Clear-Site-Data, which could
//   clear the cookies of every Gearbox address;
// - each app has its own request limit, a time limit and a size limit on each response;
// - one a Gearbox operator switched off (C.9) gets a page saying so, and no request reaches it.
// Paths under /.well-known/gearbox/ are the gateway's, never the app's: the end of sign-in
// (`signed-in`), and the team bar (`bar.js`, src/team-bar.ts) with its font, the team's appearance
// (`team-ui`) and its look (`team.json`).

export type ExternalEnv = {
  /** The platform's registry of a team's external apps. */
  PLATFORM: Fetcher;
  /** Members' sessions on the app's address, and the team's appearance for the team bar. */
  G3ID: Fetcher;
  /** Requests a minute per external app (wrangler.toml). */
  EXTERNAL_APP_LIMITER: RateLimit;
};

/** What the platform's GET /internal/teams/:id/external-apps gives for each app. */
export type ExternalApp = {
  slug: string;
  name: string;
  serverUrl: string;
  openTo: string;
  gatewaySecret: string;
  /** Switched off by a Gearbox operator (C.9): its address says so, and nothing reaches it. */
  switchedOff?: boolean;
};

/** Headers the gateway sets for the app's server. */
export const EXTERNAL_HEADERS = {
  /** The app's gateway secret: the request came through the gateway. */
  gateway: "X-Gearbox-Gateway",
  /** The team the app belongs to: "frc1648". */
  team: "X-Gearbox-Team",
  /**
   * The member's light or dark choice, from Gearbox's shared `g3_theme` cookie (never the cookie
   * itself); absent when they haven't chosen (the device's setting decides).
   */
  theme: "X-Gearbox-Theme",
  /**
   * Who the member is, as JSON: `{ "id", "name", "email", "roles" }` (roles: "admin", "mentor").
   * Every request has one: nobody else gets through.
   */
  member: "X-Gearbox-Member",
  /** A token that acts as the member on the platform API, for a few minutes. */
  token: "X-Gearbox-Token",
} as const;

/** Where the gateway keeps its own paths on an external app's host. */
export const RESERVED_PREFIX = "/.well-known/gearbox/";
/**
 * Where Gearbox calls the app's server itself, with the gateway secret: a box service's calls out
 * (Edge, `/gearbox/edge/<name>/…`). Never forwarded from a browser, which the gateway would send
 * with the same secret, so the secret alone tells the app a call came from Gearbox.
 */
export const SERVER_ONLY_PREFIX = "/gearbox/";

/**
 * Whether a path is under SERVER_ONLY_PREFIX (or is `/gearbox` itself) as the app's server might
 * read it: decoded, any case, backslashes as slashes, empty, `.` and `..` segments resolved.
 */
export function isServerOnlyPath(pathname: string): boolean {
  let path = pathname;
  // Each %XX decoded as a byte (never failing on a malformed one, as a lenient server wouldn't),
  // until it stops changing, so %252F can't slip through either.
  for (let i = 0; i < 4; i++) {
    const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === path) break;
    path = decoded;
  }
  // `.` and `..` resolved, as a server would once it decodes %2e.
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").toLowerCase().split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts[0] === SERVER_ONLY_PREFIX.slice(1, -1);
}

/** Where ID sends the member back with a code, which the gateway trades for their session. */
export const SIGNED_IN_PATH = `${RESERVED_PREFIX}signed-in`;
/** The team bar (`<gearbox-bar>`, src/team-bar.ts) and the team's look it shows. */
export const BAR_PATH = `${RESERVED_PREFIX}bar.js`;
export const TEAM_LOOK_PATH = `${RESERVED_PREFIX}team.json`;
export const BAR_FONT_PATH = `${RESERVED_PREFIX}agency-fb.ttf`;
/** The team's appearance as Gearbox's pages load it (G3ID's `/team/ui`), for the bar's colors. */
export const TEAM_UI_PATH = `${RESERVED_PREFIX}team-ui`;

/**
 * The team's look for the team bar: what its pages show a signed-out visitor (G3ID's public
 * `/team/ui`), in the shape of ID's `GET /connect/team`, without the apps (they depend on the
 * member, and only the app's server knows who that is).
 */
async function teamLookJson(env: ExternalEnv, team: string, gateway: string | undefined) {
  const defaults = teamUiDefaults(team);
  let saved: Partial<TeamUiSettings> = {};
  try {
    const res = await env.G3ID.fetch(
      new Request("http://g3id/api/team/ui", { headers: { "X-Team-Id": team } }),
    );
    if (res.ok) saved = (await res.json()) as Partial<TeamUiSettings>;
  } catch (error) {
    console.error("[gateway] team look", error);
  }
  const settings: TeamUiSettings = {
    ...defaults,
    ...saved,
    light: { ...defaults.light, ...saved.light },
    dark: { ...defaults.dark, ...saved.dark },
    links: { ...defaults.links, ...saved.links },
    hiddenLinks: Array.isArray(saved.hiddenLinks) ? saved.hiddenLinks : defaults.hiddenLinks,
    customLinks: Array.isArray(saved.customLinks) ? saved.customLinks : defaults.customLinks,
  };
  return Response.json(
    { ...teamLook(team, settings, gateway), apps: null },
    { headers: { "Cache-Control": "public, max-age=60" } },
  );
}

/**
 * The member's session on the app's address: host-only (`__Host-` needs https, which local dev
 * isn't), HttpOnly, and a Gearbox name, so it's never sent to the app's server and it can't set one.
 */
export const sessionCookie = (local: boolean) =>
  local ? "g3_app_session" : "__Host-g3_app_session";

/** The biggest response passed on; a bigger file belongs on the app's own address. */
export const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;
/** How long the server has to start answering. */
export const TIMEOUT_MS = 30_000;

/** Gearbox's own cookies (the session, the theme, an app's session): never sent to an app's server. */
const GEARBOX_COOKIE = /^(__Host-|__Secure-)?g3_/i;

/** Headers a client may not send to the app's server: Gearbox's own, and identity headers. */
const DROPPED_REQUEST_HEADERS = /^(x-gearbox-|x-user-|x-team-id$|x-session-type$|x-forwarded-)/i;

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

const cookieNames = (header: string) =>
  header
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);

/** The request's cookies without Gearbox's; null when none are left. */
export function withoutGearboxCookies(header: string): string | null {
  const kept = cookieNames(header).filter((pair) => !GEARBOX_COOKIE.test(pair.split("=")[0]));
  return kept.length ? kept.join("; ") : null;
}

/** A cookie's value from the request's Cookie header, or null. */
function cookieValue(header: string, name: string): string | null {
  for (const pair of cookieNames(header)) {
    const at = pair.indexOf("=");
    if (at > 0 && pair.slice(0, at) === name) return pair.slice(at + 1) || null;
  }
  return null;
}

/**
 * A Set-Cookie the app may set: only for its own address (no Domain attribute) and never one of
 * Gearbox's names.
 */
export function allowedSetCookie(value: string): boolean {
  const [pair, ...attributes] = value.split(";");
  if (GEARBOX_COOKIE.test(pair.split("=")[0].trim())) return false;
  return !attributes.some((a) => a.trim().toLowerCase().startsWith("domain"));
}

/** A browser opening a page, not a script calling the app. */
function isPageVisit(request: Request): boolean {
  if (request.method !== "GET") return false;
  const mode = request.headers.get("Sec-Fetch-Mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("Accept") ?? "").includes("text/html");
}

function page(status: number, title: string, body: string, headers: HeadersInit = {}): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title}</title><style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6f7;color:#1a1a1a}main{max-width:30rem;padding:1.5rem}p{line-height:1.5}a{color:inherit}.actions{display:flex;flex-wrap:wrap;gap:1rem;align-items:center;margin-top:1rem}a.continue{display:inline-block;padding:.6rem 1.4rem;border-radius:.5rem;background:#1a1a1a;color:#fff;text-decoration:none;font-weight:600}@media (prefers-color-scheme:dark){body{background:#171717;color:#ededed}a.continue{background:#ededed;color:#171717}}</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

/** An error for the app's pages (a page) or its scripts (JSON). */
function failure(request: Request, status: number, message: string, home: string): Response {
  if (!isPageVisit(request)) return Response.json({ error: message }, { status });
  return page(
    status,
    "This app isn't answering",
    `<h1>${escapeHtml(message)}</h1><p>The team runs this app on its own server, so Gearbox can't fix it. Try again later, or ask the team's admins.</p><p><a href="${escapeHtml(home)}/">Back to the team's home</a></p>`,
  );
}

/** A Gearbox operator switched the app off: a page for its pages, JSON for its scripts. */
function switchedOff(request: Request, app: ExternalApp, team: string, home: string): Response {
  const message = `Gearbox switched ${app.name} off.`;
  if (!isPageVisit(request)) {
    return Response.json(
      { error: message },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }
  const label = escapeHtml(teamLabel(team));
  return page(
    403,
    "This app is switched off",
    `<h1>${escapeHtml(message)}</h1><p>${escapeHtml(app.name)} is an app ${label} runs itself. Gearbox switched it off after a report, and the team's admins have been told why.</p><p><a href="${escapeHtml(home)}/">Back to ${label}'s home</a></p>`,
  );
}

/** Where an app's path may send the browser back to: only a path on the app's own address. */
const ownPath = (asked: string | null): string =>
  asked?.startsWith("/") && !/^\/[/\\]/.test(asked) && !/[\r\n]/.test(asked) ? asked : "/";

/**
 * Someone without a session on the app's address: a page visit goes to ID's /external page on the
 * team's address (signing in there first if they need to), anything else gets 401. A cookie that
 * no longer works is cleared.
 */
function signIn(request: Request, url: URL, app: ExternalApp, home: string, local: boolean) {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (cookieValue(request.headers.get("Cookie") ?? "", sessionCookie(local))) {
    headers.append("Set-Cookie", clearSession(local));
  }
  if (!isPageVisit(request)) {
    headers.set("Content-Type", "application/json");
    return new Response(
      JSON.stringify({
        error: `Open ${app.name} from your team's Gearbox first.`,
        code: "sign_in",
      }),
      { status: 401, headers },
    );
  }
  const to = new URL(`${home}/id/external`);
  to.searchParams.set("app", app.slug);
  to.searchParams.set("to", ownPath(`${url.pathname}${url.search}`));
  headers.set("Location", to.toString());
  return new Response(null, { status: 302, headers });
}

const cookieAttributes = (local: boolean) =>
  `Path=/; HttpOnly; SameSite=Lax${local ? "" : "; Secure"}`;
const clearSession = (local: boolean) =>
  `${sessionCookie(local)}=; Max-Age=0; ${cookieAttributes(local)}`;

/**
 * The end of sign-in: ID sent the member back with a code, which ID trades for their session on
 * this address alone. Then on to the page they asked for.
 */
async function signedIn(
  url: URL,
  env: ExternalEnv,
  team: string,
  app: ExternalApp,
  home: string,
  local: boolean,
): Promise<Response> {
  let opened: { session?: string; maxAge?: number } | null = null;
  try {
    const res = await env.G3ID.fetch(
      new Request(`http://g3id/api/internal/teams/${encodeURIComponent(team)}/app-sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: app.slug, code: url.searchParams.get("code") ?? "" }),
      }),
    );
    if (res.ok) opened = (await res.json()) as { session?: string; maxAge?: number };
  } catch (error) {
    console.error("[gateway] external app sign-in", error);
  }
  if (!opened?.session) {
    // Never straight back to sign-in: a code that didn't work would go round and round.
    const label = escapeHtml(teamLabel(team));
    return page(
      400,
      "Couldn't sign you in",
      `<h1>Couldn't sign you in to ${escapeHtml(app.name)}</h1><p>The link may have been used already or be too old.</p><div class="actions"><a class="continue" href="/">Try again</a><a href="${escapeHtml(home)}/">Back to ${label}'s home</a></div>`,
    );
  }
  const maxAge = Math.max(0, Math.floor(opened.maxAge ?? 0));
  return new Response(null, {
    status: 303,
    headers: {
      Location: ownPath(url.searchParams.get("to")),
      "Cache-Control": "no-store",
      "Set-Cookie": `${sessionCookie(local)}=${opened.session}; Max-Age=${maxAge}; ${cookieAttributes(local)}`,
    },
  });
}

/** Who a session is, as ID says, with a token for the app; remembered a minute per isolate. */
type Holder = {
  member: { id: string; name: string; email: string | null; roles: string[] };
  token: string;
};
const HOLDER_MS = 60_000;
const holders = new Map<string, { holder: Holder; until: number }>();

async function holderOf(
  env: ExternalEnv,
  team: string,
  slug: string,
  session: string,
): Promise<Holder | null> {
  const key = `${team}/${slug}/${session}`;
  const hit = holders.get(key);
  if (hit && hit.until > Date.now()) return hit.holder;
  const res = await env.G3ID.fetch(
    new Request(`http://g3id/api/internal/teams/${encodeURIComponent(team)}/app-sessions/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug, session }),
    }),
  );
  if (res.status === 401) {
    holders.delete(key);
    return null;
  }
  if (!res.ok) throw new Error(`G3ID app-sessions/check: ${res.status}`);
  const holder = (await res.json()) as Holder;
  if (holders.size >= 5000) holders.clear();
  holders.set(key, { holder, until: Date.now() + HOLDER_MS });
  return holder;
}

/** JSON with only ASCII in it, so it fits in a header (JSON.parse reads it back the same). */
const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * Whether a request could come from another site's page: a form posted there, a script's call or
 * a WebSocket opened there. Only the app's own pages may change anything with the member's session.
 */
function fromAnotherSite(request: Request, url: URL): boolean {
  const safe = ["GET", "HEAD", "OPTIONS"].includes(request.method);
  const upgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (safe && !upgrade) return false;
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "cross-site" || site === "same-site") return true;
  const origin = request.headers.get("Origin");
  return origin !== null && origin !== url.origin;
}

/** The gateway's own paths on the app's host: the end of sign-in, and the team bar's files. */
async function reserved(
  request: Request,
  url: URL,
  env: ExternalEnv,
  team: string,
  app: ExternalApp,
  home: string,
  local: boolean,
): Promise<Response> {
  if (request.method === "GET" && url.pathname === SIGNED_IN_PATH) {
    return signedIn(url, env, team, app, home, local);
  }
  if (request.method === "GET" && url.pathname === BAR_PATH) {
    // Checked on every page, so a new bar (a change to @g3/ui's) shows at once; an unchanged one
    // is a 304 with nothing to download.
    const headers = {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-cache",
      ETag: TEAM_BAR_ETAG,
      "X-Content-Type-Options": "nosniff",
    };
    if (request.headers.get("If-None-Match") === TEAM_BAR_ETAG) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(TEAM_BAR_SCRIPT, { headers });
  }
  if (request.method === "GET" && url.pathname === TEAM_UI_PATH) {
    try {
      const res = await env.G3ID.fetch(
        new Request("http://g3id/api/team/ui", { headers: { "X-Team-Id": team } }),
      );
      return new Response(res.body, {
        status: res.status,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": res.ok ? "public, max-age=60" : "no-store",
        },
      });
    } catch (error) {
      console.error("[gateway] team appearance", error);
      return Response.json({ error: "Please try again in a minute." }, { status: 503 });
    }
  }
  if (request.method === "GET" && url.pathname === BAR_FONT_PATH) {
    return new Response(TEAM_BAR_FONT, {
      headers: { "Content-Type": "font/ttf", "Cache-Control": "public, max-age=86400" },
    });
  }
  if (request.method === "GET" && url.pathname === TEAM_LOOK_PATH) {
    return teamLookJson(env, team, local ? url.origin : undefined);
  }
  return Response.json({ error: "Not found." }, { status: 404 });
}

/** Passes the body on, erroring once it's past MAX_RESPONSE_BYTES (a response without a length). */
function capped(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let size = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          controller.error(new Error("The app's answer is too big."));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** The app's response, without what it may not set (see above). */
function filtered(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete("Set-Cookie");
  headers.delete("Clear-Site-Data");
  const setCookies = (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
  for (const cookie of setCookies) {
    if (allowedSetCookie(cookie)) headers.append("Set-Cookie", cookie);
  }
  if (response.status === 101) {
    return new Response(null, { status: 101, webSocket: response.webSocket, headers });
  }
  const body =
    response.body && !response.headers.has("Content-Length")
      ? capped(response.body)
      : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Answers a request on one of the team's external app's hosts. `app` is the team's app at that
 * address, or null when it has none there; the team is known to be here (not moving or moved).
 */
export async function serveExternal(
  request: Request,
  url: URL,
  env: ExternalEnv,
  team: string,
  app: ExternalApp,
  local: boolean,
): Promise<Response> {
  const home = teamOriginVia(local ? url.origin : undefined, team);
  if (app.switchedOff) return switchedOff(request, app, team, home);
  if (url.pathname.startsWith(RESERVED_PREFIX)) {
    return reserved(request, url, env, team, app, home, local);
  }
  if (isServerOnlyPath(url.pathname)) {
    return Response.json(
      { error: "Not found." },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (!local) {
    try {
      const { success } = await env.EXTERNAL_APP_LIMITER.limit({ key: `${team}/${app.slug}` });
      if (!success) {
        return Response.json(
          { error: "This app has too many requests. Please try again in a minute." },
          { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } },
        );
      }
    } catch (error) {
      console.error("[gateway] external app limiter unavailable", error);
      return Response.json({ error: "Please try again in a minute." }, { status: 503 });
    }
  }

  // Checked again here, in case the rules changed since the app was registered.
  const server = externalServerUrl(app.serverUrl, local);
  if ("error" in server) {
    return failure(request, 502, `${app.name} isn't set up right.`, home);
  }

  if (fromAnotherSite(request, url)) {
    return Response.json(
      { error: "That came from another site.", code: "cross_site" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  // The app's icon, for its tile on the team's home: asked for by members who haven't opened the
  // app yet too, so it goes without a session, the member or any cookie, and only an image
  // comes back (`iconOf`).
  const icon = url.pathname === ICON_PATH && ["GET", "HEAD"].includes(request.method);

  // Anything else: only a member it's open to, signed in on this address.
  const cookie = request.headers.get("Cookie") ?? "";
  const session = icon ? null : cookieValue(cookie, sessionCookie(local));
  let holder: Holder | null = null;
  if (session) {
    try {
      holder = await holderOf(env, team, app.slug, session);
    } catch (error) {
      console.error("[gateway] external app session", error);
      const message = "Gearbox couldn't check who you are. Try again in a minute.";
      if (!isPageVisit(request)) return Response.json({ error: message }, { status: 503 });
      return page(
        503,
        "Try again in a minute",
        `<h1>${escapeHtml(message)}</h1><p><a href="${escapeHtml(home)}/">Back to the team's home</a></p>`,
      );
    }
  }
  if (!holder && !icon) return signIn(request, url, app, home, local);

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (name.toLowerCase() === "cookie" || DROPPED_REQUEST_HEADERS.test(name)) continue;
    headers.set(name, value);
  }
  const kept = withoutGearboxCookies(cookie);
  if (kept && holder) headers.set("Cookie", kept);
  headers.set(EXTERNAL_HEADERS.gateway, app.gatewaySecret);
  headers.set(EXTERNAL_HEADERS.team, team);
  if (holder) {
    headers.set(EXTERNAL_HEADERS.member, asciiJson(holder.member));
    headers.set(EXTERNAL_HEADERS.token, holder.token);
  }
  const theme = cookie.match(/(?:^|;\s*)g3_theme=(light|dark)(?:;|$)/)?.[1];
  if (theme) headers.set(EXTERNAL_HEADERS.theme, theme);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));

  const target = icon ? `${server.url}${ICON_PATH}` : `${server.url}${url.pathname}${url.search}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(target, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      // A redirect goes back to the browser, which follows it itself: the gateway never fetches
      // where an app sends it.
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    const timedOut = controller.signal.aborted;
    console.error("[gateway] external app", team, app.slug, error);
    return failure(
      request,
      timedOut ? 504 : 502,
      timedOut ? `${app.name} took too long to answer.` : `${app.name} isn't answering.`,
      home,
    );
  } finally {
    clearTimeout(timer);
  }
  // Cloudflare's own answers for a server it couldn't reach (520 to 530).
  if (response.status >= 520 && response.status <= 530) {
    await response.body?.cancel();
    return failure(request, 502, `${app.name} isn't answering.`, home);
  }
  if (Number(response.headers.get("Content-Length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    return failure(request, 502, `${app.name}'s answer is too big to pass on.`, home);
  }
  return icon ? iconOf(response) : filtered(response);
}

/** The app's icon: loaded without a session, since it's only ever an image. */
export const ICON_PATH = "/favicon.ico";
const MAX_ICON_BYTES = 256 * 1024;

/**
 * The app's answer for its icon, passed on only as an image: its type and body, nothing else
 * (no cookie, no redirect). Anything else is a 404, and the tile shows the app's initial.
 */
async function iconOf(response: Response): Promise<Response> {
  const type = response.headers.get("Content-Type") ?? "";
  const length = Number(response.headers.get("Content-Length") ?? 0);
  if (response.status !== 200 || !/^image\//i.test(type) || length > MAX_ICON_BYTES) {
    await response.body?.cancel();
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_ICON_BYTES) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return new Response(body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

// The team's external apps, remembered for a minute in this isolate, like its other apps.
const TTL_MS = 60_000;
const known = new Map<string, { apps: ExternalApp[]; until: number }>();

/** The team's external app at `slug`, or null; throws when the platform can't say. */
export async function externalAppOfTeam(
  env: ExternalEnv,
  team: string,
  slug: string,
): Promise<ExternalApp | null> {
  let hit = known.get(team);
  if (!hit || hit.until <= Date.now()) {
    const res = await env.PLATFORM.fetch(
      `http://platform/api/internal/teams/${encodeURIComponent(team)}/external-apps`,
    );
    if (!res.ok) throw new Error(`platform external-apps: ${res.status}`);
    const { apps } = (await res.json()) as { apps: ExternalApp[] };
    if (known.size >= 1000) known.clear();
    hit = { apps, until: Date.now() + TTL_MS };
    known.set(team, hit);
  }
  return hit.apps.find((app) => app.slug === slug) ?? null;
}
