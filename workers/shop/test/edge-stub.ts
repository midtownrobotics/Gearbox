// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for Edge's internal service routes (workers/edge/src/routes/service-calls.ts), for
// Shop's printing: team frc7777 has two boxes running `shop:print`, each with one printer and one
// job; any other team has none (so printing answers "no box"). Runs in the test runner, not the
// Workers runtime, so it can't keep state between calls: what it was sent comes back in its answer.

export const PRINT_TEAM = "frc7777";
/** The same two boxes, with the second ("Laser room") not connected. */
export const OFFLINE_BOX_TEAM = "frc7778";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const BOXES = [
  { id: "box-a", name: "Shop box", connected: true },
  { id: "box-b", name: "Laser room", connected: true },
];

const printer = (name: string) => ({
  name,
  description: null,
  location: null,
  makeAndModel: null,
  deviceUri: null,
  isDefault: true,
  state: "idle",
  acceptingJobs: true,
  stateReasons: [],
  stateMessage: null,
  markers: [],
});

export async function edgeStub(request: Request) {
  const url = new URL(request.url);
  const match = url.pathname.match(
    /^\/api\/internal\/teams\/([^/]+)\/services\/([^/]+)\/(boxes|call)(\/.*)?$/,
  );
  if (!match) return json({ error: "Not found." }, 404);
  const [, team, service, kind, rest = "/"] = match;
  if (decodeURIComponent(service) !== "shop:print") return json({ error: "Not found." }, 404);
  if (team !== PRINT_TEAM && team !== OFFLINE_BOX_TEAM) {
    return kind === "boxes"
      ? json({ boxes: [] })
      : json({ error: "No edge box runs Printing.", code: "no_box" }, 503);
  }
  if (kind === "boxes") {
    return json({
      boxes:
        team === OFFLINE_BOX_TEAM
          ? BOXES.map((b) => (b.id === "box-b" ? { ...b, connected: false } : b))
          : BOXES,
    });
  }
  const box = url.searchParams.get("box") ?? "box-a";
  const name = box === "box-a" ? "Brother" : "HP";
  if (rest === "/printers") return json({ printers: [printer(name)] });
  if (rest === "/jobs" && request.method === "GET") {
    return json({
      jobs: [
        {
          id: 7,
          printer: name,
          title: `on ${box}`,
          user: box === "box-a" ? `student-1.${PRINT_TEAM}` : "someone-else",
          state: "pending",
          stateReasons: [],
          createdAt: 1,
          completedAt: null,
          pages: 1,
        },
      ],
    });
  }
  if (rest === "/jobs" && request.method === "POST") {
    // Echoes where it went and as whom, for the test to check.
    return json({
      ok: true,
      jobId: 42,
      printer: url.searchParams.get("printer") ?? name,
      alerts: [],
      sentTo: box,
      user: url.searchParams.get("user"),
    });
  }
  if (rest.startsWith("/jobs/") && request.method === "DELETE") return json({ ok: true });
  // Managing a printer: adding one, Make default, Remove.
  if (rest === "/printers" && request.method === "POST") return json({ ok: true });
  if (/^\/printers\/[^/]+\/(default|resume|test)$/.test(rest) && request.method === "POST") {
    return json({ ok: true });
  }
  if (/^\/printers\/[^/]+$/.test(rest) && request.method === "DELETE") return json({ ok: true });
  return json({ error: "Not found." }, 404);
}
