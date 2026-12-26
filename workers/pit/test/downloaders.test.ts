// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { kioskAdmin, newTeamId, teamUsers } from "@g3/testing/users";
import { callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { asBox, boxCalls, setBoxes, uploadLog } from "./boxes";

// Log downloaders are the team's edge boxes running Pit's match log downloader (`pit:logs`):
// Edge says which boxes run it, a box calls Pit through Edge's calls out, and Pit's Logs page
// reads a box's logs, and trims or uploads one again, through Edge.

const database = (env as unknown as { PIT_DB: D1Database }).PIT_DB;

type Listed = {
  downloaders: { boxId: string; name: string; status: unknown; online: boolean }[];
  canManage: boolean;
};
type Logs = { logs: { name: string; downloaderName: string }[] };

const status = {
  robot: true,
  rioReachable: true,
  copying: 2,
  uploading: "Qual-12",
  pendingUpload: 3,
  version: "1.2.0",
  problem: null,
};

const newBox = () => `box${crypto.randomUUID().slice(0, 8)}`;

describe("the team's downloaders", () => {
  it("are the boxes Edge says run it, and none while there are none", async () => {
    const team = teamUsers(newTeamId());
    expect(await jsonAs<Listed>(team.student, "/downloaders")).toEqual({
      downloaders: [],
      canManage: false,
    });
    const box = newBox();
    await setBoxes(team.teamId, [{ id: box, name: "Cart box" }]);
    const listed = await jsonAs<Listed>(team.mentor, "/downloaders");
    expect(listed.canManage).toBe(true);
    expect(listed.downloaders).toEqual([
      {
        boxId: box,
        name: "Cart box",
        connected: true,
        lastSeenAt: null,
        status: null,
        statusAt: null,
        online: false,
      },
    ]);
  });

  it("say what they're doing, and are online while they keep saying", async () => {
    const team = teamUsers(newTeamId());
    const box = newBox();
    await setBoxes(team.teamId, [{ id: box, name: "Cart box" }]);
    const problem = "The box's disk is almost full.";
    const sent = await asBox(team.teamId, box, "/status", {
      method: "POST",
      body: JSON.stringify({ ...status, problem }),
    });
    expect(sent.status).toBe(200);
    const after = await jsonAs<Listed>(team.student, "/downloaders");
    expect(after.downloaders[0]).toMatchObject({ status: { ...status, problem }, online: true });
    const row = await database
      .prepare("SELECT name, box_id FROM log_downloaders WHERE team_id = ?")
      .bind(team.teamId)
      .first();
    expect(row).toEqual({ name: "Cart box", box_id: box });
  });

  it("refuse what isn't a status, and a call without a box", async () => {
    const team = teamUsers(newTeamId());
    const box = newBox();
    const send = (boxId: string, body: unknown) =>
      asBox(team.teamId, boxId, "/status", { method: "POST", body: JSON.stringify(body) });
    expect((await send(box, { ...status, copying: -1 })).status).toBe(400);
    expect((await send(box, { ...status, problem: "x".repeat(301) })).status).toBe(400);
    expect((await send("", status)).status).toBe(401);
  });

  it("upload logs named after the box, as it's named now", async () => {
    const team = teamUsers(newTeamId());
    const box = newBox();
    await setBoxes(team.teamId, [{ id: box, name: "Cart box" }]);
    await uploadLog(team.teamId, box, { name: "Qual-3", matchNumber: 3, text: "a log" });
    const { logs } = await jsonAs<Logs>(team.student, "/logs");
    expect(logs).toMatchObject([{ name: "Qual-3", downloaderName: "Cart box" }]);
    await setBoxes(team.teamId, [{ id: box, name: "Pit cart" }]);
    await uploadLog(team.teamId, box, { name: "Qual-4", matchNumber: 4, text: "another" });
    const again = await jsonAs<Logs>(team.student, "/logs");
    expect(again.logs.find((l) => l.name === "Qual-4")?.downloaderName).toBe("Pit cart");
  });
});

describe("a box's logs", () => {
  it("are listed with whether Pit has each", async () => {
    const team = teamUsers(newTeamId());
    const box = newBox();
    await setBoxes(team.teamId, [{ id: box, name: "Cart box" }]);
    type BoxLogs = { logs: { id: string; inPit: boolean }[]; maxUploadSize: number };
    const before = await jsonAs<BoxLogs>(team.student, `/downloaders/${box}/logs`);
    expect(before.logs).toMatchObject([{ id: "seed-q-1", inPit: false }]);
    await uploadLog(team.teamId, box, { name: "Qual-1", matchNumber: 1, text: "the log" });
    const after = await jsonAs<BoxLogs>(team.student, `/downloaders/${box}/logs`);
    expect(after.logs).toMatchObject([{ id: "seed-q-1", inPit: true }]);
  });

  it("are trimmed and uploaded again only by mentors and admins, on the box", async () => {
    const team = teamUsers(newTeamId());
    const box = newBox();
    await setBoxes(team.teamId, [{ id: box, name: "Cart box" }]);
    const trimPath = `/downloaders/${box}/logs/seed-q-1/trim`;
    const trim = { from: 5, to: 45 };
    for (const user of [team.student, kioskAdmin]) {
      expect((await callAs(user, trimPath, { method: "POST", body: trim })).status).toBe(403);
    }
    const view = await jsonAs<{ trim: [number, number] | null }>(team.mentor, trimPath, {
      method: "POST",
      body: trim,
    });
    expect(view.trim).toEqual([5, 45]);
    const read = await jsonAs<{ enabled: unknown }>(team.student, trimPath);
    expect(read.enabled).toEqual([[10, 40]]);
    const bad = await callAs(team.mentor, trimPath, { method: "POST", body: { from: 9, to: 2 } });
    expect(bad.status).toBe(400);
    const upload = await callAs(team.admin, `/downloaders/${box}/logs/seed-q-1/upload`, {
      method: "POST",
    });
    expect(upload.status).toBe(200);
    const notLog = await callAs(team.mentor, `/downloaders/${box}/logs/nope/upload`, {
      method: "POST",
    });
    expect(notLog.status).toBe(404);
    expect((await boxCalls(box)).map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /logs/seed-q-1/trim",
      "GET /logs/seed-q-1/trim",
      "POST /logs/seed-q-1/upload",
    ]);
  });

  it("never reach another team's box", async () => {
    const team = teamUsers(newTeamId());
    const other = teamUsers(newTeamId());
    const theirs = newBox();
    await setBoxes(other.teamId, [{ id: theirs, name: "Theirs" }]);
    const res = await callAs(team.mentor, `/downloaders/${theirs}/logs/seed-q-1/upload`, {
      method: "POST",
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code?: string }).code).toBe("no_box");
    expect((await callAs(team.student, `/downloaders/${theirs}/logs`)).status).toBe(503);
    expect(await boxCalls(theirs)).toEqual([]);
  });
});
