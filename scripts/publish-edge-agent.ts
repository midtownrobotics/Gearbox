// SPDX-License-Identifier: AGPL-3.0-only
// Publishes the edge agent for boxes to install (docs/roadmap/edge.md, E.3, E.4): builds it for
// each target, and each service's bundle (src/services/<name>.ts), with Bun and uploads them, then
// agent/latest.json naming them, to Edge's private
// RELEASES bucket. The edge worker hands them to a box with a pairing code
// (workers/edge/src/routes/install.ts). Run by deploy.yml after the workers deploy:
//   node scripts/publish-edge-agent.ts --env production|staging|local [--force]
// `local` puts it in the local dev edge worker's bucket (start `pnpm dev` after), so the Add a box
// page's command works against your dev servers; it's a dev version, so boxes there can update.
// It does nothing when the bucket already has this version (--force uploads it again). Needs Bun,
// and Wrangler's login or CLOUDFLARE_API_TOKEN.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { SERVICE_API } from "../devices/edge-agent/src/core/service-api.ts";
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
const { version: released } = JSON.parse(readFileSync(join(agentDir, "package.json"), "utf8")) as {
  version: string;
};
// A local publish gets a dev version, newer each time, so a box on your dev server is offered an
// update (Boxes page) without a release. It's built into the agent and bundles (core/version.ts).
const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const version = local ? `${released}-dev.${stamp}` : released;
const define = local ? [`--define=__AGENT_VERSION__=${JSON.stringify(version)}`] : [];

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

/** Uploads one file to the bucket. */
function put(key: string, file: string, contentType: string) {
  wranglerLive(
    [
      "r2",
      "object",
      "put",
      `${bucket}/${key}`,
      "--file",
      file,
      "--content-type",
      contentType,
      storage,
    ],
    { timeoutMs: 10 * 60_000, ...where },
  );
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

// The agent, one build per kind of box.
const builds: Record<string, { key: string; sha256: string; size: number }> = {};
for (const [arch, target] of Object.entries(TARGETS)) {
  const file = join(agentDir, "dist", `g3-edge-agent-linux-${arch}`);
  execFileSync(
    "bun",
    ["build", "src/index.ts", "--compile", `--target=${target}`, ...define, "--outfile", file],
    { cwd: agentDir, stdio: "inherit" },
  );
  const key = `agent/${version}/g3-edge-agent-linux-${arch}`;
  builds[arch] = { key, sha256: sha256(file), size: statSync(file).size };
  put(key, file, "application/octet-stream");
}

/**
 * The packages a bundle leaves to be found when it runs (Bun's metafile). A box runs it with no
 * node_modules, and Bun tries to download a missing package, which a box's read-only disk turns
 * into the service failing to start. Built-in modules and native add-ons (by path) are fine.
 */
function packagesIn(metafile: string) {
  const builtin = new Set(builtinModules);
  const meta = JSON.parse(readFileSync(metafile, "utf8")) as {
    inputs: Record<string, { imports?: { path: string; external?: boolean }[] }>;
  };
  const names = new Set<string>();
  for (const input of Object.values(meta.inputs)) {
    for (const { path, external } of input.imports ?? []) {
      if (!external || path.startsWith(".") || path.startsWith("/")) continue;
      if (path.startsWith("node:") || path.startsWith("bun:") || builtin.has(path)) continue;
      names.add(path);
    }
  }
  return [...names];
}

// One bundle per service, for every kind of box: what the supervisor downloads and runs.
const services: Record<string, { key: string; sha256: string; size: number; api: number }> = {};
for (const entry of readdirSync(join(agentDir, "src/services"))) {
  const name = entry.replace(/\.ts$/, "");
  if (name === entry || entry.endsWith(".test.ts")) continue;
  const file = join(agentDir, "dist", "services", `${name}.js`);
  execFileSync(
    "bun",
    [
      "build",
      `src/services/${entry}`,
      "--target=bun",
      "--minify",
      // ssh2's native add-ons, which it tries and goes on without (pit-logs). They're required by
      // relative path, so nothing is downloaded; its `cpu-features` is a stub (tsconfig.json).
      "--external",
      "*.node",
      ...define,
      "--outfile",
      file,
      `--metafile=${file}.meta.json`,
    ],
    { cwd: agentDir, stdio: "inherit" },
  );
  const imported = packagesIn(`${file}.meta.json`);
  if (imported.length) {
    throw new Error(`The ${name} bundle imports ${imported.join(", ")}: bundle it or stub it.`);
  }
  const key = `agent/${version}/services/${name}.js`;
  services[name] = { key, sha256: sha256(file), size: statSync(file).size, api: SERVICE_API };
  put(key, file, "text/javascript");
}

// Last, so a box is never sent to a build that isn't there yet.
const latest = join(scratch, "latest.json");
writeFileSync(latest, `${JSON.stringify({ version, builds, services }, null, 2)}\n`);
put("agent/latest.json", latest, "application/json");
console.log(`Published the edge agent ${version} to ${bucket}.`);
