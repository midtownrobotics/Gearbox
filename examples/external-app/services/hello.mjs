// SPDX-License-Identifier: AGPL-3.0-only
// The example app's box service, "hello": one file a team's edge box runs with Bun, in its own
// sandbox (see "Box services" in apps/platform/docs/reference/external-apps.md). The app's server
// lists it in /.well-known/gearbox/services.json and serves this file as its bundle.
//
// What it can do:
//   GET  /__status      the box asks how it's doing (every service answers this)
//   GET  /hello?name=   a greeting from the box: the app calls it with `edge:own`
//   POST /report        the box sends a report to the app (a call out), and answers what the app said
// When it starts it also tells the app, with a call out to /started.
//
// To try it on your computer, without a box:
//   EDGE_SERVICE_API=1 EDGE_SERVICE_SOCKET=/tmp/hello.sock bun examples/external-app/services/hello.mjs
//   curl --unix-socket /tmp/hello.sock "http://box/hello?name=Ada"

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

// The service API this file is built for. A box that speaks another one needs its agent updated:
// exit code 3 tells it so.
const API = 1;
if (process.env.EDGE_SERVICE_API !== String(API)) {
  console.error(`hello: the box speaks service API ${process.env.EDGE_SERVICE_API}, not ${API}.`);
  process.exit(3);
}

// Its option (services.json's `options`), chosen per box by an admin.
const GREETING = process.env.EDGE_HELLO_GREETING || "Hello";

// Its own folder, kept between restarts (removed with the service). Not set when tried by hand.
const COUNT_FILE = process.env.STATE_DIRECTORY
  ? join(process.env.STATE_DIRECTORY, "count.json")
  : null;
let greeted =
  COUNT_FILE && existsSync(COUNT_FILE) ? JSON.parse(readFileSync(COUNT_FILE, "utf8")) : 0;
const startedAt = new Date().toISOString();

/**
 * A call out to the app's server: the box's agent adds the box's key and sends it through Gearbox
 * to `<server>/gearbox/edge/hello/<path>`. The service never holds the key.
 */
function callOut(path, body) {
  const socket = process.env.EDGE_AGENT_SOCKET;
  if (!socket) return Promise.reject(new Error("No EDGE_AGENT_SOCKET: not running on a box."));
  return fetch(`http://agent/out${path}`, {
    method: "POST",
    unix: socket,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const socket = process.env.EDGE_SERVICE_SOCKET;
rmSync(socket, { force: true });

Bun.serve({
  unix: socket,
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/__status") {
      return Response.json({ startedAt, greeting: GREETING, greeted });
    }

    if (url.pathname === "/hello" && request.method === "GET") {
      greeted += 1;
      if (COUNT_FILE) writeFileSync(COUNT_FILE, JSON.stringify(greeted));
      const name = url.searchParams.get("name") || "there";
      return Response.json({ message: `${GREETING}, ${name}!`, box: hostname(), greeted });
    }

    if (url.pathname === "/report" && request.method === "POST") {
      try {
        const res = await callOut("/report", { box: hostname(), greeted, startedAt });
        return Response.json({ sent: true, appAnswered: res.status, app: await res.json() });
      } catch (err) {
        return Response.json({ sent: false, error: String(err) }, { status: 502 });
      }
    }

    return Response.json({ error: "Not found." }, { status: 404 });
  },
});

console.log(`hello: serving on ${socket}`);
callOut("/started", { box: hostname(), startedAt }).catch((err) =>
  console.error(`hello: couldn't tell the app it started: ${err}`),
);
