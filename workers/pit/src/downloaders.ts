// SPDX-License-Identifier: AGPL-3.0-only
import { edgeService, inTeam, requestTeamId, requireAuth, requireMentor, withTeam } from "@g3/auth";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { createDb } from "./db";
import { logDownloaders, matchLogs } from "./db/schema";
import type { AppEnv } from "./types";

// Log downloaders: the team's edge boxes running Pit's match log downloader (`pit:logs`,
// docs/roadmap/pit-log-service.md). Admins choose the boxes on the Logs page (Edge's picker);
// there's nothing to pair. A box calls Pit through Edge's calls out, which checks its key and that
// it runs the service, and arrives at /internal/edge/logs/* with the team and the box
// (`requireEdgeBox`). Pit's Logs page reads a box's logs, and trims or uploads one again, through
// Edge's calls to the service (`edgeService`).

export const SERVICE = "pit:logs";

/** What a downloader last said it was doing (POST /internal/edge/logs/status). */
export type DownloaderStatus = {
  /** On the robot's network. */
  robot: boolean;
  /** Whether it reached the roboRIO when it last tried, while on its network; null before. */
  rioReachable: boolean | null;
  /** Logs it's copying off the robot now. */
  copying: number;
  /** The log it's uploading to Pit now ("Qual-13"), or null. */
  uploading: string | null;
  /** Logs waiting to upload. */
  pendingUpload: number;
  version: string;
  /** Something to fix on the box (its disk, its network), in words. */
  problem: string | null;
};

/** A downloader that said what it was doing this recently is online (it says every 10 s). */
export const ONLINE_MS = 45_000;

/** A box running the downloader, as Pit's Logs page and the Monitor list it. */
export type LogDownloader = {
  boxId: string;
  name: string;
  /** The box is connected to Edge. */
  connected: boolean;
  lastSeenAt: number | null;
  /** What it last said it was doing, and whether that was recent enough to say it's online. */
  status: DownloaderStatus | null;
  statusAt: number | null;
  online: boolean;
};

const BOX_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LOG_ID = /^[A-Za-z0-9_-]{1,40}-[qep]-\d{1,4}$/;

/** A status as the box sent it, or null when it isn't one. */
export function parseStatus(body: unknown): DownloaderStatus | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return null;
  const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);
  const copying = count(b.copying);
  const pendingUpload = count(b.pendingUpload);
  const problem = b.problem ?? null;
  if (
    typeof b.robot !== "boolean" ||
    !(b.rioReachable === null || typeof b.rioReachable === "boolean") ||
    copying === null ||
    pendingUpload === null ||
    !(b.uploading === null || (typeof b.uploading === "string" && b.uploading.length <= 40)) ||
    typeof b.version !== "string" ||
    b.version.length > 40 ||
    !(problem === null || (typeof problem === "string" && problem.length <= 300))
  ) {
    return null;
  }
  return {
    robot: b.robot,
    rioReachable: b.rioReachable,
    copying,
    uploading: b.uploading,
    pendingUpload,
    version: b.version,
    problem: problem as string | null,
  };
}

/**
 * A box's call through Edge's calls out (only workers reach /internal): sets the team and
 * `downloaderId`, making the box's row the first time, and notes when it was last heard from.
 */
export const requireEdgeBox = createMiddleware<AppEnv>(async (c, next) => {
  const boxId = c.req.header("X-Edge-Box-Id") ?? "";
  if (!BOX_ID.test(boxId)) return c.json({ error: "Unauthorized." }, 401);
  const teamId = requestTeamId(c);
  const db = createDb(c.env.PIT_DB);
  const now = Date.now();
  let row = await db
    .select({ id: logDownloaders.id })
    .from(logDownloaders)
    .where(inTeam(logDownloaders, teamId, eq(logDownloaders.boxId, boxId)))
    .get();
  if (!row) {
    const box = (await edgeService(c.env, teamId, SERVICE).boxes()).find((b) => b.id === boxId);
    [row] = await db
      .insert(logDownloaders)
      .values(withTeam(teamId, { boxId, name: box?.name ?? "Edge box", lastSeenAt: now }))
      .onConflictDoUpdate({
        target: [logDownloaders.teamId, logDownloaders.boxId],
        set: { lastSeenAt: now },
      })
      .returning({ id: logDownloaders.id });
  } else {
    await db
      .update(logDownloaders)
      .set({ lastSeenAt: now })
      .where(inTeam(logDownloaders, teamId, eq(logDownloaders.id, row.id)));
  }
  c.set("teamId", teamId);
  c.set("downloaderId", row.id);
  await next();
});

/** What a box says it's doing, every 10 s: Pit's Logs page and Monitor show it. */
export const boxStatusRoutes = new Hono<AppEnv>().post("/status", requireEdgeBox, async (c) => {
  const status = parseStatus(await c.req.json().catch(() => null));
  if (!status) return c.json({ error: "Not a status." }, 400);
  await createDb(c.env.PIT_DB)
    .update(logDownloaders)
    .set({ status: JSON.stringify(status), statusAt: Date.now() })
    .where(inTeam(logDownloaders, c.get("teamId"), eq(logDownloaders.id, c.get("downloaderId"))));
  return c.json({ ok: true });
});

