// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, logTeamChange, requireAdmin, withTeam } from "@g3/auth";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { createEdgeDb } from "../db";
import { edgeBoxes, edgePairingCodes } from "../db/schema";
import {
  AGENT_TOO_OLD,
  AgentError,
  boxFetch,
  disconnectBox,
  linkStatus,
  probeLink,
} from "../lib/agent";
import { writeAudit } from "../lib/audit";
import { mainBox, newPairingCode, normalizeCode, sha256, teamBox, teamBoxes } from "../lib/box-key";
import { latestRelease } from "../lib/releases";
import { getSettings } from "../modules/network/common";
import { pokeAgent } from "../modules/network/control";
import type { InterfacesResponse } from "../modules/network/interface-types";
import type { AppEnv } from "../types";

const TOO_OLD_TO_UPDATE =
  "This box's agent is too old to update itself. Run its install command once more (Re-pair).";

/** The agent's GET /update (devices/edge-agent/src/core/update.ts). */
type UpdateAnswer = {
  version: string;
  status: {
    state: string;
    from: string;
    to: string | null;
    error: string | null;
    at: number;
  } | null;
};

/** A box's hardware report as stored (its agent's JSON; devices/edge-agent/src/core/hardware.ts). */
export interface HardwareReport {
  arch?: string;
  model?: string | null;
  os?: string | null;
  kernel?: string | null;
  cpus?: number;
  memoryBytes?: number;
  network?: { name: string; mac: string | null; up: boolean; wireless: boolean }[];
  gpioChips?: number;
  audio?: string[];
  cups?: boolean;
  usb?: string[];
}

function parseHardware(raw: string | null): HardwareReport | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HardwareReport;
  } catch {
    return null;
  }
}

/** A service on a box, as its agent's /health says (devices/edge-agent/src/core/supervisor.ts). */
type ServiceRow = {
  name: string;
  version: string | null;
  running: boolean;
  startedAt: number | null;
  restarts: number;
  error: string | null;
};

/** How long a pairing code works. */
export const PAIRING_CODE_SECONDS = 30 * 60;
const MAX_NAME = 60;

const now = () => Math.floor(Date.now() / 1000);

function boxName(value: unknown) {
  return typeof value === "string" && value.trim() && value.trim().length <= MAX_NAME
    ? value.trim()
    : null;
}

/** A new box's name, or the box to re-pair (it keeps its name). */
type PairingInput = { name: string; boxId?: undefined } | { boxId: string; name?: undefined };
const pairingValidator = validator("json", (v, c) => {
  if (typeof v?.boxId === "string") return { boxId: v.boxId } as PairingInput;
  const name = boxName(v?.name);
  if (!name) return c.json({ error: `Give the box a name (up to ${MAX_NAME} characters).` }, 400);
  return { name } as PairingInput;
});

/** A new name, or `main: true` to make it the team's main box. */
type ChangeInput = { name?: string; main?: true };
const changeValidator = validator("json", (v, c) => {
  const out: ChangeInput = {};
  if (v?.name !== undefined) {
    const name = boxName(v.name);
    if (!name) return c.json({ error: `A name is 1 to ${MAX_NAME} characters.` }, 400);
    out.name = name;
  }
  if (v?.main !== undefined) {
    if (v.main !== true) return c.json({ error: "A box can only be made the main box." }, 400);
    out.main = true;
  }
  if (!out.name && !out.main) return c.json({ error: "Nothing to change." }, 400);
  return out;
});

/**
 * The team's boxes (admins only, never from a kiosk): list them, make pairing codes, rename,
 * choose the main box, remove one, and check one live over its link. The main box runs Edge's
 * built-in features until apps run their own services (docs/roadmap/edge.md, E.5).
 */
