// SPDX-License-Identifier: AGPL-3.0-only
import { newTeamId, teamUsers } from "@g3/testing/users";
import { callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { PRINT_TEAM } from "./edge-stub";

// Shop's printing on the team's edge boxes (docs/roadmap/edge.md, E.6), against a stand-in Edge
// (test/edge-stub.ts): the team has two boxes running printing, each with a printer and a job.

const team = teamUsers(PRINT_TEAM);

describe("printing on several boxes", () => {
  it("lists every box's printers and jobs, each with its box", async () => {
    const printers = await jsonAs<{
      boxes: { id: string }[];
      printers: { name: string; box: string; boxName: string }[];
    }>(team.student, "/print/printers");
    expect(printers.boxes.map((b) => b.id)).toEqual(["box-a", "box-b"]);
    expect(printers.printers.map((p) => [p.name, p.box, p.boxName])).toEqual([
      ["Brother", "box-a", "Shop box"],
      ["HP", "box-b", "Laser room"],
    ]);
    const { jobs } = await jsonAs<{ jobs: { box: string; canCancel: boolean }[] }>(
      team.student,
      "/print/jobs",
    );
    // A member cancels only their own job.
    expect(jobs.map((j) => [j.box, j.canCancel])).toEqual([
      ["box-a", true],
      ["box-b", false],
    ]);
  });

  it("prints on the box asked for, as the member, and on the first box otherwise", async () => {
    const print = (query: string) =>
      jsonAs<{ ok: boolean; box: string }>(team.student, `/print/jobs?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: "%PDF-1.4",
      });
    expect(await print("title=a&box=box-b&printer=HP")).toMatchObject({ ok: true, box: "box-b" });
    expect(await print("title=b")).toMatchObject({ ok: true, box: "box-a" });
  });

  it("lets members cancel only their own jobs, on the job's box", async () => {
    const cancel = (box: string) =>
      callAs(team.student, `/print/jobs/7?box=${box}`, { method: "DELETE" });
    expect((await cancel("box-a")).status).toBe(200);
    expect((await cancel("box-b")).status).toBe(403);
    expect((await callAs(team.student, "/print/jobs/7", { method: "DELETE" })).status).toBe(400);
  });

  it("keeps managing printers to admins", async () => {
    for (const user of [team.student, team.mentor]) {
      const res = await callAs(user, "/print/discover?box=box-a", { method: "POST" });
      expect(res.status).toBe(403);
    }
  });

  it("says when no box runs printing", async () => {
    const other = teamUsers(newTeamId());
    expect(await jsonAs(other.student, "/print/printers")).toMatchObject({ printers: [] });
    const res = await callAs(other.student, "/print?title=x", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: "%PDF-1.4",
    });
    expect(res.status).toBe(503);
  });
});
