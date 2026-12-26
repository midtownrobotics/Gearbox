// SPDX-License-Identifier: AGPL-3.0-only
import { teamAppUrlVia } from "./index.ts";
import { parseTeamId, teamLabel } from "./team-id.ts";
import {
  type TeamUiSettings,
  buttonTextColor,
  customTileKey,
  fillColor,
  teamAvatarUrl,
  teamUiLinkLabels,
} from "./team-ui.ts";

/** One theme's colors for an external app: the team's palette, its fill and the text on it. */
export type TeamLookColors = TeamUiSettings["light"] & { fill: string; onFill: string };

/**
 * A team as its pages show it, for its external apps (docs/roadmap/connections.md): ID's
 * `GET /connect/team` (with the apps the member can open) and the gateway's
 * `/.well-known/gearbox/team.json` on an app's own address (without them). Nothing here that the
 * team's own pages don't already show a signed-out visitor (G3ID's public `/team/ui`).
 */
export type TeamLook = {
  id: string;
  label: string;
  number: number | null;
  name: string;
  shortName: string;
  home: string;
  avatar: string | null;
  font: TeamUiSettings["displayFont"];
  /** Put the short name in front of an app's name in the bar ("G3 STATS"); off: "STATS". */
  prefixAppNames: boolean;
  defaultTheme: TeamUiSettings["defaultTheme"];
  colors: { light: TeamLookColors; dark: TeamLookColors };
  links: { key: string; name: string; url: string }[];
};

/** A team's look from its Team Appearance settings; `gateway` is the local dev gateway, if any. */
export function teamLook(
  teamId: string,
  settings: TeamUiSettings,
  gateway: string | undefined,
): TeamLook {
  const team = parseTeamId(teamId);
  const palette = (mode: "light" | "dark") => ({
    ...settings[mode],
    fill: fillColor(settings, mode),
    onFill: buttonTextColor(settings, mode),
  });
  return {
    id: teamId,
    label: teamLabel(teamId),
    number: team?.number ?? null,
    name: settings.name,
    shortName: settings.shortName,
    home: `${teamAppUrlVia(gateway, teamId, "portal")}/`,
    avatar: settings.useAvatar && team?.program === "frc" ? teamAvatarUrl(team.number) : null,
    font: settings.displayFont,
    prefixAppNames: settings.prefixAppNames !== false,
    defaultTheme: settings.defaultTheme,
    colors: { light: palette("light"), dark: palette("dark") },
    links: [
      ...(Object.keys(teamUiLinkLabels) as (keyof typeof teamUiLinkLabels)[])
        .filter((key) => settings.links[key] && !settings.hiddenLinks.includes(key))
        .map((key) => ({ key, name: teamUiLinkLabels[key], url: settings.links[key] })),
      ...settings.customLinks.map((link) => ({
        key: customTileKey(link.id),
        name: link.label,
        url: link.url,
      })),
    ],
  };
}
