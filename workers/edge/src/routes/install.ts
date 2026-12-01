// SPDX-License-Identifier: AGPL-3.0-only
import { requestTeamId } from "@g3/auth";
import { teamAppUrlVia } from "@g3/site-config";
import { Hono } from "hono";
import { createEdgeDb } from "../db";
import { normalizeCode } from "../lib/box-key";
import { installScript, refusalScript } from "../lib/install-script";
import { INVALID_CODE, usableCode } from "../lib/pairing";
import { ARCHES, type Arch, latestRelease } from "../lib/releases";
import { requireAgentKey } from "../middleware/auth";
import type { AppEnv } from "../types";

const NOT_PUBLISHED = "No edge agent has been published yet. Try again after the next release.";

const script = (body: string) =>
  new Response(body, {
    headers: { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" },
  });

/**
 * Installing the agent on a blank box, with a pairing code from the Boxes page and no key yet:
 * `curl -fsSL <api>/agent/install/<code> | sudo bash` gets the install script
 * (lib/install-script.ts), which downloads the agent from /agent/download with the same code and
 * then pairs (routes/pair.ts), which uses the code up. On the team's own address, so a code only
 * installs for the team that made it. Neither route changes anything.
 */
export const installRouter = new Hono<AppEnv>()
  .get("/install/:code", async (c) => {
    const teamId = requestTeamId(c);
    const code = await usableCode(createEdgeDb(c.env.EDGE_DB), teamId, c.req.param("code"));
    // Answered as a script either way, so `curl | bash` says why instead of failing silently.
    if (!code) return script(refusalScript(INVALID_CODE));
    const release = await latestRelease(c.env.RELEASES);
    if (!release || Object.keys(release.builds).length === 0) {
      return script(refusalScript(NOT_PUBLISHED));
    }
    const apiUrl = `${teamAppUrlVia(c.env.LOCAL_GATEWAY_URL, teamId, "edge")}/api`;
    // As the page shows it, whatever the box typed (lib/pairing.ts takes either).
    const typed = normalizeCode(c.req.param("code"));
    const shown = `${typed.slice(0, 4)}-${typed.slice(4)}`;
    return script(installScript({ apiUrl, code: shown, release }));
  })
  .get("/download/:code/:arch", async (c) => {
    const teamId = requestTeamId(c);
    const arch = c.req.param("arch") as Arch;
    if (!ARCHES.includes(arch)) return c.json({ error: "No build for that kind of box." }, 404);
    if (!(await usableCode(createEdgeDb(c.env.EDGE_DB), teamId, c.req.param("code")))) {
      return c.json({ error: INVALID_CODE }, 403);
    }
    const build = (await latestRelease(c.env.RELEASES))?.builds[arch];
    const res = build && (await download(c.env.RELEASES, build.key));
    return res || c.json({ error: NOT_PUBLISHED }, 404);
  });

/** A build from the bucket, as a download. */
async function download(bucket: R2Bucket, key: string) {
  const object = await bucket.get(key);
  if (!object) return null;
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      "Content-Disposition": 'attachment; filename="g3-edge-agent"',
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Updating a paired box (its key): `g3-edge-agent update` (the box's root updater) asks for the
 * latest build for its kind of box, then downloads it and checks its hash
 * (devices/edge-agent/src/core/update.ts). Any of the team's boxes, not only the main one.
 */
export const releaseRouter = new Hono<AppEnv>()
  .get("/:arch", requireAgentKey, async (c) => {
    const arch = c.req.param("arch") as Arch;
    const release = await latestRelease(c.env.RELEASES);
    const build = ARCHES.includes(arch) ? release?.builds[arch] : undefined;
    if (!release || !build) return c.json({ error: NOT_PUBLISHED }, 404);
    return c.json({ version: release.version, sha256: build.sha256, size: build.size });
  })
  .get("/:arch/download", requireAgentKey, async (c) => {
    const arch = c.req.param("arch") as Arch;
    const build = ARCHES.includes(arch)
      ? (await latestRelease(c.env.RELEASES))?.builds[arch]
      : undefined;
    const res = build && (await download(c.env.RELEASES, build.key));
    return res || c.json({ error: NOT_PUBLISHED }, 404);
  });
