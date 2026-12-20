// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, requireAdmin, teamHasApp, withTeam } from "@g3/auth";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { createEdgeDb } from "../db";
import { edgeBoxDisplays } from "../db/schema";
import { AgentError, boxFetch } from "../lib/agent";
import { writeAudit } from "../lib/audit";
import { teamBox } from "../lib/box-key";
import {
  CODE_TTL,
  SESSIONS_NOT_ENDED,
  displaySessionState,
  displaySignedOut,
  endDisplaySessions,
  newSignInToken,
  sameToken,
  withoutSignInToken,
} from "../lib/display-sign-in";
import {
  type CatalogScreen,
  ROTATIONS,
  URL_SCREEN,
  agentDisplay,
  boxDisplays,
  displayUrl,
  isOutputName,
  teamScreens,
  touchscreenName,
} from "../lib/displays";
import { pokeBoxes } from "../lib/services";
import { requireAgentKey } from "../middleware/auth";
import type { AppEnv } from "../types";
import { type HardwareReport, parseHardware } from "./boxes";
import { missingNeeds } from "./services";

// What a box's displays show (docs/roadmap/edge.md, E.12): chosen per display on the box's page in
// Portal (admins only), and asked for by the box's agent (devices/edge-agent/src/core/display.ts).

type DisplayInput = {
  screen: string;
  url: string | null;
  rotation: number;
  touchscreen: string | null;
};

const displayValidator = validator("json", (v, c) => {
  // Whether it's one of the team's screens is checked with the team's list (teamScreens).
  const screen = typeof v?.screen === "string" && v.screen.length <= 200 ? v.screen : null;
  if (!screen) return c.json({ error: "Choose a screen." }, 400);
  const url = screen === URL_SCREEN ? displayUrl(v?.url) : null;
  if (screen === URL_SCREEN && !url) {
    return c.json({ error: "Enter a web address that starts with https:// or http://." }, 400);
  }
  const rotation = v?.rotation ?? 0;
  if (!ROTATIONS.includes(rotation)) {
    return c.json({ error: "Turn it 0, 90, 180 or 270 degrees." }, 400);
  }
  const touchscreen = touchscreenName(v?.touchscreen);
  if (touchscreen === undefined) return c.json({ error: "That isn't a touchscreen's name." }, 400);
  return { screen, url, rotation, touchscreen } as DisplayInput;
});

const now = () => Math.floor(Date.now() / 1000);

/**
 * Whether a screen can show on a box: a service's screen only where its service can run (what the
 * box lacks, from its hardware report; a box that hasn't said is given the benefit of the doubt).
 */
const canShow = (screen: CatalogScreen, hardware: HardwareReport | null) =>
  !screen.service || !missingNeeds(screen.service.needs, hardware)?.length;

/** A display's state as its box says it (devices/edge-agent/src/core/display-status.ts). */
type DisplayState = "showing" | "starting" | "waiting" | "problem";
const STATES: DisplayState[] = ["showing", "starting", "waiting", "problem"];
type BoxDisplays = {
  mode: "console" | "desktop" | "off";
  note: string | null;
  outputs: {
    output: string;
    screen: string;
    url: string | null;
    state: DisplayState;
    message: string | null;
  }[];
};

