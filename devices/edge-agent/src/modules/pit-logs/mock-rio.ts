// SPDX-License-Identifier: AGPL-3.0-only
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { Server, utils } from "ssh2";

// A stand-in roboRIO for the pit log downloader's tests and local dev: an SFTP server (user admin,
// no password) serving `dir` as the roboRIO's /, read-only. `freezeAfter` (bytes) makes the first
// connection stop answering mid-copy without closing, like a robot network that went away.
//
// Local dev: `pnpm --filter @g3/edge-agent mock-rio` serves .data/mock-rio on 127.0.0.1:2222 with
// two sample logs; mock.env's EDGE_PIT_RIO points the service at it.

type Stats = import("node:fs").Stats;
type Handle = { dir: string; names: string[]; done: boolean } | { fd: number };

export type MockRio = { port: number; connections: () => number; close: () => Promise<void> };

export function startMockRio(
  dir: string,
  { port = 0, freezeAfter = 0 }: { port?: number; freezeAfter?: number } = {},
): Promise<MockRio> {
  const root = resolve(dir);
  const local = (p: string) => join(root, posix.normalize(`/${p}`));
  const { STATUS_CODE, OPEN_MODE } = utils.sftp;
  const attrs = (st: Stats) => ({
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  });
  let connections = 0;
  // biome-ignore lint/suspicious/noExplicitAny: ssh2 has no types here
  const open = new Set<any>();

  const server = new Server(
    { hostKeys: [utils.generateKeyPairSync("ed25519").private] },
    // biome-ignore lint/suspicious/noExplicitAny: ssh2 has no types here
    (client: any) => {
      const number = ++connections;
      open.add(client);
      client.on("close", () => open.delete(client));
      let sent = 0;
      let frozen = false;
      client
        // biome-ignore lint/suspicious/noExplicitAny: ssh2 has no types here
        .on("authentication", (auth: any) => {
          const ok =
            auth.username === "admin" &&
            (auth.method === "none" || (auth.method === "password" && auth.password === ""));
          ok ? auth.accept() : auth.reject(["password", "none"]);
        })
        .on("ready", () => {
          // biome-ignore lint/suspicious/noExplicitAny: ssh2 has no types here
          client.on("session", (accept: any) => {
            // biome-ignore lint/suspicious/noExplicitAny: ssh2 has no types here
            accept().on("sftp", (acceptSftp: any) => {
              const sftp = acceptSftp();
              const handles = new Map<number, Handle>();
              let next = 0;
              const handle = (value: Handle) => {
                const buf = Buffer.alloc(4);
                buf.writeUInt32BE(next);
                handles.set(next++, value);
                return buf;
              };
              const get = (buf: Buffer) => handles.get(buf.readUInt32BE(0));
              const missing = (id: number) => sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
              sftp
                .on("OPENDIR", (id: number, path: string) => {
                  try {
                    sftp.handle(
                      id,
                      handle({ dir: local(path), names: readdirSync(local(path)), done: false }),
                    );
                  } catch {
                    missing(id);
                  }
                })
                .on("READDIR", (id: number, buf: Buffer) => {
                  const h = get(buf);
                  if (!h || !("names" in h) || h.done) return sftp.status(id, STATUS_CODE.EOF);
                  h.done = true;
                  sftp.name(
                    id,
                    h.names.map((filename) => ({
                      filename,
                      longname: filename,
                      attrs: attrs(statSync(join(h.dir, filename))),
                    })),
                  );
                })
                .on("OPEN", (id: number, path: string, flags: number) => {
                  if (flags & OPEN_MODE.WRITE)
                    return sftp.status(id, STATUS_CODE.PERMISSION_DENIED);
                  try {
                    sftp.handle(id, handle({ fd: openSync(local(path), "r") }));
                  } catch {
                    missing(id);
                  }
                })
                .on("READ", (id: number, buf: Buffer, offset: number, length: number) => {
                  const h = get(buf);
                  if (frozen) return;
                  if (!h || !("fd" in h)) return sftp.status(id, STATUS_CODE.FAILURE);
                  const data = Buffer.alloc(length);
                  const n = readSync(h.fd, data, 0, length, offset);
                  if (n === 0) return sftp.status(id, STATUS_CODE.EOF);
                  sent += n;
                  if (freezeAfter && number === 1 && sent >= freezeAfter) {
                    // Nothing more, at the transport too: keepalives go unanswered.
                    frozen = true;
                    client._sock.pause();
                    client._sock.write = () => true;
                    return;
                  }
                  sftp.data(id, data.subarray(0, n));
                })
                .on("FSTAT", (id: number, buf: Buffer) => {
                  const h = get(buf);
                  if (!h || !("fd" in h)) return sftp.status(id, STATUS_CODE.FAILURE);
                  sftp.attrs(id, attrs(fstatSync(h.fd)));
                })
                .on("STAT", (id: number, path: string) => {
                  try {
                    sftp.attrs(id, attrs(statSync(local(path))));
                  } catch {
                    missing(id);
                  }
                })
                .on("LSTAT", (id: number, path: string) => {
                  try {
                    sftp.attrs(id, attrs(lstatSync(local(path))));
                  } catch {
                    missing(id);
                  }
                })
                .on("CLOSE", (id: number, buf: Buffer) => {
                  const h = get(buf);
                  if (h && "fd" in h) closeSync(h.fd);
                  handles.delete(buf.readUInt32BE(0));
                  sftp.status(id, STATUS_CODE.OK);
                });
            });
          });
        })
        .on("error", () => {});
    },
  );

  return new Promise((resolvePort) => {
    server.listen(port, "127.0.0.1", () => {
      resolvePort({
        port: server.address().port,
        connections: () => connections,
        // A frozen connection never ends by itself: closed here, so the server can stop.
        close: () =>
          new Promise<void>((done) => {
            for (const client of open) client._sock.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * A small .wpilog: an enabled flag that's on from 10 s to 40 s of `seconds`, and `padding` bytes
 * of other data each second.
 */
export function sampleLog(seconds = 60, padding = 1000): Buffer {
  const record = (entry: number, timestamp: number, payload: Buffer) => {
    const head = Buffer.alloc(1 + 4 + 4 + 8);
    head[0] = 3 | (3 << 2) | (7 << 4);
    head.writeUInt32LE(entry, 1);
    head.writeUInt32LE(payload.length, 5);
    head.writeBigUInt64LE(BigInt(timestamp), 9);
    return Buffer.concat([head, payload]);
  };
  const start = (id: number, name: string, type: string) => {
    const n = Buffer.from(name);
    const t = Buffer.from(type);
    const payload = Buffer.alloc(1 + 4 + 4 + n.length + 4 + t.length + 4);
    let at = 0;
    payload[at++] = 0;
    payload.writeUInt32LE(id, at);
    at += 4;
    payload.writeUInt32LE(n.length, at);
    at += 4;
    n.copy(payload, at);
    at += n.length;
    payload.writeUInt32LE(t.length, at);
    at += 4;
    t.copy(payload, at);
    return payload;
  };
  const header = Buffer.alloc(12);
  header.write("WPILOG", 0, "latin1");
  header.writeUInt16LE(0x0100, 6);
  const parts = [
    header,
    record(0, 1_000_000, start(1, "/DriverStation/Enabled", "boolean")),
    record(0, 1_000_000, start(2, "/Data", "raw")),
  ];
  for (let s = 0; s < seconds; s++) {
    const t = 1_000_000 + s * 1_000_000;
    parts.push(record(1, t, Buffer.from([s >= 10 && s < 40 ? 1 : 0])));
    parts.push(record(2, t + 500, Buffer.alloc(padding, s % 256)));
  }
  return Buffer.concat(parts);
}

if (import.meta.main) {
  const dir = resolve(".data/mock-rio");
  mkdirSync(join(dir, "home/lvuser/logs"), { recursive: true });
  writeFileSync(join(dir, "home/lvuser/logs/akit_26-03-14_10-00-00_test_q1.wpilog"), sampleLog());
  writeFileSync(
    join(dir, "home/lvuser/logs/akit_26-03-14_11-00-00_test_q2.wpilog"),
    sampleLog(150),
  );
  const rio = await startMockRio(dir, { port: Number(process.env.PORT ?? 2222) });
  console.log(`Mock roboRIO on 127.0.0.1:${rio.port}, serving ${dir}`);
}
