// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, requestTeamId } from "@g3/auth";
import { teamAppUrlVia } from "@g3/site-config";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createEdgeDb } from "../db";
import { edgeBoxes } from "../db/schema";
import { normalizeCode } from "../lib/box-key";
import {
  MAX_BUNDLE_BYTES,
  keepApproved,
  parseExternalId,
  readLimited,
  serverRequest,
} from "../lib/external-services";
import { installScript, refusalScript } from "../lib/install-script";
import { INVALID_CODE, usableCode } from "../lib/pairing";
import { ARCHES, type Arch, latestRelease } from "../lib/releases";
import { SERVICES, boxServices, optionsEnv } from "../lib/services";
import { teamService } from "../lib/team-services";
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
/** A service's name for people on the box ("Shop: Printing"; "Network" alone, not twice). */
const serviceLabel = (s: { appName: string; label: string }) =>
  s.label === s.appName ? s.label : `${s.appName}: ${s.label}`;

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

/**
 * The services a box runs (docs/roadmap/edge.md, E.4 and E.5), for its supervisor
 * (devices/edge-agent/src/core/supervisor.ts), with the box's key: the ones its team's admins chose
 * it for, each as its bundle in the latest release, with its options as the environment the
 * service gets. A service whose bundle isn't published is left out.
 */
export const agentServicesRouter = new Hono<AppEnv>()
  .get("/", requireAgentKey, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const [assigned, release] = await Promise.all([
      boxServices(db, teamId, c.get("boxId")),
      latestRelease(c.env.RELEASES),
    ]);
    const services = assigned.flatMap(({ service: id, options }) => {
      const service = SERVICES.get(id);
      const bundle = service && release?.services[service.bundle];
      if (!service || !release || !bundle) return [];
      return [
        {
          name: service.bundle,
          service: id,
          // How people know it (the box's status screen).
          label: serviceLabel(service),
          version: release.version,
          sha256: bundle.sha256,
          size: bundle.size,
          api: bundle.api,
          env: optionsEnv(service, options),
        },
      ];
    });
    // An external app's services only go to a box whose agent runs them apart from itself, as
    // their own user with only the permissions approved (docs/roadmap/connections.md, C.8).
    const sandbox = Number(c.req.header("X-G3-Agent-Sandbox") ?? 0) >= 1;
    const external = sandbox
      ? await Promise.all(
          assigned
            .filter(({ service: id }) => parseExternalId(id))
            .map(async ({ service: id, options }) => {
              const service = await teamService(c.env, teamId, id);
              const runs = service?.external?.runs;
              if (!service?.external || !runs) return null;
              await keepApproved(db, teamId, id, runs, service.external.approval);
              return {
                name: service.bundle,
                service: id,
                label: serviceLabel(service),
                version: runs.version,
                sha256: runs.sha256,
                size: runs.size,
                api: runs.api,
                env: optionsEnv(runs, options),
                external: { app: service.external.app.slug, permissions: runs.permissions },
              };
            }),
        )
      : [];
    return c.json({ services: [...services, ...external.filter((s) => s !== null)] });
  })
  .get("/:name/download", requireAgentKey, async (c) => {
    const name = c.req.param("name");
    if (name.startsWith("x-")) return externalBundle(c, name);
    const bundle = (await latestRelease(c.env.RELEASES))?.services[name];
    const res = bundle && (await download(c.env.RELEASES, bundle.key));
    return res || c.json({ error: NOT_PUBLISHED }, 404);
  });

/**
 * An external service's bundle, for a box that runs it: fetched from its app's server with the
 * gateway secret, and passed on only if its size and SHA-256 are the approved version's. Nothing
 * is kept here.
 */
async function externalBundle(c: Context<AppEnv>, name: string) {
  const teamId = c.get("teamId");
  const assigned = await boxServices(createEdgeDb(c.env.EDGE_DB), teamId, c.get("boxId"));
  for (const { service: id } of assigned) {
    if (!parseExternalId(id)) continue;
    const service = await teamService(c.env, teamId, id);
    const runs = service?.external?.runs;
    if (!service?.external || !runs || service.bundle !== name) continue;
    const res = await fetch(serverRequest(service.external.app, teamId, runs.bundle)).catch(
      () => null,
    );
    if (!res?.ok) return c.json({ error: "The app's server didn't give its bundle." }, 502);
    const bytes = await readLimited(res, Math.min(runs.size, MAX_BUNDLE_BYTES));
    if (!bytes || bytes.byteLength !== runs.size) {
      return c.json({ error: "The bundle isn't the size its app listed." }, 502);
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== runs.sha256)
      return c.json({ error: "The bundle isn't the one its app listed." }, 502);
    return new Response(bytes, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
      },
    });
  }
  return c.json({ error: "This box doesn't run that service." }, 404);
}

/** A report bigger than this isn't one the agent sent. */
const MAX_HARDWARE_BYTES = 16 * 1024;

/** What a box has (its agent's hardware report, devices/edge-agent/src/core/hardware.ts). */
export const hardwareRouter = new Hono<AppEnv>().post("/", requireAgentKey, async (c) => {
  const text = await c.req.text();
  if (text.length > MAX_HARDWARE_BYTES) return c.json({ error: "Too big." }, 413);
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
  } catch {
    return c.json({ error: "Not a hardware report." }, 400);
  }
  await createEdgeDb(c.env.EDGE_DB)
    .update(edgeBoxes)
    .set({ hardware: text, hardwareAt: Math.floor(Date.now() / 1000) })
    .where(inTeam(edgeBoxes, c.get("teamId"), eq(edgeBoxes.id, c.get("boxId"))))
    .run();
  return c.json({ ok: true });
});
