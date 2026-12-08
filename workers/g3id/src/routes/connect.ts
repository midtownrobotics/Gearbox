// SPDX-License-Identifier: AGPL-3.0-only
import { edgeService } from "@g3/auth";
import {
  type AppName,
  type ExternalAppScope,
  buttonTextColor,
  completeAppOrder,
  customTileKey,
  externalTileKey,
  fillColor,
  isExternalAppScope,
  parseTeamId,
  portalAppLabels,
  teamAppUrlVia,
  teamAvatarUrl,
  teamLabel,
  teamUiLinkLabels,
} from "@g3/site-config";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { createDb } from "../db";
import { coreUsers } from "../db/schema";
import { chatForTeam, postError, postToChannel } from "../lib/chat";
import { dmMembers } from "../lib/member-dm";
import { type Member, type OidcClient, tokenHolder } from "../lib/oidc";
import { loadTeamUi } from "../lib/team-ui";
import type { AppEnv } from "../types";

// The platform API for a team's external apps (docs/roadmap/connections.md, C.6), at
// https://id.<platform>/api/connect, called by the app's server with an access token from ID's
// OpenID Connect (lib/oidc.ts): a member's (from their sign-in: it acts as them) or the app's own
// (client credentials: it acts as the app). The token names the team; each route needs one of the
// scopes the team's admin gave the app.
//   GET  /connect/me                   who the token is: the app, its team, the member, its scopes
//   GET  /connect/team                 the team's names, colors and links, and the apps the
//                                      token's member (an app's own token: anyone) can open
//   GET  /connect/members              members:read      the team's active members
//   POST /connect/chat/dm              chat:dm           DMs members on the team's chat
//   POST /connect/chat/post            chat:post         posts in the channel the admin chose
//   GET  /connect/edge/printers        edge:shop:print   printers on the team's boxes
//   POST /connect/edge/print           edge:shop:print   prints a file
//   POST /connect/edge/lookup          edge:orders:lookup  looks up a part from its vendor page
//   GET  /connect/edge/boxes          edge:boxes        the app's own services, and the team's boxes
//   PUT  /connect/edge/boxes/:name    edge:boxes        which boxes run one of them
//   ANY  /connect/edge/own/:name/*    edge:own          a call to one of them, on its box
// The app's own services are its `external:<slug>:<name>` ones (C.8): never another app's. With a
// member token, choosing boxes needs an admin; approving a service's permissions is never done
// here (an admin does it on Portal). Every call counts
// against the app's limit, and messages against a smaller one; messages carry the app's name.

type Holder = { client: OidcClient; teamId: string; member: Member | null; scope: string };
type ConnectEnv = { Bindings: AppEnv["Bindings"]; Variables: { holder: Holder } };

/** Most a DM or post may say, before the app's name goes in front. */
const MAX_TEXT = 1800;
/** Most members one DM call may reach. */
const MAX_RECIPIENTS = 50;
/** Most a file to print may be (Shop's own limit). */
const MAX_PRINT_BYTES = 50 * 1024 * 1024;
const PRINT_TYPES = ["application/pdf", "text/plain", "image/jpeg", "image/png"];
const PRINTER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const noStore = { "Cache-Control": "no-store" };

const problem = (
  status: number,
  code: string,
  error: string,
  headers: Record<string, string> = {},
) => Response.json({ error, code }, { status, headers: { ...noStore, ...headers } });

/** The token's holder, and the app's limit on calls. */
const withToken = createMiddleware<ConnectEnv>(async (c, next) => {
  const token = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
  const holder = token ? await tokenHolder(c.env, token) : null;
  if (!holder) {
    return problem(401, "invalid_token", "The access token is wrong or has expired.", {
      "WWW-Authenticate": 'Bearer error="invalid_token"',
    });
  }
  if (
    c.env.CONNECT_LIMITER &&
    !(await c.env.CONNECT_LIMITER.limit({ key: holder.client.id })).success
  ) {
    return problem(429, "rate_limited", "Too many calls from this app. Wait a minute.", {
      "Retry-After": "60",
    });
  }
  c.set("holder", holder);
  await next();
});