export const displaysRouter = new Hono<AppEnv>()
  // The box's displays (from its hardware report, and any chosen before), its touchscreens, the
  // screens there are and what each display shows.
  .get("/:id/displays", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const hardware = parseHardware(box.hardware);
    const [chosen, screens] = await Promise.all([
      boxDisplays(db, teamId, box.id),
      teamScreens(c.env, teamId),
    ]);
    // A display that signs in and was signed out: why (its admin is no longer one), from ID.
    const signedOut = new Map(
      await Promise.all(
        chosen
          .filter((d) => d.signInToken)
          .map(
            async (d) =>
              [d.output, await displaySignedOut(c.env, teamId, box.id, d.output)] as const,
          ),
      ),
    );
    const reported = hardware?.displays ?? [];
    const outputs = [
      ...reported,
      ...chosen
        .filter((d) => !reported.some((r) => r.output === d.output))
        .map((d) => ({ output: d.output, connected: false, monitor: null, mode: null })),
    ];
    return c.json({
      /** Whether the box has said what displays it has. */
      reported: Boolean(hardware && Array.isArray(hardware.displays)),
      desktop: hardware?.desktop ?? false,
      outputs,
      touchscreens: hardware?.touchscreens ?? [],
      // A screen whose service can't run on this box isn't offered, unless a display shows it.
      screens: [...screens.values()]
        .filter((s) => canShow(s, hardware) || chosen.some((d) => d.screen === s.id))
        .map((s) => ({
          id: s.id,
          app: s.app,
          appName: s.appName,
          label: s.label,
          summary: s.summary,
          input: s.input,
          /** A service's screen: the service, which must run on this box to show it. */
          service: s.service?.label ?? null,
          needsUrl: s.id === URL_SCREEN,
          /** Signed in as the admin who chooses it, only to read (lib/display-sign-in.ts). */
          signsIn: s.session === "display",
        })),
      displays: chosen.map((d) => ({
        output: d.output,
        screen: d.screen,
        url: d.url,
        rotation: d.rotation,
        touchscreen: d.touchscreen,
        assignedByName: d.assignedByName,
        assignedAt: d.assignedAt,
        /** Signed out, and why: its admin is no longer an active admin. Saving it signs it in again. */
        signedOut: signedOut.get(d.output) ?? null,
      })),
    });
  })
  .put("/:id/displays/:output", requireAdmin, displayValidator, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const output = c.req.param("output");
    if (!isOutputName(output))
      return c.json({ error: "That isn't one of the box's displays." }, 400);
    const input = c.req.valid("json");
    const screen = (await teamScreens(c.env, teamId)).get(input.screen);
    if (!screen) return c.json({ error: "Choose a screen." }, 400);
    const shown = (await boxDisplays(db, teamId, box.id)).find((d) => d.output === output);
    if (shown?.screen !== screen.id && !canShow(screen, parseHardware(box.hardware))) {
      return c.json({ error: `${screen.service?.label} can't run on this box.` }, 400);
    }
    // Its old sessions end first, so it never stays signed in to a screen it no longer shows.
    if (shown?.signInToken && !(await endDisplaySessions(c.env, teamId, box.id, [output]))) {
      return c.json({ error: SESSIONS_NOT_ENDED }, 503);
    }
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    const values = {
      screen: input.screen,
      url: input.url,
      rotation: input.rotation,
      touchscreen: input.touchscreen,
      // A new code each save: the display signs in again, vouched for by this admin.
      signInToken: screen.session === "display" ? newSignInToken() : null,
      signInCodeExpiresAt: screen.session === "display" ? now() + CODE_TTL : null,
      signInCodeUsedAt: null,
      assignedBy: user.id,
      assignedByName: user.displayName,
      assignedAt: now(),
    };
    await db.batch([
      db
        .insert(edgeBoxDisplays)
        .values(withTeam(teamId, { boxId: box.id, output, ...values }))
        .onConflictDoUpdate({
          target: [edgeBoxDisplays.teamId, edgeBoxDisplays.boxId, edgeBoxDisplays.output],
          set: values,
        }),
      writeAudit(db, teamId, user, "box.display.set", {
        box: box.name,
        output,
        screen: input.screen,
      }),
    ]);
    c.executionCtx.waitUntil(pokeBoxes(c.env, [box.id]));
    return c.json({ ok: true });
  })
  // How each display is doing, asked live: showing, still setting up, waiting for something on
  // the box, or a problem in words (devices/edge-agent/src/core/display-status.ts).
  .get("/:id/displays/status", requireAdmin, async (c) => {
    const box = await teamBox(createEdgeDb(c.env.EDGE_DB), c.get("teamId"), c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const offline = { connected: false, supported: true, mode: null, note: null, outputs: [] };
    try {
      const res = await boxFetch(c.env, box.id, "/health", { timeoutMs: 8_000 });
      if (!res.ok) return c.json(offline);
      const health = (await res.json()) as { displays?: Partial<BoxDisplays> | null };
      const d = health.displays;
      if (!d || !Array.isArray(d.outputs)) {
        return c.json({ ...offline, connected: true, supported: false });
      }
      return c.json({
        connected: true,
        supported: true,
        mode: d.mode ?? null,
        note: d.note ?? null,
        outputs: d.outputs.map((o) => ({
          output: String(o.output),
          screen: String(o.screen),
          url: typeof o.url === "string" ? withoutSignInToken(o.url) : null,
          state: STATES.includes(o.state) ? o.state : "problem",
          message: typeof o.message === "string" ? o.message.slice(0, 300) : null,
        })),
      });
    } catch (err) {
      if (err instanceof AgentError) return c.json(offline);
      throw err;
    }
  })
  // Back to the box's own console.
  .delete("/:id/displays/:output", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const box = await teamBox(db, teamId, c.req.param("id"));
    if (!box) return c.json({ error: "Box not found." }, 404);
    const output = c.req.param("output");
    const shown = (await boxDisplays(db, teamId, box.id)).find((d) => d.output === output);
    if (shown?.signInToken && !(await endDisplaySessions(c.env, teamId, box.id, [output]))) {
      return c.json({ error: SESSIONS_NOT_ENDED }, 503);
    }
    const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
    await db.batch([
      db
        .delete(edgeBoxDisplays)
        .where(
          inTeam(
            edgeBoxDisplays,
            teamId,
            and(eq(edgeBoxDisplays.boxId, box.id), eq(edgeBoxDisplays.output, output)),
          ),
        ),
      writeAudit(db, teamId, user, "box.display.clear", { box: box.name, output }),
    ]);
    c.executionCtx.waitUntil(pokeBoxes(c.env, [box.id]));
    return c.json({ ok: true });
  });

