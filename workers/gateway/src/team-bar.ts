// SPDX-License-Identifier: AGPL-3.0-only
import { site } from "@g3/site-config";
import agencyFont from "../../../packages/ui/src/fonts/agency-fb.ttf";
import barSource from "./team-bar.client.js";

// The team bar for a team's external apps (docs/roadmap/connections.md): `<gearbox-bar>`, written
// in src/team-bar.client.js and served as it is at /.well-known/gearbox/bar.js on each app's own
// address, with Gearbox's source address filled in. Its wordmark font (Agency FB, as on Gearbox's
// own pages) is beside it at /.well-known/gearbox/agency-fb.ttf.

export const TEAM_BAR_SCRIPT = barSource.replace(
  '"__GEARBOX_SOURCE_URL__"',
  JSON.stringify(site.sourceUrl),
);

export const TEAM_BAR_FONT = agencyFont;
