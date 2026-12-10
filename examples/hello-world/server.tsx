// SPDX-License-Identifier: AGPL-3.0-only
// Hello World: the smallest external app for a Gearbox team.
//
// What it does:
//   1. Checks that every request came through Gearbox's gateway. Only the team's members get
//      through it: the gateway signs them in before anything reaches this server.
//   2. Reads who the member is from the gateway's X-Gearbox-Member header.
//   3. Shows Gearbox's team bar at the top (pages.tsx), so it looks like the team's other apps,
//      asking the platform API for the team with the member's token (X-Gearbox-Token).
//
// The full contract is apps/platform/docs/reference/external-apps.md.

import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HomePage, type Member, MessagePage, type Team } from "./pages.tsx";

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

const GEARBOX = "gearbox.localhost:8796"; // local Gearbox (`pnpm dev`); on the real one, its domain
const TEAM_API_URL = `http://id.${GEARBOX}/api/connect/team`; // the team, for the bar
// (On the real Gearbox, this starts with https:// instead.)

// Where this server listens: the server address you gave Manage Apps.
const PORT = 3002;

// The gateway secret Manage Apps showed when you added the app, from .env (kept out of git).
const GATEWAY_SECRET = process.env.GATEWAY_SECRET ?? "";
if (!GATEWAY_SECRET) throw new Error("Fill in .env (see example.env).");

type Req = IncomingMessage;
type Res = ServerResponse;

// ---------------------------------------------------------------------------------------------
// Who's asking: the gateway says, on every request
// ---------------------------------------------------------------------------------------------

/** Whether a request came through Gearbox's gateway: only it knows the gateway secret. */
function cameThroughGateway(req: Req) {
  const sent = Buffer.from(String(req.headers["x-gearbox-gateway"] ?? ""));
  const secret = Buffer.from(GATEWAY_SECRET);
  return sent.length === secret.length && timingSafeEqual(sent, secret);
}

/** The signed-in member. Trust it only once cameThroughGateway says yes. */
function memberOf(req: Req): Member {
  return JSON.parse(String(req.headers["x-gearbox-member"]));
}

// ---------------------------------------------------------------------------------------------
// The team: its name, colors and the apps this member can open, for the team bar
// ---------------------------------------------------------------------------------------------

async function teamOf(req: Req): Promise<Team | null> {
  const res = await fetch(TEAM_API_URL, {
    headers: { Authorization: `Bearer ${req.headers["x-gearbox-token"]}` },
  });
  return res.ok ? await res.json() : null;
}

// ---------------------------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------------------------

function render(res: Res, page: ReactNode, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html>${renderToStaticMarkup(page)}`);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://app");
  try {
    if (!cameThroughGateway(req)) {
      return render(
        res,
        <MessagePage>Open this app from your team's Gearbox address.</MessagePage>,
        403,
      );
    }
    if (url.pathname === "/") {
      return render(res, <HomePage member={memberOf(req)} team={await teamOf(req)} />);
    }
    render(
      res,
      <MessagePage>
        Not found. <a href="/">Home</a>
      </MessagePage>,
      404,
    );
  } catch (err) {
    console.error(err);
    render(res, <MessagePage>Something went wrong.</MessagePage>, 500);
  }
}).listen(PORT, () => console.log(`Hello World on port ${PORT}`));
