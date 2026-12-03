// SPDX-License-Identifier: AGPL-3.0-only
import { admin, asUser, kioskAdmin, mentor, student } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";

// Door sounds (docs/roadmap/edge.md, E.7): Network's `network:door-sounds` service, through a
// stand-in Edge (test/edge-stub.ts) that says what would reach the box. Who may do what is checked
// here, before anything is sent.

describe("door sounds", () => {
  it("lets only admins stop the door sound, over the link", async () => {
    expect((await callAs(student, "/switch/stop", { method: "POST" })).status).toBe(403);
    expect(await jsonAs(admin, "/switch/stop", { method: "POST" })).toMatchObject({
      reached: "POST /stop",
    });
  });

  it("locks management to mentors and admins, and testing, deletion and review to admins", async () => {
    for (const path of ["/switch/state", "/switch/sounds"]) {
      expect((await callAs(student, path)).status).toBe(403);
      expect((await callAs(mentor, path)).status).toBe(200);
      expect((await callAs(admin, path)).status).toBe(200);
    }
    for (const user of [student, mentor]) {
      expect((await callAs(user, "/switch/sounds/clip.wav/test", { method: "POST" })).status).toBe(
        403,
      );
      expect((await callAs(user, "/switch/sounds/clip.wav", { method: "DELETE" })).status).toBe(
        403,
      );
      for (const action of ["approve", "reject", "test"])
        expect(
          (
            await callAs(
              user,
              `/switch/submissions/00000000-0000-0000-0000-000000000001/${action}`,
              { method: "POST" },
            )
          ).status,
        ).toBe(403);
    }
    expect((await callAs(admin, "/switch/sounds/clip.wav/test", { method: "POST" })).status).toBe(
      200,
    );
    expect((await callAs(admin, "/switch/sounds/clip.wav", { method: "DELETE" })).status).toBe(200);
    expect(
      (
        await callAs(mentor, "/switch/settings", {
          method: "PUT",
          body: JSON.stringify({ selectedSounds: [] }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await callAs(student, "/switch/settings", {
          method: "PUT",
          body: JSON.stringify({ selectedSounds: [] }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await callAs(mentor, "/switch/sounds/clip.wav", {
          method: "PATCH",
          body: JSON.stringify({ name: "new.wav" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await callAs(admin, "/switch/submissions/00000000-0000-0000-0000-000000000001/approve", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    const approved = await jsonAs<{ reached: string }>(
      admin,
      "/switch/submissions/00000000-0000-0000-0000-000000000001/approve",
      { method: "POST" },
    );
    expect(approved.reached).toBe(
      `POST /submissions/00000000-0000-0000-0000-000000000001/approve?reviewedBy=${admin.id}`,
    );
  });
  it("uses the authenticated student identity for uploads and only lists their submissions", async () => {
    const listed = await jsonAs<{ reached: string }>(
      student,
      "/switch/submissions?userId=someone-else",
    );
    expect(listed.reached).toBe(`GET /submissions?userId=${student.id}`);
    const audio = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]);
    const uploaded = await call(
      "/switch/submissions?name=Student.wav&userId=admin&submittedBy=Admin",
      { ...asUser(student, { method: "POST" }), body: audio },
    );
    expect(uploaded.status).toBe(201);
    const sent = (await uploaded.json()) as { reached: string; size: number };
    const params = new URL(`http://box${sent.reached.split(" ")[1]}`).searchParams;
    expect(params.get("userId")).toBe(student.id);
    expect(params.get("submittedBy")).toBe(student.displayName);
    expect(sent.size).toBe(audio.length);
    expect((await callAs(kioskAdmin, "/switch/submissions")).status).toBe(403);
  });
});
