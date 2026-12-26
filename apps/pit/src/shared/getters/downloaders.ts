// SPDX-License-Identifier: AGPL-3.0-only
import { api } from "../api";

/** An edge box running the Match log downloader (workers/pit/src/downloaders.ts). */
export type LogDownloader = {
  boxId: string;
  name: string;
  /** The box is connected to Edge. */
  connected: boolean;
  /** Milliseconds. */
  lastSeenAt: number | null;
  /** What it last said it was doing (every 10 s while it's online), and when. */
  status: DownloaderStatus | null;
  statusAt: number | null;
  /** It said so recently. */
  online: boolean;
};

/** What a downloader says it's doing (workers/pit/src/downloaders.ts). */
export type DownloaderStatus = {
  /** On the robot's network. */
  robot: boolean;
  /** Whether the roboRIO answered when it last tried; null before. */
  rioReachable: boolean | null;
  /** Logs it's copying off the robot. */
  copying: number;
  /** The log it's uploading ("Qual-13"), or null. */
  uploading: string | null;
  pendingUpload: number;
  version: string;
  /** Something to fix on the box, in words. */
  problem: string | null;
};

/** The team's boxes running the downloader, and whether the user may trim and upload logs. */
export async function fetchDownloaders(): Promise<{
  downloaders: LogDownloader[];
  canManage: boolean;
}> {
  const res = await api.downloaders.$get();
  if (!res.ok) throw new Error(`Failed to fetch log downloaders (${res.status})`);
  return res.json() as Promise<{ downloaders: LogDownloader[]; canManage: boolean }>;
}

/** A log on a box (devices/edge-agent/src/modules/pit-logs). */
export type BoxLog = {
  id: string;
  name: string;
  event: string;
  matchType: "q" | "e" | "p";
  matchNumber: number;
  /** Pit took it. */
  uploaded: boolean;
  trimmed: boolean;
  /** Bytes to upload, gzipped; null before it's worked out. */
  uploadSize: number | null;
  /** Too big for Pit until it's trimmed. */
  needsTrim: boolean;
  uploading: boolean;
  /** Pit already had another copy of this match. */
  alreadySaved: boolean;
  sizeBytes: number;
  /** Pit has it now (it may have been deleted there). */
  inPit: boolean;
};

/** What's in a log over time, for the Trim dialog (seconds from the log's start). */
export type TrimView = {
  duration: number;
  bytesPerSecond: number[];
  enabled: [number, number][];
  autonomous: [number, number][];
  suggested: [number, number] | null;
  trim: [number, number] | null;
  rawSize: number;
  uploadSize: number | null;
  maxUploadSize: number;
};

/** The box's answer, or its error in words. */
async function answer<T>(
  res: { ok: boolean; json(): Promise<unknown> },
  fallback: string,
): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !body) throw new Error(body?.error ?? fallback);
  return body;
}

/** The logs on a box, newest first. */
export async function fetchBoxLogs(
  boxId: string,
): Promise<{ logs: BoxLog[]; maxUploadSize: number }> {
  const res = await api.downloaders[":boxId"].logs.$get({ param: { boxId } });
  return answer(res, "Couldn't reach the box.");
}

export async function fetchTrim(boxId: string, logId: string): Promise<TrimView> {
  const res = await api.downloaders[":boxId"].logs[":logId"].trim.$get({
    param: { boxId, logId },
  });
  return answer(res, "Couldn't read the log.");
}

/** Keeps `range` (seconds) of a log, or all of it with null; the box uploads it again. */
export async function saveTrim(
  boxId: string,
  logId: string,
  range: [number, number] | null,
): Promise<TrimView> {
  const res = await api.downloaders[":boxId"].logs[":logId"].trim.$post(
    { param: { boxId, logId } },
    {
      init: {
        body: JSON.stringify(range ? { from: range[0], to: range[1] } : { from: null }),
        headers: { "Content-Type": "application/json" },
      },
    },
  );
  return answer(res, "Couldn't trim the log.");
}

/** The box uploads a log again. */
export async function uploadAgain(boxId: string, logId: string): Promise<void> {
  const res = await api.downloaders[":boxId"].logs[":logId"].upload.$post({
    param: { boxId, logId },
  });
  await answer(res, "Couldn't reach the box.");
}

/** A match log a downloader uploaded. */
export type MatchLog = {
  id: number;
  /** As AdvantageKit names the event ("archimedes"). */
  event: string;
  /** "Qual-13", "Elim-2", "Prct-0". */
  name: string;
  matchType: "q" | "e" | "p";
  matchNumber: number;
  /** Bytes as stored, gzipped. */
  size: number;
  /** The .wpilog's own bytes. */
  rawSize: number | null;
  /** Cut to part of the match on the downloader. */
  trimmed: boolean;
  downloaderName: string;
  uploadedAt: number | null;
};

/** What Pit does with a new log once the team has `limit`. */
export type WhenFull = "skip-new" | "delete-oldest";

export type MatchLogs = {
  logs: MatchLog[];
  /** The most logs Pit keeps for a team. */
  limit: number;
  whenFull: WhenFull;
  automaticDeletion?: boolean;
  /** Mentors and admins: choose `whenFull`. */
  canManage: boolean;
  /** Admins: delete logs, one or all after an export. */
  canDelete: boolean;
};

/** The team's match logs, newest first. */
export async function fetchMatchLogs(): Promise<MatchLogs> {
  const res = await api.logs.$get();
  if (!res.ok) throw new Error(`Failed to fetch match logs (${res.status})`);
  return res.json() as Promise<MatchLogs>;
}

/**
 * The API's base for a link (an <a href>). Not the client's `$url()`: it builds a URL object, and
 * the base is "/api" in production, which isn't a whole address on its own.
 */
const apiBase = import.meta.env.VITE_API_BASE_URL ?? "";

/** Where a log downloads from, as a .wpilog. */
export const matchLogFileUrl = (id: number) => `${apiBase}/logs/${id}/file`;

/** Where every log downloads from, as one zip. */
export const matchLogsZipUrl = () => `${apiBase}/logs/export.zip`;

export async function deleteMatchLog(id: number): Promise<void> {
  const res = await api.logs[":id"].$delete({ param: { id: String(id) } });
  if (!res.ok) throw new Error(`Failed to delete the log (${res.status})`);
}

/** Deletes these logs (after an export, the ones it held). */
export async function deleteMatchLogs(ids: number[]): Promise<void> {
  const res = await api.logs.$delete(
    {},
    { init: { body: JSON.stringify({ ids }), headers: { "Content-Type": "application/json" } } },
  );
  if (!res.ok) throw new Error(`Failed to delete the logs (${res.status})`);
}

export async function setWhenFull(whenFull: WhenFull): Promise<void> {
  const res = await api.logs.settings.$put(
    {},
    {
      init: { body: JSON.stringify({ whenFull }), headers: { "Content-Type": "application/json" } },
    },
  );
  if (!res.ok) throw new Error(`Failed to save (${res.status})`);
}