/** Edge's or the box's refusal, with its message, as the page shows it. */
async function boxError(res: Response) {
  const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
  return Response.json(
    { error: body?.error ?? "The box didn't answer.", ...(body?.code ? { code: body.code } : {}) },
    { status: res.status >= 500 ? 503 : res.status },
  );
}

/** Passes a call to a box's downloader, with its answer. */
async function toBox(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
) {
  const res = await edgeService(env, teamId, SERVICE).fetch(path, { ...init, box: boxId });
  if (!res.ok) return boxError(res);
  return Response.json(await res.json());
}

/** Pit's side (`/downloaders`): the boxes running it, and their logs. */
export const downloaderRoutes = new Hono<AppEnv>()
  // The boxes Edge says run the downloader, with what each last said. None while Edge is off.
  .get("/", requireAuth, async (c) => {
    const teamId = c.get("teamId");
    const boxes = await edgeService(c.env, teamId, SERVICE).boxes();
    const db = createDb(c.env.PIT_DB);
    const rows = await db.select().from(logDownloaders).where(inTeam(logDownloaders, teamId));
    const now = Date.now();
    const downloaders: LogDownloader[] = boxes.map((box) => {
      const row = rows.find((r) => r.boxId === box.id);
      return {
        boxId: box.id,
        name: box.name,
        connected: box.connected,
        lastSeenAt: row?.lastSeenAt ?? null,
        status: row?.status ? (JSON.parse(row.status) as DownloaderStatus) : null,
        statusAt: row?.statusAt ?? null,
        online: row?.statusAt != null && now - row.statusAt < ONLINE_MS,
      };
    });
    return c.json({ downloaders, canManage: c.get("userIsMentor") || c.get("userIsAdmin") });
  })

  // The logs on a box: waiting, too big, uploaded. `inPit` says whether Pit has each now.
  .get("/:boxId/logs", requireAuth, async (c) => {
    const boxId = c.req.param("boxId");
    if (!BOX_ID.test(boxId)) return c.json({ error: "No such box." }, 404);
    const teamId = c.get("teamId");
    const res = await edgeService(c.env, teamId, SERVICE).fetch("/logs", { box: boxId });
    if (!res.ok) return boxError(res);
    const body = (await res.json()) as {
      logs: { event: string; name: string }[];
      maxUploadSize: number;
    };
    const stored = await createDb(c.env.PIT_DB)
      .select({ event: matchLogs.event, name: matchLogs.name })
      .from(matchLogs)
      .where(inTeam(matchLogs, teamId, eq(matchLogs.status, "stored")));
    const inPit = new Set(stored.map((s) => `${s.event}/${s.name}`));
    return c.json({
      maxUploadSize: body.maxUploadSize,
      logs: body.logs.map((log) => ({ ...log, inPit: inPit.has(`${log.event}/${log.name}`) })),
    });
  })

  // What's in a log over time, for the Trim dialog.
  .get("/:boxId/logs/:logId/trim", requireAuth, async (c) => {
    const { boxId, logId } = c.req.param();
    if (!BOX_ID.test(boxId) || !LOG_ID.test(logId)) return c.json({ error: "No such log." }, 404);
    return toBox(c.env, c.get("teamId"), boxId, `/logs/${logId}/trim`, { timeoutMs: 30_000 });
  })

  // Keeps part of a log ({ from, to } in seconds; { from: null } all of it); it's uploaded again.
  .post("/:boxId/logs/:logId/trim", requireMentor, async (c) => {
    const { boxId, logId } = c.req.param();
    if (!BOX_ID.test(boxId) || !LOG_ID.test(logId)) return c.json({ error: "No such log." }, 404);
    const body = (await c.req.json().catch(() => null)) as { from?: unknown; to?: unknown } | null;
    const from = body?.from;
    const to = body?.to;
    const valid =
      from === null ||
      (typeof from === "number" && typeof to === "number" && from >= 0 && to > from);
    if (!valid) return c.json({ error: "Choose where the log starts and ends." }, 400);
    return toBox(c.env, c.get("teamId"), boxId, `/logs/${logId}/trim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(from === null ? { from: null } : { from, to }),
      // Gzipping a big log again on a small box takes a while.
      timeoutMs: 60_000,
    });
  })

  // Uploads a log again: one deleted from Pit, or one Pit had another copy of.
  .post("/:boxId/logs/:logId/upload", requireMentor, async (c) => {
    const { boxId, logId } = c.req.param();
    if (!BOX_ID.test(boxId) || !LOG_ID.test(logId)) return c.json({ error: "No such log." }, 404);
    return toBox(c.env, c.get("teamId"), boxId, `/logs/${logId}/upload`, { method: "POST" });
  });