type DisplayRow = Awaited<ReturnType<typeof boxDisplays>>[number];

/** Whether a display's code can still sign it in: unused and not out of date. */
const codeUsable = (row: DisplayRow) =>
  row.signInToken !== null &&
  row.signInCodeUsedAt === null &&
  row.signInCodeExpiresAt !== null &&
  row.signInCodeExpiresAt > now();

/**
 * A new code for each display that signs in and has none it can use, unless it's still signed in
 * (it keeps its address, so its browser isn't started again), ID signed it out (its admin is no
 * longer one: a new code would only be refused again, until the screen is saved), or ID can't say.
 */
async function freshCodes(
  c: { env: AppEnv["Bindings"] },
  teamId: string,
  rows: DisplayRow[],
  screens: ReadonlyMap<string, CatalogScreen>,
): Promise<DisplayRow[]> {
  const db = createEdgeDb(c.env.EDGE_DB);
  return Promise.all(
    rows.map(async (row) => {
      if (screens.get(row.screen)?.session !== "display" || codeUsable(row)) return row;
      const state = await displaySessionState(c.env, teamId, row.boxId, row.output);
      if (!state || state.live || state.signedOut) return row;
      const fresh = {
        signInToken: newSignInToken(),
        signInCodeExpiresAt: now() + CODE_TTL,
        signInCodeUsedAt: null,
      };
      // Only over the code it had: two asks at once make one code.
      const [updated] = await db
        .update(edgeBoxDisplays)
        .set(fresh)
        .where(
          inTeam(
            edgeBoxDisplays,
            teamId,
            and(
              eq(edgeBoxDisplays.boxId, row.boxId),
              eq(edgeBoxDisplays.output, row.output),
              row.signInToken === null
                ? isNull(edgeBoxDisplays.signInToken)
                : eq(edgeBoxDisplays.signInToken, row.signInToken),
            ),
          ),
        )
        .returning();
      return updated ?? row;
    }),
  );
}

/**
 * What the box's displays show, for its agent (its key): each display's page, ready to draw. An
 * app's screen is left out while the team has the app off.
 */
