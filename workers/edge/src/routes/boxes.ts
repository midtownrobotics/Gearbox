// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, logTeamChange, requireAdmin, withTeam } from "@g3/auth";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { createEdgeDb } from "../db";
import { edgeBoxDisplays, edgeBoxes, edgePairingCodes, edgeServiceBoxes } from "../db/schema";
import {
  AGENT_TOO_OLD,
  AgentError,
  boxFetch,
  disconnectBox,
  linkStatus,
  probeLink,
} from "../lib/agent";
import { writeAudit } from "../lib/audit";
import { newPairingCode, normalizeCode, sha256, teamBox, teamBoxes } from "../lib/box-key";
import { SESSIONS_NOT_ENDED, endDisplaySessions } from "../lib/display-sign-in";
import { boxDisplays } from "../lib/displays";
import type { InterfacesResponse } from "../lib/interface-types";
import { latestRelease } from "../lib/releases";
import { SERVICES, pokeBoxes } from "../lib/services";
import { externalTeamServices } from "../lib/team-services";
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
  /** Its display outputs (E.12), connected or not. */
  displays?: { output: string; connected: boolean; monitor: string | null; mode: string | null }[];
  /** Its touchscreens, by name. */
  touchscreens?: string[];
  /** Whether someone's desktop is running on it (its displays are then the desktop's). */
  desktop?: boolean;
}

export function parseHardware(raw: string | null): HardwareReport | null {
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

/** Why a box said no: its own message when it gave one, else its status. */
async function boxError(res: Response) {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error ?? `The edge box returned HTTP ${res.status}.`;
}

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

/** A box's new name. */
type ChangeInput = { name: string };
const changeValidator = validator("json", (v, c) => {
  const name = boxName(v?.name);
  if (!name) return c.json({ error: `A name is 1 to ${MAX_NAME} characters.` }, 400);
  return { name } as ChangeInput;
});

/**
 * The team's boxes (admins only, never from a kiosk): list them with the services each runs, make
 * pairing codes, rename, remove one, and check one live over its link. Which boxes run a service is
 * chosen on the service's own page (routes/services.ts).
 */
export const boxesRouter = new Hono<AppEnv>()
  .get("/", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const [boxes, release, assigned] = await Promise.all([
      teamBoxes(db, teamId),
      latestRelease(c.env.RELEASES),
      db
        .select({ service: edgeServiceBoxes.service, boxId: edgeServiceBoxes.boxId })
        .from(edgeServiceBoxes)
        .where(inTeam(edgeServiceBoxes, teamId))
        .all(),
    ]);
    const links = await Promise.all(boxes.map((b) => linkStatus(c.env, b.id).catch(() => null)));
    // External apps' services by id, for their labels (only when a box runs one).
    const external = assigned.some((a) => a.service.startsWith("external:"))
      ? new Map((await externalTeamServices(c.env, teamId)).map((s) => [s.id, s]))
      : new Map();
    return c.json({
      now: now(),
      /** The newest agent a box can update to (null until one is published). */
      latestVersion: release?.version ?? null,
      boxes: boxes.map((b, i) => ({
        id: b.id,
        name: b.name,
        /** The services it runs, by id (`edge:network`), with their labels. */
        services: assigned
          .filter((a) => a.boxId === b.id)
          .map((a) => ({
            id: a.service,
            label:
              SERVICES.get(a.service)?.label ??
              (external.get(a.service)
                ? `${external.get(a.service)?.appName}: ${external.get(a.service)?.label}`
                : a.service),
          })),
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
    const { name } = c.req.valid("json");
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    await db.batch([
      db
        .update(edgeBoxes)
        .set({ name })
        .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, box.id))),
      writeAudit(db, teamId, user, "box.rename", { box: box.name, name }),
    ]);
    // Its status screen shows its name.
    await pokeBoxes(c.env, [box.id]);
    return c.json({ ok: true });
  })
  .delete("/:id", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    // Its displays' sessions end first: a removed box's screen mustn't stay signed in.
    const signedIn = (await boxDisplays(db, teamId, box.id))
      .filter((d) => d.signInToken)
      .map((d) => d.output);
    if (signedIn.length && !(await endDisplaySessions(c.env, teamId, box.id, signedIn))) {
      return c.json({ error: SESSIONS_NOT_ENDED }, 503);
    }
    await db.batch([
      db.delete(edgeBoxes).where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, box.id))),
      db
        .delete(edgeBoxDisplays)
        .where(inTeam(edgeBoxDisplays, teamId, eq(edgeBoxDisplays.boxId, box.id))),
      // The services it ran stop with it (a service on one box has none until another is chosen).
      db
        .delete(edgeServiceBoxes)
        .where(inTeam(edgeServiceBoxes, teamId, eq(edgeServiceBoxes.boxId, box.id))),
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
      if (!res.ok) return c.json({ error: await boxError(res) }, 502);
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
      if (!res.ok) return c.json({ error: await boxError(res) }, 502);
      const health = (await res.json()) as { services?: ServiceRow[] };
      const rows = health.services ?? [];
      // The box knows each service by its bundle's name (an external app's is `x-` and a hash):
      // what each one is, for the page.
      const known = new Map<string, { label: string; appName: string }>(
        [...SERVICES.values()].map((s) => [s.bundle, { label: s.label, appName: s.appName }]),
      );
      if (rows.some((s) => !known.has(s.name))) {
        for (const s of await externalTeamServices(c.env, c.get("teamId"))) {
          known.set(s.bundle, { label: s.label, appName: s.appName });
        }
      }
      return c.json({
        builtIn: !Array.isArray(health.services),
        services: rows.map((s) => ({
          name: s.name,
          label: known.get(s.name)?.label ?? null,
          appName: known.get(s.name)?.appName ?? null,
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
  // A box's own addresses, every port, asked live over its link. An agent from before services
  // only has its Network service's (its shop network and internet ports).
  .get("/:id/interfaces", requireAdmin, async (c) => {
    const box = await teamBox(createEdgeDb(c.env.EDGE_DB), c.get("teamId"), c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    try {
      let res = await boxFetch(c.env, box.id, "/interfaces", { timeoutMs: 8_000 });
      if (res.status === 404) {
        res = await boxFetch(c.env, box.id, "/network/interfaces", { timeoutMs: 8_000 });
      }
      if (res.status === 404) return c.json({ error: AGENT_TOO_OLD }, 502);
      if (!res.ok) return c.json({ error: await boxError(res) }, 502);
      return c.json((await res.json()) as InterfacesResponse);
    } catch (err) {
      if (err instanceof AgentError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });
