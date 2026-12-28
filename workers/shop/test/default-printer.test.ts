// SPDX-License-Identifier: AGPL-3.0-only
import { teamUsers } from "@g3/testing/users";
import { callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { OFFLINE_BOX_TEAM, PRINT_TEAM } from "./edge-stub";

// Shop's default printer: one box's printer, chosen with Make default, where a print without a
// box goes (Shop's print buttons). Against the stand-in Edge (test/edge-stub.ts): two boxes, each
// with one printer that is its own box's default.

const team = teamUsers(PRINT_TEAM);
const offline = teamUsers(OFFLINE_BOX_TEAM);

type Listed = { printers: { name: string; box: string; isDefault: boolean }[] };
type Sent = { ok: boolean; box: string; printer: string; error?: string };

const defaults = async (user = team.student) =>
  (await jsonAs<Listed>(user, "/print/printers")).printers
    .filter((p) => p.isDefault)
    .map((p) => `${p.box}/${p.name}`);

/** A print with no box named, as Shop's print buttons send it. */
const print = (user = team.student) =>
  callAs(user, "/print/jobs?title=Drawing", {
    method: "POST",
    headers: { "Content-Type": "application/pdf" },
    body: "%PDF-1.4",
  });

const makeDefault = (user: typeof team.admin, box: string, name: string) =>
  callAs(user, `/print/printers/${name}/default?box=${box}`, { method: "POST" });

describe("Shop's default printer", () => {
  it("is the first connected box's own default until an admin chooses one", async () => {
    expect(await defaults()).toEqual(["box-a/Brother"]);
    expect((await (await print()).json()) as Sent).toMatchObject({ box: "box-a" });
  });

  it("is chosen with Make default, on any box, and Shop's prints go there", async () => {
    expect((await makeDefault(team.student, "box-b", "HP")).status).toBe(403);
    expect((await makeDefault(team.admin, "box-b", "HP")).status).toBe(200);
    expect(await defaults()).toEqual(["box-b/HP"]);
    expect((await (await print()).json()) as Sent).toMatchObject({
      ok: true,
      box: "box-b",
      printer: "HP",
    });
  });

  it("is forgotten when its printer is removed", async () => {
    await makeDefault(team.admin, "box-b", "HP");
    const removed = await callAs(team.admin, "/print/printers/HP?box=box-b", { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await defaults()).toEqual(["box-a/Brother"]);
    expect((await (await print()).json()) as Sent).toMatchObject({ box: "box-a" });
  });

  it("doesn't move when a printer is added as its box's first", async () => {
    await makeDefault(team.admin, "box-b", "HP");
    const added = await callAs(team.admin, "/print/printers?box=box-a", {
      method: "POST",
      body: { name: "Laser", uri: "ipp://10.0.0.9/ipp/print", makeDefault: true },
    });
    expect(added.status).toBe(200);
    expect(await defaults()).toEqual(["box-b/HP"]);
  });

  it("never sends a print to another box while its own isn't connected", async () => {
    expect((await makeDefault(offline.admin, "box-b", "HP")).status).toBe(200);
    const res = await print(offline.student);
    expect(res.status).toBe(503);
    expect(((await res.json()) as Sent).error).toContain("Laser room, which isn't connected");
    // A print that names a box still goes there.
    const named = await callAs(offline.student, "/print/jobs?box=box-a&title=Mine", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: "%PDF-1.4",
    });
    expect(((await named.json()) as Sent).box).toBe("box-a");
  });
});
