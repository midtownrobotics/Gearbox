// SPDX-License-Identifier: AGPL-3.0-only
import barScript from "@g3/team-bar/bar";
import fontBase64 from "@g3/team-bar/font";

// The team bar for a team's external apps (docs/roadmap/connections.md): `<gearbox-bar>`, which is
// @g3/ui's own AppNavBar built into one script by packages/team-bar (the gateway's scripts make it
// first), served as it is at /.well-known/gearbox/bar.js on each app's own address. Its wordmark
// font (Agency FB, packages/ui's) is beside it at /.well-known/gearbox/agency-fb.ttf.

export const TEAM_BAR_SCRIPT: string = barScript;

/** The script's version, for browsers to check theirs against on every page (FNV-1a of it). */
export const TEAM_BAR_ETAG = (() => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < barScript.length; i++) {
    hash = Math.imul(hash ^ barScript.charCodeAt(i), 0x01000193);
  }
  return `"${(hash >>> 0).toString(36)}-${barScript.length.toString(36)}"`;
})();

export const TEAM_BAR_FONT: Uint8Array = Uint8Array.from(atob(fontBase64), (ch) =>
  ch.charCodeAt(0),
);
