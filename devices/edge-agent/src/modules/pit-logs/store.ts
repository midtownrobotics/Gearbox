// SPDX-License-Identifier: AGPL-3.0-only
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

// The logs the pit log downloader has copied off the robot (docs/roadmap/pit-log-service.md):
// their records in <data>/logs.json and the files in <data>/logs/<event>/<name>.wpilog. A box is
// unplugged without warning (workers/edge/AGENTS.md, "Power cuts"), so logs.json is written to a
// temporary file, synced and renamed: after a cut it's the old list or the new one, never half.

export type MatchType = "q" | "e" | "p";

export type LogRecord = {
  /** "<event>-<type>-<number>", as on the roboRIO. */
  id: string;
  /** "Qual-13", "Elim-2", "Prct-0": Pit's name for it. */
  name: string;
  match: { event: string; type: MatchType; number: number };
  /** Where it is on the roboRIO. */
  rioPath: string;
  /** When it was copied here (ms). */
  copiedAt: number;
  /** In Pit (uploaded, or Pit already had it), and when (ms). */
  uploadedAt: number | null;
  /** Kept to [fromUs, toUs] when uploaded (log timestamps, microseconds); the file isn't cut. */
  trim?: { fromUs: number; toUs: number };
  /** What it comes to gzipped for Pit (trimmed, if it is), once worked out. */
  uploadSize?: number;
  /** Pit wouldn't take it (`full` waits and tries again; `already_saved` doesn't). */
  refused?: "already_saved" | null;
  /**
   * Its file is gone from the box (kept its days after upload). The record stays, so it isn't
   * copied off the robot again.
   */
  removed?: boolean;
};

const PREFIX: Record<MatchType, string> = { q: "Qual-", e: "Elim-", p: "Prct-" };

/** A roboRIO log's name: akit_<date>_<time>_<event>_<type><number>.wpilog. */
export const LOG_FILE = /^akit_[^_]+_[^_]+_([^_]+)_([qep])(\d+)\.wpilog$/;

/** A record for a roboRIO log file, or null when it isn't a match log. */
export function recordFor(filename: string, dir: string, now: number): LogRecord | null {
  const match = filename.match(LOG_FILE);
  if (!match) return null;
  const [, event, type, digits] = match;
  const number = Number.parseInt(digits, 10);
  // Pit's names and paths take only these (workers/pit/src/match-logs.ts).
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(event) || digits.length > 4) return null;
  const matchType = type as MatchType;
  return {
    id: `${event}-${matchType}-${number}`,
    name: `${PREFIX[matchType]}${number}`,
    match: { event, type: matchType, number },
    rioPath: `${dir}/${filename}`,
    copiedAt: now,
    uploadedAt: null,
  };
}

export class LogStore {
  readonly logsDir: string;
  private readonly file: string;
  logs: LogRecord[];

  constructor(readonly dataDir: string) {
    this.logsDir = join(dataDir, "logs");
    this.file = join(dataDir, "logs.json");
    mkdirSync(this.logsDir, { recursive: true });
    this.logs = this.load();
    // Copies cut off by a power cut or a restart: never logs.
    for (const log of this.logs) rmSync(`${this.pathOf(log)}.part`, { force: true });
  }

  private load(): LogRecord[] {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as LogRecord[]) : [];
    } catch {
      return [];
    }
  }

  save() {
    const temp = `${this.file}.tmp`;
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(this.logs));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.file);
    // The rename itself, on disk.
    const dir = openSync(dirname(this.file), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }

  /** Where a log's file is on the box. */
  pathOf(log: LogRecord) {
    return join(this.logsDir, basename(log.match.event), `${log.name}.wpilog`);
  }

  find(id: string) {
    return this.logs.find((log) => log.id === id) ?? null;
  }

  /** A log whose file is on the box. */
  onBox(id: string) {
    const log = this.find(id);
    return log && !log.removed && existsSync(this.pathOf(log)) ? log : null;
  }

  /** Removes a log's file and keeps its record, so it isn't copied again. */
  removeFile(log: LogRecord) {
    rmSync(this.pathOf(log), { force: true });
    log.removed = true;
    log.uploadSize = undefined;
    log.trim = undefined;
  }
}