/** Refuses a token without the scope. */
const needs = (scope: ExternalAppScope) =>
  createMiddleware<ConnectEnv>(async (c, next) => {
    if (!c.get("holder").scope.split(" ").includes(scope)) {
      return problem(403, "insufficient_scope", `This needs the ${scope} scope.`, {
        "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}"`,
      });
    }
    await next();
  });

/** The app's limit on messages. */
async function messageAllowed(c: { env: ConnectEnv["Bindings"] }, holder: Holder) {
  const limiter = c.env.CONNECT_MESSAGE_LIMITER;
  return !limiter || (await limiter.limit({ key: holder.client.id })).success;
}

/** A message as members see it: a small line on top, so they can tell an external app sent it. */
const fromApp = (text: string) => `ᵀʰⁱˢ ᵐᵉˢˢᵃᵍᵉ ᶜᵒᵐᵉˢ ᶠʳᵒᵐ ᵃⁿ ᵉˣᵗᵉʳⁿᵃˡ ᵃᵖᵖ\n${text}`;

const rolesOf = (user: { isAdmin: number; isMentor: number }) =>
  [user.isAdmin === 1 && "admin", user.isMentor === 1 && "mentor"].filter((r): r is string => !!r);

const noBox = (what: string) =>
  problem(
    409,
    "no_box",
    `None of your team's boxes runs ${what}. An admin chooses one on its app's page.`,
  );

/** The team's apps that are on and the external apps this role can open, from the platform. */
async function teamMenu(
  env: ConnectEnv["Bindings"],
  teamId: string,
  role: "admin" | "mentor" | "member",
): Promise<{ apps: string[]; external: { slug: string; name: string; url: string }[] } | null> {
  if (!env.PLATFORM) return null;
  const res = await env.PLATFORM.fetch(
    new Request(
      `http://platform/api/internal/teams/${encodeURIComponent(teamId)}/menu?role=${role}`,
    ),
  ).catch(() => null);
  if (!res?.ok) return null;
  return (await res.json().catch(() => null)) as Awaited<ReturnType<typeof teamMenu>>;
}

export const connectRouter = new Hono<ConnectEnv>()
  .use("*", withToken)
  .get("/me", (c) => {
    const { client, teamId, member, scope } = c.get("holder");
    return c.json(
      {
        app: { id: client.id, slug: client.slug, name: client.name },
        team: teamId,
        member: member
          ? {
              id: member.id,
              name: member.displayName,
              roles: [member.isAdmin && "admin", member.isMentor && "mentor"].filter(Boolean),
            }
          : null,
        scopes: scope.split(" ").filter(isExternalAppScope),
      },
      200,
      noStore,
    );
  })
  // The team as its pages show it, for an app's own bar and colors: no scope needed (any member
  // sees it). Its apps are the ones on the team's home, in its grid order, with their addresses.
  .get("/team", async (c) => {
    const { teamId, member } = c.get("holder");
    const role = member?.isAdmin ? "admin" : member?.isMentor ? "mentor" : "member";
    const [{ settings }, menu] = await Promise.all([
      loadTeamUi(createDb(c.env.DB), teamId),
      teamMenu(c.env, teamId, role),
    ]);
    const gateway = c.env.LOCAL_GATEWAY_URL || undefined;
    const team = parseTeamId(teamId);
    const palette = (mode: "light" | "dark") => ({
      ...settings[mode],
      fill: fillColor(settings, mode),
      onFill: buttonTextColor(settings, mode),
    });
    const links = [
      ...(Object.keys(teamUiLinkLabels) as (keyof typeof teamUiLinkLabels)[])
        .filter((key) => settings.links[key] && !settings.hiddenLinks.includes(key))
        .map((key) => ({ key, name: teamUiLinkLabels[key], url: settings.links[key] })),
      ...settings.customLinks.map((link) => ({
        key: customTileKey(link.id),
        name: link.label,
        url: link.url,
      })),
    ];
    let apps: { key: string; name: string; url: string; external: boolean }[] | null = null;
    if (menu) {
      const order = completeAppOrder(
        settings.appOrder,
        settings.customLinks,
        menu.external.map((app) => app.slug),
      );
      const builtIn = menu.apps
        .filter((slug): slug is keyof typeof portalAppLabels => slug in portalAppLabels)
        .map((slug) => ({
          key: slug as string,
          name: portalAppLabels[slug],
          url: teamAppUrlVia(gateway, teamId, slug as AppName),
          external: false,
        }));
      const external = menu.external.map((app) => ({
        key: externalTileKey(app.slug) as string,
        name: app.name,
        url: app.url,
        external: true,
      }));
      const rank = (key: string) => order.indexOf(key as (typeof order)[number]);
      apps = [...builtIn, ...external].sort((a, b) => rank(a.key) - rank(b.key));
    }
    return c.json(
      {
        id: teamId,
        label: teamLabel(teamId),
        number: team?.number ?? null,
        name: settings.name,
        shortName: settings.shortName,
        home: `${teamAppUrlVia(gateway, teamId, "portal")}/`,
        avatar: settings.useAvatar && team?.program === "frc" ? teamAvatarUrl(team.number) : null,
        font: settings.displayFont,
        defaultTheme: settings.defaultTheme,
        colors: { light: palette("light"), dark: palette("dark") },
        links,
        // Null when the platform didn't answer: the bar can still link to the team's home.
        apps,
      },
      200,
      noStore,
    );
  })
  .get("/members", needs("members:read"), async (c) => {
    const rows = await createDb(c.env.DB)
      .select({
        id: coreUsers.id,
        name: coreUsers.displayName,
        isAdmin: coreUsers.isAdmin,
        isMentor: coreUsers.isMentor,
      })
      .from(coreUsers)
      .where(and(eq(coreUsers.teamId, c.get("holder").teamId), eq(coreUsers.status, "active")))
      .all();
    return c.json(
      {
        members: rows
          .map((u) => ({ id: u.id, name: u.name ?? "", roles: rolesOf(u) }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      },
      200,
      noStore,
    );
  })
  .post("/chat/dm", needs("chat:dm"), async (c) => {
    const holder = c.get("holder");
    const body = (await c.req.json().catch(() => null)) as {
      userIds?: unknown;
      text?: unknown;
    } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text || text.length > MAX_TEXT) {
      return problem(400, "invalid_request", `Give text of up to ${MAX_TEXT} characters.`);
    }
    const userIds = Array.isArray(body?.userIds)
      ? [...new Set(body.userIds.filter((id): id is string => typeof id === "string"))]
      : [];
    if (userIds.length === 0 || userIds.length > MAX_RECIPIENTS) {
      return problem(400, "invalid_request", `Give userIds: 1 to ${MAX_RECIPIENTS} members' ids.`);
    }
    if (!(await messageAllowed(c, holder))) {
      return problem(429, "rate_limited", "Too many messages from this app. Wait a minute.", {
        "Retry-After": "60",
      });
    }
    // Only the team's own active members: dmMembers keeps to the team.
    const result = await dmMembers(
      c.env,
      holder.teamId,
      fromApp(text),
      inArray(coreUsers.id, userIds),
    );
    if (!result) return problem(409, "no_chat", "Your team hasn't connected Slack or Discord.");
    return c.json({ sent: result.sent, reachable: result.members }, 200, noStore);
  })
  .post("/chat/post", needs("chat:post"), async (c) => {
    const holder = c.get("holder");
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text || text.length > MAX_TEXT) {
      return problem(400, "invalid_request", `Give text of up to ${MAX_TEXT} characters.`);
    }
    const channel = holder.client.chatChannel;
    if (!channel) {
      return problem(
        409,
        "no_channel",
        "Your team's admins haven't chosen a channel for this app.",
      );
    }
    if (!(await messageAllowed(c, holder))) {
      return problem(429, "rate_limited", "Too many messages from this app. Wait a minute.", {
        "Retry-After": "60",
      });
    }
    const chat = await chatForTeam(c.env, holder.teamId);
    if (!chat) return problem(409, "no_chat", "Your team hasn't connected Slack or Discord.");
    try {
      await postToChannel(c.env, holder.teamId, chat, channel, fromApp(text));
    } catch (err) {
      return problem(502, "not_posted", `The post wasn't sent: ${postError(err)}.`);
    }
    return c.json({ ok: true }, 200, noStore);
  })
  // Every printer on every box running Shop's printing, each with its box.
  .get("/edge/printers", needs("edge:shop:print"), async (c) => {
    const print = edgeService(c.env, c.get("holder").teamId, "shop:print");
    const boxes = await print.boxes();
    if (boxes.length === 0) return noBox("printing");
    const answers = await Promise.all(
      boxes.map(async (box) => {
        const res = await print.fetch("/printers", { box: box.id }).catch(() => null);
        const data = res?.ok ? ((await res.json()) as { printers?: unknown[] }) : null;
        return { box, printers: data?.printers ?? null };
      }),
    );
    return c.json(
      {
        boxes,
        printers: answers.flatMap(({ box, printers }) =>
          (printers ?? []).map((p) => ({ ...(p as object), box: box.id, boxName: box.name })),
        ),
        unavailable: answers.filter((a) => a.printers === null).map((a) => a.box.id),
      },
      200,
      noStore,
    );
  })
  // A file (the body, PDF, text, JPEG or PNG) printed as the member, or as the app.
  .post("/edge/print", needs("edge:shop:print"), async (c) => {
    const holder = c.get("holder");
    const type = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    if (!PRINT_TYPES.includes(type)) {
      return problem(
        415,
        "invalid_request",
        "Only PDF, plain text, JPEG and PNG files can be printed.",
      );
    }
    if (Number(c.req.header("Content-Length") ?? 0) > MAX_PRINT_BYTES) {
      return problem(413, "too_large", "The file is too big to print (50 MB at most).");
    }
    const q = c.req.query();
    if (q.printer && !PRINTER_NAME.test(q.printer)) {
      return problem(400, "invalid_request", "That isn't a printer's name.");
    }
    const print = edgeService(c.env, holder.teamId, "shop:print");
    let box = q.box;
    if (!box) {
      const boxes = (await print.boxes()).sort((a, b) => Number(b.connected) - Number(a.connected));
      if (boxes.length === 0) return noBox("printing");
      box = boxes[0].id;
    }
    const params = new URLSearchParams();
    for (const key of ["printer", "title", "copies", "sides", "color", "media"]) {
      if (q[key]) params.set(key, q[key]);
    }
    params.set("title", (q.title || `From ${holder.client.name}`).slice(0, 200));
    // The member it's printed for, or the app (Shop's jobs list shows the owner).
    params.set("user", holder.member?.id ?? `app-${holder.client.slug}`);
    const res = await print.fetch(`/jobs?${params}`, {
      method: "POST",
      headers: { "Content-Type": type },
      body: await c.req.arrayBuffer(),
      box,
      timeoutMs: 60_000,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
      error?: string;
      code?: string;
    };
    if (data.code === "no_box") return noBox("printing");
    if (!res.ok) {
      const status = res.status === 400 || res.status === 404 ? res.status : 502;
      return problem(status, "not_printed", data.error ?? `The box answered ${res.status}.`);
    }
    return c.json({ ...data, box }, 200, noStore);
  })
  // A part's name, price and number from its vendor page, read by Orders' lookup on a box.
  .post("/edge/lookup", needs("edge:orders:lookup"), async (c) => {
    const body = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
    let url: URL;
    try {
      url = new URL(typeof body?.url === "string" ? body.url : "");
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error();
    } catch {
      return problem(400, "invalid_request", "Give the part's page as url.");
    }
    const res = await edgeService(c.env, c.get("holder").teamId, "orders:lookup").fetch("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url.toString(), client: {} }),
      timeoutMs: 30_000,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
      error?: string;
      code?: string;
    };
    if (data.code === "no_box") return noBox("part lookup");
    if (!res.ok) {
      const status = res.status === 400 || res.status === 422 ? res.status : 502;
      return problem(status, "not_found", data.error ?? `The box answered ${res.status}.`);
    }
    return c.json(data, 200, noStore);
  })
  // The app's own services on the team's boxes, and the boxes to choose from.
  .get("/edge/boxes", needs("edge:boxes"), async (c) => {
    const holder = c.get("holder");
    const refused = adminOnly(holder);
    if (refused) return refused;
    const res = await edgeInternal(c.env, holder, "", { method: "GET" });
    return passOn(res);
  })
  // Which boxes run one of its services: `{ boxIds, options }` (options by box, by option key).
  .put("/edge/boxes/:name", needs("edge:boxes"), async (c) => {
    const holder = c.get("holder");
    const refused = adminOnly(holder);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => null)) as {
      boxIds?: unknown;
      options?: unknown;
    } | null;
    const res = await edgeInternal(
      c.env,
      holder,
      `/services/${encodeURIComponent(c.req.param("name"))}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          boxIds: body?.boxIds,
          options: body?.options ?? {},
          by: holder.member ? { id: holder.member.id, name: holder.member.displayName } : null,
        }),
      },
    );
    return passOn(res);
  })
  // A call to one of its own services, on its box (`?box=` for one of many).
  .all("/edge/own/:name/*", needs("edge:own"), async (c) => {
    const holder = c.get("holder");
    if (!c.env.EDGE) return noBox("this app's services");
    if (Number(c.req.header("Content-Length") ?? 0) > MAX_OWN_BYTES) {
      return problem(413, "too_large", "That's too big to send to a box (10 MB at most).");
    }
    const url = new URL(c.req.url);
    const name = c.req.param("name");
    const rest = url.pathname.match(/\/edge\/own\/[^/]+(\/.*)?$/)?.[1] ?? "/";
    const service = `external:${holder.client.slug}:${name}`;
    const target = `http://edge/api/internal/teams/${encodeURIComponent(holder.teamId)}/services/${encodeURIComponent(service)}/call${rest}${url.search}`;
    const hasBody = !["GET", "HEAD"].includes(c.req.method);
    const headers = new Headers();
    const type = c.req.header("Content-Type");
    if (type) headers.set("Content-Type", type);
    // Who it's for: the member, or the app itself.
    headers.set("X-Gearbox-Member", holder.member?.id ?? "");
    headers.set("X-G3-Timeout", "30000");
    const res = await c.env.EDGE.fetch(
      new Request(target, {
        method: c.req.method,
        headers,
        body: hasBody ? await c.req.arrayBuffer() : undefined,
      }),
    ).catch(() => null);
    if (!res) return problem(502, "not_answered", "The box didn't answer.");
    if (res.status === 404) {
      const data = (await res
        .clone()
        .json()
        .catch(() => ({}))) as { error?: string };
      if (data.error === "Service not found.") {
        return problem(404, "not_found", "This app has no service by that name.");
      }
    }
    if (res.status === 503) {
      const data = (await res
        .clone()
        .json()
        .catch(() => ({}))) as { code?: string; error?: string };
      if (data.code === "no_box") return noBox(`this app's ${name}`);
      return problem(503, "box_offline", data.error ?? "The box isn't connected.");
    }
    return new Response(res.body, {
      status: res.status,
      headers: {
        ...noStore,
        "Content-Type": res.headers.get("Content-Type") ?? "application/octet-stream",
      },
    });
  });

/** Most a call to an app's own service may send. */
const MAX_OWN_BYTES = 10 * 1024 * 1024;

/** With a member token, only an admin chooses boxes; an app token may. */
function adminOnly(holder: Holder) {
  if (holder.member && !holder.member.isAdmin) {
    return problem(
      403,
      "admins_only",
      "Only your team's admins choose which boxes run its services.",
    );
  }
  return null;
}

/** Edge's routes for the app's own services (routes/external.ts there). */
async function edgeInternal(
  env: ConnectEnv["Bindings"],
  holder: Holder,
  path: string,
  init: RequestInit,
) {
  if (!env.EDGE) return null;
  return env.EDGE.fetch(
    new Request(
      `http://edge/api/internal/teams/${encodeURIComponent(holder.teamId)}/external/${encodeURIComponent(holder.client.slug)}${path}`,
      init,
    ),
  ).catch(() => null);
}

/** Edge's answer, with its `{ error, code }` kept. */
async function passOn(res: Response | null) {
  if (!res) return problem(503, "box_offline", "Your team's boxes can't be reached right now.");
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return Response.json(data, { status: res.status, headers: noStore });
}