export const agentDisplaysRouter = new Hono<AppEnv>().get("/", requireAgentKey, async (c) => {
  const teamId = c.get("teamId");
  const db = createEdgeDb(c.env.EDGE_DB);
  const [rows, screens, box] = await Promise.all([
    boxDisplays(db, teamId, c.get("boxId")),
    teamScreens(c.env, teamId),
    teamBox(db, teamId, c.get("boxId")),
  ]);
  // An external app's screens are only listed while it's the team's (teamScreens).
  const apps = [
    ...new Set(
      rows
        .map((r) => screens.get(r.screen)?.app)
        .filter((a) => a && a !== "edge" && !a.startsWith("external:")),
    ),
  ] as string[];
  const off = new Set(
    (
      await Promise.all(
        apps.map(async (app) => ((await teamHasApp(c.env, teamId, app)) === false ? app : null)),
      )
    ).filter((app): app is string => app !== null),
  );
  const shown = rows.filter((r) => !off.has(screens.get(r.screen)?.app ?? ""));
  const displays = (await freshCodes(c, teamId, shown, screens))
    .map((r) => agentDisplay(c.env, teamId, r, screens))
    .filter((d) => d !== null);
  // Its name, for its status screen.
  return c.json({ displays, box: { name: box?.name ?? null } });
});

/**
 * ID asking whether a display may sign in (workers/g3id/src/routes/auth/display.ts): its code,
 * unused and not too old, for a screen that signs in, of an app the team has on. Uses the code up
 * and answers the admin who vouches for it, what it opens, which other apps its page reads from
 * and its name.
 */
export const displaySignInRouter = new Hono<AppEnv>().post(
  "/teams/:teamId/displays/sign-in",
  async (c) => {
    const teamId = c.req.param("teamId");
    const body = (await c.req.json().catch(() => null)) as {
      boxId?: unknown;
      output?: unknown;
      code?: unknown;
    } | null;
    // Why, for the page the display shows instead: its address is out of date (a code that's
    // spent or too old, a screen that no longer signs in), or the screen's app is switched off.
    const refused = (reason: "address" | "app_off" = "address", app?: string) =>
      c.json({ error: "This display can't sign in.", reason, ...(app ? { app } : {}) }, 403);
    if (
      typeof body?.boxId !== "string" ||
      typeof body.output !== "string" ||
      typeof body.code !== "string"
    ) {
      return refused();
    }
    const db = createEdgeDb(c.env.EDGE_DB);
    const row = (await boxDisplays(db, teamId, body.boxId)).find((d) => d.output === body.output);
    if (!row?.signInToken || !sameToken(row.signInToken, body.code)) return refused();
    if (!codeUsable(row)) {
      // Its own code, but spent or too old: its box gets a new one now rather than in 10 minutes.
      c.executionCtx.waitUntil(pokeBoxes(c.env, [row.boxId]));
      return refused();
    }
    const screen = (await teamScreens(c.env, teamId)).get(row.screen);
    if (screen?.session !== "display" || screen.source.kind !== "page") return refused();
    if ((await teamHasApp(c.env, teamId, screen.app)) === false) {
      return refused("app_off", screen.appName);
    }
    // Used up by this try, whatever ID makes of it: only one try gets it.
    const [used] = await db
      .update(edgeBoxDisplays)
      .set({ signInCodeUsedAt: now() })
      .where(
        inTeam(
          edgeBoxDisplays,
          teamId,
          and(
            eq(edgeBoxDisplays.boxId, row.boxId),
            eq(edgeBoxDisplays.output, row.output),
            eq(edgeBoxDisplays.signInToken, row.signInToken),
            isNull(edgeBoxDisplays.signInCodeUsedAt),
          ),
        ),
      )
      .returning({ output: edgeBoxDisplays.output });
    if (!used) return refused();
    const box = await teamBox(db, teamId, row.boxId);
    return c.json({
      userId: row.assignedBy,
      app: screen.app,
      path: screen.source.path,
      reads: screen.reads ?? [],
      name: `${box?.name ?? "Edge box"} display (${row.output})`,
    });
  },
);
