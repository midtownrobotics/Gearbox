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
// - no Gearbox cookie or identity header reaches the server, and it gets the gateway secret, the
//   team and the host instead (it learns who's signed in from ID, over OpenID Connect: C.4);
// - a cookie it sets for the whole domain is dropped, and so is Clear-Site-Data, which could
//   clear the cookies of every Gearbox address;
// - a member opening its pages is told first that the team runs it, not Gearbox;
// - each app has its own request limit, a time limit and a size limit on each response;
// - one a Gearbox operator switched off (C.9) gets a page saying so, and no request reaches it.
// Paths under /.well-known/gearbox/ are the gateway's, never the app's: the notice's continue
// link, and the team bar (`bar.js`, src/team-bar.ts) with its font, the team's appearance (`team-ui`) and its look (`team.json`).

export type ExternalEnv = {
  /** The platform's registry of a team's external apps. */
  PLATFORM: Fetcher;
  /** The team's appearance, for the team bar's team.json. */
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

/** Continue on the first-visit notice: sets the notice's cookie, then goes to `to`. */
export const CONTINUE_PATH = `${RESERVED_PREFIX}continue`;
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

/** The notice's cookie, host-only on the app's address: `__Host-` needs https (local dev isn't). */
export const noticeCookie = (local: boolean) =>
  local ? "g3_external_notice" : "__Host-g3_external_notice";
const NOTICE_DAYS = 30;

/** The biggest response passed on; a bigger file belongs on the app's own address. */
export const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;
/** How long the server has to start answering. */
export const TIMEOUT_MS = 30_000;

/** Gearbox's own cookies (the session, the theme, the notice): never sent to an app's server. */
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

const hasCookie = (header: string, name: string) =>
  cookieNames(header).some((pair) => pair.split("=")[0] === name);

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

/**
 * The first time a member opens one of the app's pages: who runs it, with Continue (which sets
 * the notice's cookie for NOTICE_DAYS) and the way back.
 */
function notice(app: ExternalApp, team: string, url: URL, home: string): Response {
  const to = `${CONTINUE_PATH}?to=${encodeURIComponent(`${url.pathname}${url.search}`)}`;
  const name = escapeHtml(app.name);
  const label = escapeHtml(teamLabel(team));
  return page(
    200,
    `${name}: an app ${label} runs`,
    `<h1>${name}</h1><p>${name} is an app ${label} made and runs itself. Gearbox doesn't check it.</p><p><strong>Never enter your Gearbox password here.</strong></p><div class="actions"><a class="continue" href="${escapeHtml(to)}">Continue</a><a href="${escapeHtml(home)}/">Back to ${label}'s home</a></div>`,
  );
}

/** The gateway's own paths on the app's host: Continue on the notice, and nothing else yet. */
async function reserved(
  request: Request,
  url: URL,
  env: ExternalEnv,
  team: string,
  local: boolean,
): Promise<Response> {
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
  if (url.pathname !== CONTINUE_PATH || request.method !== "GET") {
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  // Only a path on this host: never another site.
  const asked = url.searchParams.get("to") ?? "/";
  const to = asked.startsWith("/") && !/^\/[/\\]/.test(asked) ? asked : "/";
  const secure = local ? "" : "; Secure";
  return new Response(null, {
    status: 303,
    headers: {
      Location: to,
      "Cache-Control": "no-store",
      "Set-Cookie": `${noticeCookie(local)}=1; Path=/; Max-Age=${NOTICE_DAYS * 86_400}; HttpOnly; SameSite=Lax${secure}`,
    },
  });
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
  if (url.pathname.startsWith(RESERVED_PREFIX)) return reserved(request, url, env, team, local);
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

  const cookie = request.headers.get("Cookie") ?? "";
  if (isPageVisit(request) && !hasCookie(cookie, noticeCookie(local))) {
    return notice(app, team, url, home);
  }

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (name.toLowerCase() === "cookie" || DROPPED_REQUEST_HEADERS.test(name)) continue;
    headers.set(name, value);
  }
  const kept = withoutGearboxCookies(cookie);
  if (kept) headers.set("Cookie", kept);
  headers.set(EXTERNAL_HEADERS.gateway, app.gatewaySecret);
  headers.set(EXTERNAL_HEADERS.team, team);
  const theme = cookie.match(/(?:^|;\s*)g3_theme=(light|dark)(?:;|$)/)?.[1];
  if (theme) headers.set(EXTERNAL_HEADERS.theme, theme);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));

  const target = `${server.url}${url.pathname}${url.search}`;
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
  return filtered(response);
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
