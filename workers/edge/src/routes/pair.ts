// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, logTeamChange, requestTeamId, withTeam } from "@g3/auth";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { createEdgeDb } from "../db";
import { edgeBoxes, edgePairingCodes } from "../db/schema";
import { disconnectBox } from "../lib/agent";
import { writeAudit } from "../lib/audit";
import { hashKey, mainBox, newBoxId, newKey, teamBox } from "../lib/box-key";
import { INVALID_CODE, usableCode } from "../lib/pairing";
import type { AppEnv } from "../types";

/**
 * `g3-edge-agent pair` on the box (no key yet): trades an admin's pairing code for the box's key,
 * on the team's own address, so a code only pairs a box with the team that made it. A code works
 * once, within 30 minutes. The team's first box becomes its main box.
 */
export const pairRouter = new Hono<AppEnv>().post("/", async (c) => {
  const teamId = requestTeamId(c);
  const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
  const db = createEdgeDb(c.env.EDGE_DB);
  const at = Math.floor(Date.now() / 1000);
  const code = await usableCode(db, teamId, body?.code);
  if (!code) return c.json({ error: INVALID_CODE }, 400);
  const existing = code.boxId ? await teamBox(db, teamId, code.boxId) : undefined;
  if (code.boxId && !existing) return c.json({ error: INVALID_CODE }, 400);

  const boxId = existing?.id ?? newBoxId();
  // Used once: only the request that marks it used goes on. It keeps which box it paired.
  const claimed = await db
    .update(edgePairingCodes)
    .set({ usedAt: at, boxId })
    .where(
      inTeam(
        edgePairingCodes,
        teamId,
        and(eq(edgePairingCodes.id, code.id), isNull(edgePairingCodes.usedAt)),
      ),
    )
    .run();
  if (!claimed.meta.changes) return c.json({ error: INVALID_CODE }, 400);

  const key = newKey();
  const keyValues = { keyHash: await hashKey(key), keyHint: key.slice(-4) };
  const by = { pairedBy: code.createdBy, pairedByName: code.createdByName, pairedAt: at };
  const main = existing ? existing.main : (await mainBox(db, teamId)) ? 0 : 1;
  await db.batch([
    existing
      ? db
          .update(edgeBoxes)
          .set({ ...keyValues, ...by })
          .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, existing.id)))
      : db
          .insert(edgeBoxes)
          .values(withTeam(teamId, { id: boxId, name: code.name, main, ...keyValues, ...by })),
    writeAudit(
      db,
      teamId,
      { id: code.createdBy, displayName: code.createdByName },
      existing ? "box.repair" : "box.pair",
      { box: code.name, keyHint: keyValues.keyHint },
    ),
  ]);
  await logTeamChange(c.env, teamId, {
    userId: code.createdBy,
    app: "edge",
    what: existing
      ? `Re-paired the edge box ${code.name} (its old key stopped working)`
      : `Paired the edge box ${code.name}`,
    changed: ["Boxes"],
  });
  // A box still on the old key is cut off now, not at its next reconnect.
  if (existing) c.executionCtx.waitUntil(disconnectBox(c.env, boxId).catch(() => undefined));
  return c.json({ boxId, name: code.name, main: main === 1, key }, 201);
});
