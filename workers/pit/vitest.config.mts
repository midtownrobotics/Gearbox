// SPDX-License-Identifier: AGPL-3.0-only
import { workerTestConfig } from "@g3/testing/config";

/** Each team's event days, as the stand-in Schedule gives them (tests set them). */
const eventDays = new Map<string, unknown>();

/**
 * Schedule as Pit uses it: when the team's events open and close. A test sets a team's with
 * `PUT /test/teams/:teamId/event-days` (test/battery-timers.test.ts); a team without any has none.
 */
const schedule = async (request: Request) => {
  const path = new URL(request.url).pathname;
  const set = path.match(/^\/test\/teams\/([^/]+)\/event-days$/);
  if (set && request.method === "PUT") {
    eventDays.set(decodeURIComponent(set[1]), await request.json());
    return Response.json({ ok: true });
  }
  const get = path.match(/^\/api\/internal\/teams\/([^/]+)\/event-days$/);
  if (get) return Response.json({ events: eventDays.get(decodeURIComponent(get[1])) ?? [] });
  return Response.json({ error: `Schedule stub has no ${path}` }, { status: 404 });
};

type Box = { id: string; name: string; connected: boolean };
/** Each team's boxes running `pit:logs`, as tests set them (`PUT /test/teams/:teamId/boxes`). */
const boxes = new Map<string, Box[]>();
/** The calls passed to each box's downloader: `GET /test/calls/:boxId`. */
const calls = new Map<string, { method: string; path: string; body: string | null }[]>();

/** A log on a stand-in box: the one every box has, noting the box's name (a marker for tests). */
const boxLog = (box: Box) => ({
  id: "seed-q-1",
  name: "Qual-1",
  event: "seed",
  matchType: "q",
  matchNumber: 1,
  uploaded: true,
  trimmed: false,
  uploadSize: 100,
  needsTrim: false,
  uploading: false,
  alreadySaved: false,
  sizeBytes: 1000,
  note: box.name,
});

const trimView = (trim: [number, number] | null) => ({
  duration: 60,
  bytesPerSecond: Array(60).fill(1000),
  enabled: [[10, 40]],
  autonomous: [[10, 25]],
  suggested: [0, 55],
  trim,
  rawSize: 60_000,
  uploadSize: 100,
  maxUploadSize: 40 * 1024 * 1024,
});

/**
 * Edge as Pit uses it (`edgeService` in @g3/auth): the team's boxes running `pit:logs`, and calls
 * to the downloader on one of them, which must be the team's (else `no_box`, as Edge answers).
 */
const edge = async (request: Request) => {
  const url = new URL(request.url);
  const path = decodeURIComponent(url.pathname);
  const set = path.match(/^\/test\/teams\/([^/]+)\/boxes$/);
  if (set && request.method === "PUT") {
    boxes.set(set[1], (await request.json()) as Box[]);
    return Response.json({ ok: true });
  }
  const seen = path.match(/^\/test\/calls\/([^/]+)$/);
  if (seen) return Response.json(calls.get(seen[1]) ?? []);
  const list = path.match(/^\/api\/internal\/teams\/([^/]+)\/services\/pit:logs\/boxes$/);
  if (list) return Response.json({ boxes: boxes.get(list[1]) ?? [] });
  const call = path.match(/^\/api\/internal\/teams\/([^/]+)\/services\/pit:logs\/call(\/.*)$/);
  if (call) {
    const box = (boxes.get(call[1]) ?? []).find((b) => b.id === url.searchParams.get("box"));
    if (!box) {
      return Response.json(
        { error: "No box runs the team's Match log downloader.", code: "no_box" },
        { status: 503 },
      );
    }
    const body = request.method === "GET" ? null : await request.text();
    const rest = call[2];
    calls.set(box.id, [...(calls.get(box.id) ?? []), { method: request.method, path: rest, body }]);
    if (rest === "/logs") {
      return Response.json({ logs: [boxLog(box)], maxUploadSize: 40 * 1024 * 1024 });
    }
    if (/^\/logs\/[^/]+\/trim$/.test(rest)) {
      if (request.method === "GET") return Response.json(trimView(null));
      const asked = JSON.parse(body ?? "{}") as { from: number | null; to?: number };
      return Response.json(trimView(asked.from === null ? null : [asked.from, asked.to ?? 0]));
    }
    if (/^\/logs\/[^/]+\/upload$/.test(rest)) return Response.json({ ok: true });
    return Response.json({ error: "That log isn't on the box." }, { status: 404 });
  }
  return Response.json({ error: `Edge stub has no ${path}` }, { status: 404 });
};

export default workerTestConfig({ d1: "PIT_DB", services: { SCHEDULE: schedule, EDGE: edge } });