export const boxesRouter = new Hono<AppEnv>()
  .get("/", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const [boxes, settings, release] = await Promise.all([
      teamBoxes(db, teamId),
      getSettings(db, teamId),
      latestRelease(c.env.RELEASES),
    ]);
    const links = await Promise.all(boxes.map((b) => linkStatus(c.env, b.id).catch(() => null)));
    return c.json({
      now: now(),
      /** Latest network settings version; the main box is up to date when it has applied it. */
      stateVersion: settings.stateVersion,
      /** The newest agent a box can update to (null until one is published). */
      latestVersion: release?.version ?? null,
      boxes: boxes.map((b, i) => ({
        id: b.id,
        name: b.name,
        main: b.main === 1,
        keyHint: b.keyHint,
        pairedByName: b.pairedByName,
        pairedAt: b.pairedAt,
        connected: links[i]?.connected ?? false,
        connectedAt: links[i]?.connectedAt ?? null,
        agentVersion: b.agentVersion,
        agentStartedAt: b.agentStartedAt,
        lastSeenAt: b.lastSeenAt,
        appliedStateVersion: b.appliedStateVersion,
        publicIp: b.publicIp,
        publicIpSince: b.publicIpSince,
        timeZone: b.timeZone,
        hardware: parseHardware(b.hardware),
        hardwareAt: b.hardwareAt,
      })),
    });
  })
  // A code the box trades for its key (routes/pair.ts). With `boxId`, the box is re-paired: it
  // keeps its name and gets a new key, and its old key stops working once the code is used.
  .post("/pairing-codes", requireAdmin, pairingValidator, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const { boxId, name } = c.req.valid("json");
    const box = boxId ? await teamBox(db, teamId, boxId) : undefined;
    if (boxId && !box) return c.json({ error: "Box not found." }, 404);
    if (!box && !name) return c.json({ error: "Give the box a name." }, 400);
    const code = newPairingCode();
    const createdAt = now();
    const expiresAt = createdAt + PAIRING_CODE_SECONDS;
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    const boxNameToUse = box?.name ?? name ?? "";
    const [made] = await db.batch([
      db
        .insert(edgePairingCodes)
        .values(
          withTeam(teamId, {
            codeHash: await sha256(normalizeCode(code)),
            boxId: box?.id ?? null,
            name: boxNameToUse,
            createdBy: user.id,
            createdByName: user.displayName,
            createdAt,
            expiresAt,
          }),
        )
        .returning({ id: edgePairingCodes.id }),
      writeAudit(db, teamId, user, "box.pairing-code.create", {
        name: boxNameToUse,
        repair: Boolean(box),
      }),
    ]);
    return c.json({ id: made[0].id, code, expiresAt, name: boxNameToUse }, 201);
  })
  // Whether a code has been used yet, and by which box: the Add a box page waits on it.
  .get("/pairing-codes/:id", requireAdmin, async (c) => {
    const row = await createEdgeDb(c.env.EDGE_DB)
      .select()
      .from(edgePairingCodes)
      .where(
        inTeam(
          edgePairingCodes,
          c.get("teamId"),
          eq(edgePairingCodes.id, Number(c.req.param("id"))),
        ),
      )
      .get();
    if (!row) return c.json({ error: "Pairing code not found." }, 404);
    return c.json({
      used: row.usedAt !== null,
      boxId: row.usedAt !== null ? row.boxId : null,
      expiresAt: row.expiresAt,
      now: now(),
    });
  })
  .patch("/:id", requireAdmin, changeValidator, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const { name, main } = c.req.valid("json");
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    const becomesMain = main && box.main !== 1;
    if (!name && !becomesMain) return c.json({ ok: true });
    const change = db
      .update(edgeBoxes)
      .set({ ...(name ? { name } : {}), ...(becomesMain ? { main: 1 } : {}) })
      .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, box.id)));
    const audit = writeAudit(db, teamId, user, becomesMain ? "box.main" : "box.rename", {
      box: box.name,
      ...(name ? { name } : {}),
    });
    const oldMain = becomesMain ? await mainBox(db, teamId) : undefined;
    if (becomesMain) {
      // One main box per team: the old one first (a unique index allows only one).
      const unsetMain = db
        .update(edgeBoxes)
        .set({ main: 0 })
        .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.main, 1)));
      await db.batch([unsetMain, change, audit]);
    } else {
      await db.batch([change, audit]);
    }
    if (becomesMain) {
      await logTeamChange(c.env, teamId, {
        userId: user.id,
        app: "edge",
        what: `${name ?? box.name} is now the main edge box`,
        changed: ["Main box"],
      });
      // The services move now, not at the boxes' next check: the old main box stops them, and the
      // new one starts them and takes the network settings.
      if (oldMain) {
        c.executionCtx.waitUntil(
          boxFetch(c.env, oldMain.id, "/sync", { method: "POST", timeoutMs: 5000 }).catch(
            () => undefined,
          ),
        );
      }
      c.executionCtx.waitUntil(pokeAgent(c.env, teamId));
    }
    return c.json({ ok: true });
  })
  .delete("/:id", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    await db.batch([
      db.delete(edgeBoxes).where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, box.id))),
      // Its unused re-pairing codes would otherwise bring it back.
      db
        .delete(edgePairingCodes)
        .where(inTeam(edgePairingCodes, teamId, eq(edgePairingCodes.boxId, box.id))),
      writeAudit(db, teamId, user, "box.remove", { box: box.name, keyHint: box.keyHint }),
    ]);
    await logTeamChange(c.env, teamId, {
      userId: user.id,
      app: "edge",
      what: `Removed the edge box ${box.name} (its key stopped working)`,
      changed: ["Boxes"],
    });
    c.executionCtx.waitUntil(disconnectBox(c.env, box.id).catch(() => undefined));
    return c.json({ ok: true });
  })
  // Live check of a box's link. Can take a few seconds when it's connected but not answering.
  .get("/:id/connection", requireAdmin, async (c) => {
    const box = await teamBox(createEdgeDb(c.env.EDGE_DB), c.get("teamId"), c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const result = await probeLink(c.env, box.id);
    return c.json({ ...result, checkedAt: now() });
  })
  // Update a box to the latest agent: the box downloads it and restarts on it (its
  // core/update.ts), so this only starts it; GET says how it's going.
  .post("/:id/update", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    try {
      const res = await boxFetch(c.env, box.id, "/update", { method: "POST", timeoutMs: 8_000 });
      if (res.status === 404) return c.json({ error: TOO_OLD_TO_UPDATE }, 409);
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok)
        return c.json({ error: body.error ?? `The box answered HTTP ${res.status}.` }, 409);
    } catch (err) {
      if (err instanceof AgentError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    await writeAudit(
      db,
      teamId,
      { id: c.get("userId"), displayName: c.get("userDisplayName") },
      "box.update",
      { box: box.name, from: box.agentVersion },
    ).run();
    return c.json({ ok: true }, 202);
  })
  .get("/:id/update", requireAdmin, async (c) => {
    const box = await teamBox(createEdgeDb(c.env.EDGE_DB), c.get("teamId"), c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    try {
      const res = await boxFetch(c.env, box.id, "/update", { timeoutMs: 8_000 });
      if (res.status === 404) return c.json({ error: TOO_OLD_TO_UPDATE }, 409);
      if (!res.ok) return c.json({ error: `The box answered HTTP ${res.status}.` }, 502);
      return c.json((await res.json()) as UpdateAnswer);
    } catch (err) {
      if (err instanceof AgentError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  })
  // The services running on a box, asked live (an agent from before services has none).
  .get("/:id/services", requireAdmin, async (c) => {
    const box = await teamBox(createEdgeDb(c.env.EDGE_DB), c.get("teamId"), c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    try {
      const res = await boxFetch(c.env, box.id, "/health", { timeoutMs: 8_000 });
      if (!res.ok) return c.json({ error: `The box answered HTTP ${res.status}.` }, 502);
      const health = (await res.json()) as { services?: ServiceRow[] };
      return c.json({
        builtIn: !Array.isArray(health.services),
        services: (health.services ?? []).map((s) => ({
          name: s.name,
          version: s.version,
          running: s.running,
          startedAt: s.startedAt,
          restarts: s.restarts,
          error: s.error,
        })),
      });
    } catch (err) {
      if (err instanceof AgentError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  })
  // A box's LAN and WAN addresses, asked live over its link.
  .get("/:id/interfaces", requireAdmin, async (c) => {
    const box = await teamBox(createEdgeDb(c.env.EDGE_DB), c.get("teamId"), c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    try {
      const res = await boxFetch(c.env, box.id, "/network/interfaces", { timeoutMs: 8_000 });
      if (res.status === 404) return c.json({ error: AGENT_TOO_OLD }, 502);
      if (!res.ok) return c.json({ error: `The edge box returned HTTP ${res.status}.` }, 502);
      return c.json((await res.json()) as InterfacesResponse);
    } catch (err) {
      if (err instanceof AgentError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });
