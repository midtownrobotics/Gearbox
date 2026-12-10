// SPDX-License-Identifier: AGPL-3.0-only

// The agent's builds, in the private RELEASES bucket. Each deploy publishes the agent's current
// version (scripts/publish-edge-agent.ts): one build per target and one bundle per service under
// agent/<version>/, and agent/latest.json naming them. Boxes download them through the worker
// (routes/install.ts), so the bucket has no public address.

export const LATEST_KEY = "agent/latest.json";

/** What `uname -m` says, as the build it needs. */
export const ARCHES = ["arm64", "x64"] as const;
export type Arch = (typeof ARCHES)[number];

export interface AgentBuild {
  /** Its key in the bucket. */
  key: string;
  /** SHA-256 of the file (hex), which the install script checks. */
  sha256: string;
  size: number;
}

/** A service's bundle (docs/roadmap/edge.md, E.4): one file for every kind of box. */
export interface ServiceBundle extends AgentBuild {
  /** The supervisor ↔ service API it speaks (devices/edge-agent/src/core/service.ts). */
  api: number;
}

export interface AgentRelease {
  version: string;
  builds: Partial<Record<Arch, AgentBuild>>;
  /** By service name (network, print, lookup, drive, switch). */
  services: Record<string, ServiceBundle>;
}

const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The latest published release, or null if none has been (or it doesn't read right). */
export async function latestRelease(bucket: R2Bucket): Promise<AgentRelease | null> {
  const object = await bucket.get(LATEST_KEY);
  if (!object) return null;
  const raw = (await object.json().catch(() => null)) as AgentRelease | null;
  if (!raw || typeof raw.version !== "string" || !VERSION.test(raw.version)) return null;
  const builds: AgentRelease["builds"] = {};
  for (const arch of ARCHES) {
    const build = raw.builds?.[arch];
    if (
      build &&
      typeof build.key === "string" &&
      typeof build.sha256 === "string" &&
      SHA256.test(build.sha256) &&
      typeof build.size === "number"
    ) {
      builds[arch] = { key: build.key, sha256: build.sha256, size: build.size };
    }
  }
  const services: AgentRelease["services"] = {};
  for (const [name, bundle] of Object.entries(raw.services ?? {})) {
    if (
      /^[a-z][a-z0-9-]{0,30}$/.test(name) &&
      typeof bundle?.key === "string" &&
      typeof bundle.sha256 === "string" &&
      SHA256.test(bundle.sha256) &&
      typeof bundle.size === "number" &&
      typeof bundle.api === "number"
    ) {
      services[name] = {
        key: bundle.key,
        sha256: bundle.sha256,
        size: bundle.size,
        api: bundle.api,
      };
    }
  }
  return { version: raw.version, builds, services };
}
