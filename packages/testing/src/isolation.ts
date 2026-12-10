// SPDX-License-Identifier: AGPL-3.0-only
import { externalAppLabel, platformHost } from "@g3/site-config";
import { type TeamUsers, type TestUser, asUser, newTeamId, teamUsers } from "./users";
import { call } from "./worker";

// The two-team isolation test every app must pass (roadmap Phase 3, and every variant in Phase 6).
// Two teams get their own data; then every route the app has is called as team A's users, with
// team B's ids in the path. It fails if any answer contains something only B has, or if B's rows
// are any different afterward. It also calls every GET route with team A's own ids and fails if
// A's rows change: a browser sends no Origin on a link or an image, so the gateway can't tell
// which page a GET came from, and a GET that changed anything could be set off from any site.
// Last, every route is called as A's admin from a page on A's own external app's host
// (docs/roadmap/connections.md) and fails if it answers what a signed-out visitor couldn't get.

export type Seeded = {
  /**
   * Values for route parameters: by name (`{ userId: "…" }`), or from the route's path and the
   * name, for an app whose routes share a name (`/trees/:id` and `/skills/:id`).
   */
  params: Record<string, string> | ((path: string, name: string) => string | undefined);
  /** Strings that appear only in this team's data (names made for the test). */
  markers: string[];
  /** Anything else the bodies need (the team's ids). */
  data?: Record<string, unknown>;
};

export type IsolationSpec = {
  /** The app's Hono app (its `routes`, as Hono lists them). */
  app: { routes: { method: string; path: string }[] };
  /** Gives a team its data, through the app's own routes or its database. */
  seed(team: TeamUsers): Promise<Seeded>;
  /** Everything the team has, to compare before and after (rows from its tables). */
  snapshot(teamId: string): Promise<unknown>;
  /** Request bodies by route ("POST /trees"), made from team B's data; `{}` otherwise. */
  bodies?: (b: Seeded) => Record<string, unknown>;
  /** Routes that can't be called this way ("GET /health"), each with the reason in a comment. */
  skip?: string[];
  /**
   * GET routes allowed to change the team's rows, each with the reason in a comment (only a write
   * nobody could use against a member, like a default saved on first read).
   */
  writesOnGet?: string[];
  /** Team A's users to call as (default: admin, mentor, student, kiosk admin). */
  callers?: (team: TeamUsers) => TestUser[];
};

export type IsolationResult = {
  /** Requests made: routes × callers. */
  requests: number;
  /** What went wrong, one line each; empty when the app keeps teams apart. */
  problems: string[];
};

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/** Every route of the app, once each ("GET /trees/:id"). */
export function routesOf(app: IsolationSpec["app"]) {
  const seen = new Set<string>();
  const routes: { method: string; path: string }[] = [];
  for (const { method, path } of app.routes) {
    if (!METHODS.has(method) || path.includes("*")) continue;
    // Only other workers reach /internal (the gateway never answers it): checkTeamDeletion tests it.
    if (path === "/internal" || path.startsWith("/internal/")) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ method, path });
  }
  return routes;
}

/** Fills `:name` parameters from the team's values (and "1" for any it hasn't got). */
function fill(path: string, params: Seeded["params"]) {
  const value = (name: string) =>
    (typeof params === "function" ? params(path, name) : params[name]) ?? "1";
  return path.replace(/:(\w+)(\{[^}]*\})?/g, (_, name: string) => encodeURIComponent(value(name)));
}

export async function checkIsolation(spec: IsolationSpec): Promise<IsolationResult> {
  const a = teamUsers(newTeamId());
  const b = teamUsers(newTeamId());
  const seededA = await spec.seed(a);
  const seededB = await spec.seed(b);
  const before = JSON.stringify(await spec.snapshot(b.teamId));

  const callers = spec.callers?.(a) ?? [a.admin, a.mentor, a.student, a.kioskAdmin];
  const skip = new Set(spec.skip ?? []);
  const writesOnGet = new Set(spec.writesOnGet ?? []);
  const bodies = spec.bodies?.(seededB) ?? {};
  const problems: string[] = [];
  let requests = 0;

  // GETs change nothing, even on the team's own data.
  let ownBefore = JSON.stringify(await spec.snapshot(a.teamId));
  for (const route of routesOf(spec.app)) {
    const key = `${route.method} ${route.path}`;
    if (route.method !== "GET" || skip.has(key)) continue;
    const path = fill(route.path, seededA.params);
    for (const caller of callers) {
      requests++;
      const res = await call(path, asUser(caller, { method: "GET" }));
      await res.body?.cancel();
      const after = JSON.stringify(await spec.snapshot(a.teamId));
      if (after !== ownBefore && !writesOnGet.has(key)) {
        problems.push(`${key} as ${caller.id} (${res.status}) changed team A's data`);
      }
      ownBefore = after;
    }
  }

  for (const route of routesOf(spec.app)) {
    const key = `${route.method} ${route.path}`;
    if (skip.has(key)) continue;
    const path = fill(route.path, seededB.params);
    const body = route.method === "GET" ? undefined : (bodies[key] ?? {});
    for (const caller of callers) {
      requests++;
      const res = await call(path, asUser(caller, { method: route.method, body }));
      const text = await res.text();
      for (const marker of seededB.markers) {
        if (text.includes(marker)) {
          problems.push(`${key} as ${caller.id} (${res.status}) shows team B's "${marker}"`);
        }
      }
      if (JSON.stringify(await spec.snapshot(b.teamId)) !== before) {
        problems.push(`${key} as ${caller.id} (${res.status}) changed team B's data`);
        return { requests, problems };
      }
    }
  }
  problems.push(...(await checkExternalOrigin(spec, a, seededA, skip)));
  requests += 2 * routesOf(spec.app).filter((r) => !skip.has(`${r.method} ${r.path}`)).length;
  return { requests, problems };
}

