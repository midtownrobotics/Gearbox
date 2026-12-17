// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import {
  type Seeded,
  checkIsolation,
  checkTeamDeletion,
  checkTeamExport,
  checkTeamMove,
} from "@g3/testing/isolation";
import type { TeamUsers } from "@g3/testing/users";
import { call, jsonAs } from "@g3/testing/worker";
import { expect, it } from "vitest";
import { app } from "../src/index";
import { ALL_SERVICES, pairBox } from "./box";

// Two teams, each with its own boxes (and keys), their names and the services each runs. Every
// route, called as team A's admin, mentor, student and kiosk session with team B's ids, must show
// none of B's and change nothing of B's. (Nothing reaches a box here: none is connected in tests.)

const database = (env as unknown as { EDGE_DB: D1Database }).EDGE_DB;
const TABLES = [
  "edge_boxes",
  "edge_pairing_codes",
  "edge_service_boxes",
  "edge_box_displays",
  "edge_audit",
];

async function seed(team: TeamUsers): Promise<Seeded> {
  const tag = `t${crypto.randomUUID().slice(0, 8)}`;
  const box = await pairBox(team.admin, `Box ${tag}`, ALL_SERVICES);
  await jsonAs(
    team.admin,
    "/boxes/pairing-codes",
    { method: "POST", body: { name: `Spare ${tag}` } },
    201,
  );
  await jsonAs(team.admin, `/boxes/${box.boxId}/displays/HDMI-A-1`, {
    method: "PUT",
    body: { screen: "edge:url", url: `https://example.com/${tag}`, rotation: 90 },
  });
  return {
    params: (_path, name) =>
      name === "id" ? box.boxId : name === "output" ? "HDMI-A-1" : undefined,
    markers: [tag],
    data: { boxId: box.boxId },
  };
}

async function snapshot(teamId: string) {
  const out: Record<string, unknown> = {};
  for (const table of TABLES) {
    out[table] = (
      await database
        .prepare(`SELECT * FROM ${table} WHERE team_id = ? ORDER BY 1, 2`)
        .bind(teamId)
        .all()
    ).results;
  }
  return out;
}

it("keeps every team's boxes to itself", async () => {
  const { problems, requests } = await checkIsolation({
    app,
    seed,
    snapshot,
    bodies: (b) => {
      const d = b.data as { boxId: string };
      return {
        "PATCH /boxes/:id": { name: "Mine now" },
        "POST /boxes/pairing-codes": { boxId: d.boxId },
        "PUT /services/:id": { boxIds: [d.boxId], options: {} },
        "PUT /boxes/:id/displays/:output": { screen: "edge:status" },
      };
    },
  });
  expect(problems).toEqual([]);
  expect(requests).toBeGreaterThan(20);
}, 120_000);

it("deletes a team's data when an operator deletes the team, and only that team's", async () => {
  const problems = await checkTeamDeletion({
    seed,
    snapshot,
    // As the platform calls it, over the service binding (the gateway never answers /internal).
    remove: (teamId) => call(`/internal/teams/${teamId}`, { method: "DELETE" }),
  });
  expect(problems).toEqual([]);
}, 60_000);

it("exports a team's data for its admins, and only that team's", async () => {
  const problems = await checkTeamExport({
    seed,
    // As the platform calls it when an admin downloads the app's data.
    exportOf: (teamId) => call(`/internal/teams/${teamId}/export`),
  });
  expect(problems).toEqual([]);
}, 60_000);

it("moves a team's data to its new id when it changes program, and only that team's", async () => {
  expect(await checkTeamMove({ seed, snapshot })).toEqual([]);
}, 60_000);
