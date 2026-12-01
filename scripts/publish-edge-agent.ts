// SPDX-License-Identifier: AGPL-3.0-only
// Publishes the edge agent for boxes to install (docs/roadmap/edge.md, E.3): builds it for each
// target with Bun and uploads the builds, then agent/latest.json naming them, to Edge's private
// RELEASES bucket. The edge worker hands them to a box with a pairing code
// (workers/edge/src/routes/install.ts). Run by deploy.yml after the workers deploy:
//   node scripts/publish-edge-agent.ts --env production|staging|local [--force]
// `local` puts it in the local dev edge worker's bucket (start `pnpm dev` after), so the Add a box
// page's command works against your dev servers.
// It does nothing when the bucket already has this version (--force uploads it again). Needs Bun,
// and Wrangler's login or CLOUDFLARE_API_TOKEN.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { root, scratch, wranglerLive, wranglerOutput } from "./lib/wrangler.ts";

const args = process.argv.slice(2);
const environment = args[args.indexOf("--env") + 1];
if (args.indexOf("--env") === -1 || !["production", "staging", "local"].includes(environment)) {
  throw new Error("Say which: --env production, staging or local");
}
const force = args.includes("--force");
const bucket = environment === "staging" ? "g3-edge-releases-staging" : "g3-edge-releases";
const local = environment === "local";
/** Where Wrangler runs: the edge worker's folder for its local bucket. */
const where = local ? { cwd: join(root, "workers/edge") } : {};
/** Wrangler's flag for which bucket: the dev server's or Cloudflare's. */
const storage = local ? "--local" : "--remote";

const agentDir = join(root, "devices/edge-agent");
const { version } = JSON.parse(readFileSync(join(agentDir, "package.json"), "utf8")) as {
  version: string;
};

/** Bun's target for each `uname -m` the install script knows (lib/releases.ts' ARCHES). */
const TARGETS = { arm64: "bun-linux-arm64", x64: "bun-linux-x64" } as const;

function published(): string | null {
  try {
    const raw = wranglerOutput(
      ["r2", "object", "get", `${bucket}/agent/latest.json`, "--pipe", storage],
      { quiet: true, ...where },
    );
    return (JSON.parse(raw) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

if (!force && published() === version) {
  console.log(`The edge agent ${version} is already published to ${bucket}.`);
  process.exit(0);
}

const builds: Record<string, { key: string; sha256: string; size: number }> = {};
for (const [arch, target] of Object.entries(TARGETS)) {
  const file = join(agentDir, "dist", `g3-edge-agent-linux-${arch}`);
  execFileSync(
    "bun",
    ["build", "src/index.ts", "--compile", `--target=${target}`, "--outfile", file],
    { cwd: agentDir, stdio: "inherit" },
  );
  const key = `agent/${version}/g3-edge-agent-linux-${arch}`;
  builds[arch] = {
    key,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    size: statSync(file).size,
  };
  wranglerLive(
    [
      "r2",
      "object",
      "put",
      `${bucket}/${key}`,
      "--file",
      file,
      "--content-type",
      "application/octet-stream",
      storage,
    ],
    { timeoutMs: 10 * 60_000, ...where },
  );
}

// Last, so a box is never sent to a build that isn't there yet.
const latest = join(scratch, "latest.json");
writeFileSync(latest, `${JSON.stringify({ version, builds }, null, 2)}\n`);
wranglerLive(
  [
    "r2",
    "object",
    "put",
    `${bucket}/agent/latest.json`,
    "--file",
    latest,
    "--content-type",
    "application/json",
    storage,
  ],
  where,
);
console.log(`Published the edge agent ${version} to ${bucket}.`);
