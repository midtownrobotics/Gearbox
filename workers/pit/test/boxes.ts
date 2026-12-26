// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { call } from "@g3/testing/worker";

// The team's edge boxes running the match log downloader, for tests: the stand-in Edge
// (vitest.config.mts) lists them, and a box calls Pit as Edge passes its calls out on, at
// /internal/edge/logs/* with the team and the box.

const edge = (env as unknown as { EDGE: Fetcher }).EDGE;

/** The boxes Edge says run `pit:logs` for the team. */
export async function setBoxes(teamId: string, boxes: { id: string; name: string }[]) {
  await edge.fetch(`http://edge/test/teams/${teamId}/boxes`, {
    method: "PUT",
    body: JSON.stringify(boxes.map((b) => ({ connected: true, ...b }))),
  });
}

/** The calls Pit passed on to a box's downloader. */
export async function boxCalls(boxId: string) {
  const res = await edge.fetch(`http://edge/test/calls/${boxId}`);
  return (await res.json()) as { method: string; path: string; body: string | null }[];
}

/** A call from a box, as Edge passes it on. */
export function asBox(teamId: string, boxId: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Team-Id", teamId);
  headers.set("X-Edge-Box-Id", boxId);
  if (typeof init.body === "string") headers.set("Content-Type", "application/json");
  return call(`/internal/edge/logs${path}`, { ...init, headers });
}

/** Starts uploading a log of `size` bytes from a box. */
export function startUpload(
  teamId: string,
  boxId: string,
  log: { event?: string; name: string; matchNumber: number; size: number; rawSize?: number },
) {
  return asBox(teamId, boxId, "/uploads", {
    method: "POST",
    body: JSON.stringify({
      event: log.event ?? "seed",
      name: log.name,
      matchType: log.name.startsWith("Elim") ? "e" : log.name.startsWith("Prct") ? "p" : "q",
      matchNumber: log.matchNumber,
      size: log.size,
      rawSize: log.rawSize ?? log.size,
    }),
  });
}

/** A log a box uploaded whole, gzipped like the downloader sends them, in one part. */
export async function uploadLog(
  teamId: string,
  boxId: string,
  log: { event?: string; name: string; matchNumber: number; text: string },
) {
  const gzipped = new Uint8Array(
    await new Response(
      new Blob([log.text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
  const started = await startUpload(teamId, boxId, {
    ...log,
    size: gzipped.length,
    rawSize: log.text.length,
  });
  const { id } = (await started.json()) as { id: number };
  const part = (await (
    await asBox(teamId, boxId, `/uploads/${id}/parts/1`, { method: "PUT", body: gzipped })
  ).json()) as { partNumber: number; etag: string };
  const done = await asBox(teamId, boxId, `/uploads/${id}/complete`, {
    method: "POST",
    body: JSON.stringify({ parts: [part] }),
  });
  if (!done.ok) throw new Error(`Upload failed: ${await done.text()}`);
  return id;
}