/**
 * A page on an external app's host (`<app>-external-<team>`) shares the platform's domain, but
 * gets nothing with a member's session that a signed-out visitor couldn't: each route, called as
 * the team's admin from there, mustn't succeed where a request with no session fails.
 */
async function checkExternalOrigin(
  spec: IsolationSpec,
  team: TeamUsers,
  seeded: Seeded,
  skip: Set<string>,
): Promise<string[]> {
  const origin = `https://${platformHost(externalAppLabel(team.teamId, "probe"))}`;
  const bodies = spec.bodies?.(seeded) ?? {};
  const problems: string[] = [];
  for (const route of routesOf(spec.app)) {
    const key = `${route.method} ${route.path}`;
    if (skip.has(key)) continue;
    const path = fill(route.path, seeded.params);
    const body = route.method === "GET" ? undefined : (bodies[key] ?? {});
    const signedOut = await call(path, {
      method: route.method,
      headers: {
        "X-Team-Id": team.teamId,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    await signedOut.body?.cancel();
    const fromApp = await call(
      path,
      asUser(team.admin, { method: route.method, body, headers: { Origin: origin } }),
    );
    await fromApp.body?.cancel();
    if (fromApp.ok && !signedOut.ok) {
      problems.push(
        `${key} from an external app's page (${fromApp.status}) answered what a signed-out visitor can't (${signedOut.status})`,
      );
    }
  }
  return problems;
}

export type DeletionSpec = Pick<IsolationSpec, "seed" | "snapshot"> & {
  /** Calls the app as the platform does when an operator deletes the team. */
  remove(teamId: string): Promise<Response>;
  /** What's left of a deleted team that's fine (its snapshot after), as a predicate. */
  isEmpty?: (snapshot: unknown) => boolean;
};

/** Every value in a snapshot is an empty list (or an object of them). */
export function emptySnapshot(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (value && typeof value === "object") return Object.values(value).every(emptySnapshot);
  return true;
}

/**
 * Deleting a team's data (`DELETE /internal/teams/:teamId`) leaves nothing of it and doesn't touch
 * another team's. Gives back what went wrong, one line each.
 */
export async function checkTeamDeletion(spec: DeletionSpec): Promise<string[]> {
  const a = teamUsers(newTeamId());
  const b = teamUsers(newTeamId());
  await spec.seed(a);
  await spec.seed(b);
  const before = JSON.stringify(await spec.snapshot(b.teamId));
  const problems: string[] = [];
  const res = await spec.remove(a.teamId);
  if (!res.ok) problems.push(`deleting team A answered ${res.status}: ${await res.text()}`);
  const left = await spec.snapshot(a.teamId);
  if (!(spec.isEmpty ?? emptySnapshot)(left)) {
    problems.push(`team A still has: ${JSON.stringify(left).slice(0, 500)}`);
  }
  if (JSON.stringify(await spec.snapshot(b.teamId)) !== before) {
    problems.push("deleting team A changed team B's data");
  }
  // Deleting a team with nothing left (a retry) is fine too.
  const again = await spec.remove(a.teamId);
  if (!again.ok) problems.push(`deleting it again answered ${again.status}`);
  return problems;
}

export type MoveSpec = Pick<IsolationSpec, "seed" | "snapshot"> & {
  /**
   * Calls the app as the platform does when the team changes program; by default its
   * `POST /internal/teams/:from/move { to }`, over the service binding.
   */
  move?(from: string, to: string): Promise<Response>;
  /** What's left of a moved team's old id that's fine (its snapshot after), as a predicate. */
  isEmpty?: (snapshot: unknown) => boolean;
};

/**
 * Moving a team to another id (`POST /internal/teams/:teamId/move { to }`, an FRC-numbered team
 * that said it's in FTC) leaves nothing under the old id, gives the new one exactly what the old
 * one had (with the id changed), and doesn't touch another team's data. Calls the move until it
 * says it's done, then once more (a retry). Gives back what went wrong, one line each.
 */
export async function checkTeamMove(spec: MoveSpec): Promise<string[]> {
  const a = teamUsers(newTeamId());
  const b = teamUsers(newTeamId());
  await spec.seed(a);
  await spec.seed(b);
  const to = a.teamId.replace(/^frc/, "ftc");
  const had = JSON.stringify(await spec.snapshot(a.teamId));
  const before = JSON.stringify(await spec.snapshot(b.teamId));
  const problems: string[] = [];
  const move =
    spec.move ??
    ((from: string, to: string) =>
      call(`/internal/teams/${from}/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to }),
      }));
  // What the new id should have: the old id's data with the team's id changed where it's the
  // whole value or a part of a file's key ("teams/frc123456/…"). Names a test made from the id, and
  // the test users' own ids ("student-1.frc123456", @g3/testing/users), stay as they were.
  const expected = (text: string) =>
    text.replace(new RegExp(`(?<="|/|%2F)${a.teamId}(?="|/|%2F)`, "g"), to);
  const moveAll = async (label: string) => {
    for (let i = 0; i < 50; i++) {
      const res = await move(a.teamId, to);
      if (!res.ok) {
        problems.push(`${label} answered ${res.status}: ${await res.text()}`);
        return;
      }
      const body = (await res.json()) as { done?: unknown };
      if (body.done === true) return;
      if (body.done !== false) {
        problems.push(`${label} didn't say whether it's done`);
        return;
      }
    }
    problems.push(`${label} never finished`);
  };
  await moveAll("moving team A");
  const left = await spec.snapshot(a.teamId);
  if (!(spec.isEmpty ?? emptySnapshot)(left)) {
    problems.push(`team A's old id still has: ${JSON.stringify(left).slice(0, 500)}`);
  }
  const moved = JSON.stringify(await spec.snapshot(to));
  if (moved !== expected(had)) {
    problems.push(
      `team A's new id doesn't have what it had: ${moved.slice(0, 400)} (expected ${expected(had).slice(0, 400)})`,
    );
  }
  if (emptySnapshot(JSON.parse(had))) problems.push("team A had nothing to move (check the seed)");
  if (JSON.stringify(await spec.snapshot(b.teamId)) !== before) {
    problems.push("moving team A changed team B's data");
  }
  // A move tried again after it finished (the platform retrying) is fine too.
  await moveAll("moving it again");
  return problems;
}

export type ExportSpec = Pick<IsolationSpec, "seed"> & {
  /** Calls the app as the platform does when an admin downloads its data. */
  exportOf(teamId: string): Promise<Response>;
  /** Strings a team's export must never contain (its secrets, as the test saved them). */
  secrets?: (team: Seeded) => string[];
};

/**
 * A team's export (`GET /internal/teams/:teamId/export`) is its data and only its data: it answers
 * in the platform's format, has team A's markers, none of team B's, and none of the secrets the
 * test gave. Gives back what went wrong, one line each.
 */
export async function checkTeamExport(spec: ExportSpec): Promise<string[]> {
  const a = teamUsers(newTeamId());
  const b = teamUsers(newTeamId());
  const seededA = await spec.seed(a);
  const seededB = await spec.seed(b);
  const problems: string[] = [];
  const res = await spec.exportOf(a.teamId);
  if (!res.ok) return [`exporting team A answered ${res.status}: ${await res.text()}`];
  const text = await res.text();
  let body: { format?: unknown; teamId?: unknown; tables?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    return ["the export isn't JSON"];
  }
  if (body.format !== "gearbox-team-export")
    problems.push("the export isn't a gearbox-team-export");
  if (body.teamId !== a.teamId) problems.push(`the export is for ${String(body.teamId)}`);
  if (!body.tables || typeof body.tables !== "object") problems.push("the export has no tables");
  if (!seededA.markers.some((marker) => text.includes(marker))) {
    problems.push("team A's export has none of team A's data");
  }
  for (const marker of seededB.markers) {
    if (text.includes(marker)) problems.push(`team A's export has team B's "${marker}"`);
  }
  for (const secret of spec.secrets?.(seededA) ?? []) {
    if (text.includes(secret)) problems.push(`the export has a secret ("${secret.slice(0, 6)}…")`);
  }
  return problems;
}
