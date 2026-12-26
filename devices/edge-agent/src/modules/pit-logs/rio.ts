// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { NodeSSH } from "node-ssh";
import { type LogRecord, type LogStore, recordFor } from "./store";

// Copying match logs off the roboRIO over SFTP (user admin, no password). A link that goes quiet
// mid-copy never ends ssh2's getFile on its own, in Bun or Node (docs/roadmap/pit-log-service.md,
// "What P.1 found"), so each copy is raced against a watchdog: no progress for STALL_MS, or the
// caller giving up (the robot's network gone), fails it at once, destroys the connection and
// deletes the .part. getFile itself is kept: it reads many chunks at once, where a stream copy is
// about 100 times slower.

/** Where AdvantageKit writes logs on a roboRIO: a USB stick, else its own storage. */
export const RIO_LOG_DIRS = ["/u/logs", "/home/lvuser/logs"];
/** A copy that moves no bytes for this long is stopped, and tried again at the next check. */
export const STALL_MS = 30_000;

export type RioAddress = { host: string; port: number };

export type CopyResult = {
  /** Reached the roboRIO and listed its logs. */
  reached: boolean;
  /** Log ids on the roboRIO, when every folder was read. */
  onRio: string[] | null;
  copied: LogRecord[];
};

type Hooks = {
  /** Still worth going on (the robot's network is there). */
  keepGoing: () => boolean;
  onCopying: (ids: string[]) => void;
  log: (message: string) => void;
  /** Stop copying (the box's disk is nearly full). */
  mayCopy: () => boolean;
};

class Abandoned extends Error {}

type Listing = { filename: string };

/** Lists the roboRIO's logs and copies those the store doesn't have, one at a time. */
export async function copyFromRio(
  rio: RioAddress,
  store: LogStore,
  hooks: Hooks,
  stallMs = STALL_MS,
): Promise<CopyResult> {
  const ssh = new NodeSSH();
  try {
    await ssh.connect({
      host: rio.host,
      port: rio.port,
      username: "admin",
      password: "",
      readyTimeout: 10_000,
      keepaliveInterval: 5_000,
      keepaliveCountMax: 3,
    });
  } catch {
    return { reached: false, onRio: null, copied: [] };
  }
  const copied: LogRecord[] = [];
  const onRio: string[] = [];
  let whole = true;
  try {
    const sftp = await ssh.requestSFTP();
    for (const dir of RIO_LOG_DIRS) {
      const names = await new Promise<string[] | null>((resolve) =>
        sftp.readdir(dir, (err: Error | undefined, list: Listing[]) =>
          resolve(err ? null : list.map((item) => item.filename)),
        ),
      );
      if (!names) continue;
      for (const filename of names.sort()) {
        const found = recordFor(filename, dir, Date.now());
        if (!found) continue;
        onRio.push(found.id);
        if (store.find(found.id)) continue;
        if (!hooks.keepGoing() || !hooks.mayCopy()) {
          whole = false;
          continue;
        }
        hooks.onCopying([found.id]);
        hooks.log(`Copying ${found.name} off the robot.`);
        try {
          await copyOne(ssh, found, store, hooks, stallMs);
          store.logs.push(found);
          store.save();
          copied.push(found);
        } catch (err) {
          hooks.log(
            err instanceof Abandoned
              ? `Copying ${found.name} stopped: the robot's network is gone.`
              : `Couldn't copy ${found.name} off the robot. Trying again soon.`,
          );
          whole = false;
          // The connection is gone with it: the rest wait for the next check.
          if (!ssh.isConnected()) return { reached: true, onRio: null, copied };
        } finally {
          hooks.onCopying([]);
        }
      }
    }
  } catch (err) {
    hooks.log(`Couldn't read the robot's logs: ${err instanceof Error ? err.message : err}`);
    return { reached: true, onRio: null, copied };
  } finally {
    ssh.connection?.destroy();
  }
  return { reached: true, onRio: whole ? onRio : null, copied };
}

async function copyOne(
  ssh: NodeSSH,
  log: LogRecord,
  store: LogStore,
  hooks: Hooks,
  stallMs: number,
) {
  const path = store.pathOf(log);
  const part = `${path}.part`;
  mkdirSync(dirname(path), { recursive: true });
  let last = Date.now();
  let fail!: (err: Error) => void;
  const stopped = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const watchdog = setInterval(
    () => {
      if (!hooks.keepGoing()) fail(new Abandoned());
      else if (Date.now() - last > stallMs) fail(new Error("stalled"));
    },
    Math.min(1000, stallMs / 2),
  );
  const copy = ssh.getFile(part, log.rioPath, null, {
    step: () => {
      last = Date.now();
    },
  });
  // It may settle after the race is lost, or never.
  copy.catch(() => {});
  try {
    await Promise.race([copy, stopped]);
    renameSync(part, path);
  } catch (err) {
    ssh.connection?.destroy();
    rmSync(part, { force: true });
    throw err;
  } finally {
    clearInterval(watchdog);
  }
}
