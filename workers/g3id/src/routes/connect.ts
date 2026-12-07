// SPDX-License-Identifier: AGPL-3.0-only
import { edgeService } from "@g3/auth";
import { type ExternalAppScope, isExternalAppScope } from "@g3/site-config";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { createDb } from "../db";
import { coreUsers } from "../db/schema";
import { chatForTeam, postError, postToChannel } from "../lib/chat";
import { dmMembers } from "../lib/member-dm";
import { type Member, type OidcClient, tokenHolder } from "../lib/oidc";
import type { AppEnv } from "../types";

// The platform API for a team's external apps (docs/roadmap/connections.md, C.6), at
// https://id.<platform>/api/connect, called by the app's server with an access token from ID's
// OpenID Connect (lib/oidc.ts): a member's (from their sign-in: it acts as them) or the app's own
// (client credentials: it acts as the app). The token names the team; each route needs one of the
// scopes the team's admin gave the app.
//   GET  /connect/me                   who the token is: the app, its team, the member, its scopes
//   GET  /connect/members              members:read      the team's active members
//   POST /connect/chat/dm              chat:dm           DMs members on the team's chat
//   POST /connect/chat/post            chat:post         posts in the channel the admin chose
//   GET  /connect/edge/printers        edge:shop:print   printers on the team's boxes
//   POST /connect/edge/print           edge:shop:print   prints a file
//   POST /connect/edge/lookup          edge:orders:lookup  looks up a part from its vendor page
// `edge:own` and `edge:boxes` come with the apps' own box services (C.8). Every call counts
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

/** A message as members see it: the app's name first, so they can tell who sent it. */
const fromApp = (holder: Holder, text: string) =>
  `**${holder.client.name}** (your team's app): ${text}`;

const rolesOf = (user: { isAdmin: number; isMentor: number }) =>
  [user.isAdmin === 1 && "admin", user.isMentor === 1 && "mentor"].filter((r): r is string => !!r);

const noBox = (what: string) =>
  problem(
    409,
    "no_box",
    `None of your team's boxes runs ${what}. An admin chooses one on its app's page.`,
  );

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
      fromApp(holder, text),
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
      await postToChannel(c.env, holder.teamId, chat, channel, fromApp(holder, text));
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
  .all("/edge/boxes", () =>
    problem(501, "not_yet", "Choosing boxes comes with an app's own box services."),
  )
  .all("/edge/own/*", () =>
    problem(501, "not_yet", "An app's own box services aren't available yet."),
  );
