// SPDX-License-Identifier: AGPL-3.0-only
import type { AgentConfig } from "../../core/config";
import { type SyncState, agentHeaders } from "../../core/worker-client";

// Pit, as the pit log downloader reaches it: through Edge's calls out for `pit:logs`
// (/agent/services/pit:logs/out/*, the box's key), which checks this box runs the service and
// passes the call to Pit's /api/internal/edge/logs/* with the team and the box
// (workers/pit/src/downloaders.ts).

/** What the downloader tells Pit it's doing (Pit's `DownloaderStatus`). */
export type ReportedStatus = {
  robot: boolean;
  rioReachable: boolean | null;
  copying: number;
  uploading: string | null;
  pendingUpload: number;
  version: string;
  /** Something people need to fix on the box (its disk, its network), in words. */
  problem: string | null;
};

/** A log ready for Pit: gzipped, and what Pit lists about it. */
export type LogUpload = {
  event: string;
  name: string;
  matchType: "q" | "e" | "p";
  matchNumber: number;
  gzipped: Uint8Array;
  rawSize: number;
  trimmed: boolean;
};

/** Why Pit didn't take a log: it's full, the log is over its limit, or it has another copy. */
export class UploadRefused extends Error {
  constructor(
    message: string,
    readonly reason: "full" | "too_big" | "already_saved",
  ) {
    super(message);
  }
}

/** Pit couldn't be reached at all (no internet, or Edge or Pit didn't answer). */
export class PitUnreachable extends Error {}

export type PitClient = ReturnType<typeof createPitClient>;

export function createPitClient(config: AgentConfig, startedAt: number, sync: SyncState) {
  const base = `${config.workerUrl}/agent/services/pit:logs/out`;

  async function call(path: string, init: RequestInit = {}, timeoutMs = 15_000) {
    const headers = new Headers(agentHeaders(config, startedAt, sync));
    if (init.body) {
      headers.set(
        "Content-Type",
        typeof init.body === "string" ? "application/json" : "application/octet-stream",
      );
    }
    try {
      return await fetch(`${base}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new PitUnreachable(err instanceof Error ? err.message : String(err));
    }
  }

  async function expectOk<T>(res: Response): Promise<T> {
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
      const message = body?.error ?? `Gearbox answered ${res.status}.`;
      if (body?.code === "full" || body?.code === "too_big" || body?.code === "already_saved") {
        throw new UploadRefused(message, body.code);
      }
      throw new Error(message);
    }
    return (await res.json()) as T;
  }

  return {
    /** Tells Pit what it's doing. Says whether Pit answered. */
    async reportStatus(status: ReportedStatus): Promise<boolean> {
      const res = await call("/status", { method: "POST", body: JSON.stringify(status) }).catch(
        () => null,
      );
      return Boolean(res?.ok);
    },

    /**
     * Uploads a gzipped log in parts (Pit says how big), unless Pit already has it. Throws
     * UploadRefused when Pit won't take it, PitUnreachable when it can't be reached.
     */
    async upload(log: LogUpload): Promise<"uploaded" | "already there"> {
      const { gzipped, ...meta } = log;
      const started = await expectOk<{ id: number; exists: boolean; partSize?: number }>(
        await call("/uploads", {
          method: "POST",
          body: JSON.stringify({ ...meta, size: gzipped.length }),
        }),
      );
      if (started.exists) return "already there";
      const partSize = started.partSize ?? 10 * 1024 * 1024;
      const parts: { partNumber: number; etag: string }[] = [];
      for (let offset = 0, part = 1; offset < gzipped.length; offset += partSize, part++) {
        parts.push(
          await expectOk<{ partNumber: number; etag: string }>(
            await call(
              `/uploads/${started.id}/parts/${part}`,
              { method: "PUT", body: gzipped.subarray(offset, offset + partSize) },
              120_000,
            ),
          ),
        );
      }
      await expectOk(
        await call(`/uploads/${started.id}/complete`, {
          method: "POST",
          body: JSON.stringify({ parts }),
        }),
      );
      return "uploaded";
    },
  };
}
