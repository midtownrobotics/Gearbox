// SPDX-License-Identifier: AGPL-3.0-only
import pkg from "../../package.json";

/** Set at build time by `publish-edge-agent --env local` (a dev version, so each one is newer). */
declare const __AGENT_VERSION__: string | undefined;

export const AGENT_VERSION: string =
  typeof __AGENT_VERSION__ === "string" ? __AGENT_VERSION__ : pkg.version;
