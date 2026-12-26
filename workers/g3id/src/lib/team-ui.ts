// SPDX-License-Identifier: AGPL-3.0-only
import {
  type CustomLink,
  type TeamUiColors,
  type TeamUiSettings,
  builtInBrandColor,
  buttonTextChoices,
  completeAppOrder,
  defaultTeamUiSettings,
  isCustomLinkId,
  isExternalTileKey,
  isHexColor,
  isPortalTileKey,
  maxCustomLinks,
  maxExternalTiles,
  teamUiDefaults,
  withHueOf,
} from "@g3/site-config";
import { eq } from "drizzle-orm";
import type { Db } from "../db";
import { teamUiSettings, teams } from "../db/schema";
import type { AppEnv } from "../types";

const fields: (keyof TeamUiColors)[] = [
  "page",
  "surface",
  "inset",
  "line",
  "text",
  "muted",
  "accent",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isColors(value: unknown): value is TeamUiColors {
  return (
    isRecord(value) &&
    fields.every((field) => {
      const color = value[field];
      return typeof color === "string" && isHexColor(color);
    })
  );
}

/** A choice of button text for each theme, and nothing else. */
function isButtonText(value: unknown): value is TeamUiSettings["buttonText"] {
  return (
    isRecord(value) &&
    hasKeys(value, ["light", "dark"]) &&
    Object.values(value).every((choice) => (buttonTextChoices as unknown[]).includes(choice))
  );
}

function isLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 500) return false;
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** A team's own link: a short id, a name and an HTTPS address. */
function isCustomLink(value: unknown): value is CustomLink {
  return (
    isRecord(value) &&
    hasKeys(value, ["id", "label", "url"]) &&
    isCustomLinkId(value.id) &&
    typeof value.label === "string" &&
    value.label.trim().length > 0 &&
    value.label.length <= 40 &&
    isLink(value.url) &&
    !!value.url
  );
}

/** Reject extra keys too, so an older editor cannot silently overwrite future settings. */
function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

export function isTeamUiSettings(value: unknown): value is TeamUiSettings {
  if (!isRecord(value) || !hasKeys(value, Object.keys(defaultTeamUiSettings))) return false;
  if (!isRecord(value.links) || !hasKeys(value.links, Object.keys(defaultTeamUiSettings.links)))
    return false;
  return (
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    value.name.length <= 100 &&
    typeof value.shortName === "string" &&
    value.shortName.trim().length > 0 &&
    value.shortName.length <= 24 &&
    typeof value.useAvatar === "boolean" &&
    typeof value.prefixAppNames === "boolean" &&
    ["Agency FB", "Ubuntu", "system-ui"].includes(String(value.displayFont)) &&
    ["system", "light", "dark"].includes(String(value.defaultTheme)) &&
    typeof value.linkAccents === "boolean" &&
    isColors(value.light) &&
    isColors(value.dark) &&
    isButtonText(value.buttonText) &&
    Array.isArray(value.hiddenLinks) &&
    new Set(value.hiddenLinks).size === value.hiddenLinks.length &&
    value.hiddenLinks.every(
      (key) =>
        typeof key === "string" &&
        Object.prototype.hasOwnProperty.call(defaultTeamUiSettings.links, key),
    ) &&
    Object.values(value.links).every(isLink) &&
    Array.isArray(value.customLinks) &&
    value.customLinks.length <= maxCustomLinks &&
    value.customLinks.every(isCustomLink) &&
    new Set(value.customLinks.map((link) => link.id)).size === value.customLinks.length &&
    // Every tile of Portal's grid (its custom links' too), once each, in the team's order.
    Array.isArray(value.appOrder) &&
    value.appOrder.every(isPortalTileKey) &&
    // Its external apps' tiles: G3ID doesn't know the team's apps, so only how many.
    value.appOrder.filter(isExternalTileKey).length <= maxExternalTiles &&
    completeAppOrder(value.appOrder, value.customLinks).length === value.appOrder.length &&
    new Set(value.appOrder).size === value.appOrder.length
  );
}

/** The default dark accent now, and when records still had `primaryColor` (still stored). */
const unchosenDarkAccents = new Set(["#e8677c", defaultTeamUiSettings.dark.accent]);

/**
 * A record saved when the brand color was a setting of its own (`primaryColor`), as one saved
 * now, where the light accent is the brand color. A brand color the team chose becomes its light
 * accent, so its buttons, links and icons stay the color they were; a dark accent it never chose
 * is turned to that color's hue. The built-in brand color meant "not chosen": the accents stay
 * as saved.
 */
function withoutPrimaryColor(value: Record<string, unknown>): Record<string, unknown> {
  if (!("primaryColor" in value)) return value;
  const { primaryColor, ...rest } = value;
  const { light, dark } = rest;
  if (
    typeof primaryColor !== "string" ||
    !isHexColor(primaryColor) ||
    primaryColor.toLowerCase() === builtInBrandColor ||
    !isColors(light) ||
    !isColors(dark)
  )
    return rest;
  const darkUnchosen = unchosenDarkAccents.has(dark.accent.toLowerCase());
  return {
    ...rest,
    light: { ...light, accent: primaryColor },
    dark: darkUnchosen ? { ...dark, accent: withHueOf(dark.accent, primaryColor) } : dark,
  };
}

/**
 * A stored record, with `defaults` (the team's, teamUiDefaults) filling links and settings added
 * since it was saved, without losing its branding or its explicitly empty links. Writes still need
 * the full current schema, and unknown keys stay invalid.
 */
export function readTeamUiSettings(
  json: string | undefined,
  defaults: TeamUiSettings = defaultTeamUiSettings,
): TeamUiSettings {
  if (!json) return defaults;
  try {
    const value: unknown = JSON.parse(json);
    if (!isRecord(value) || !isRecord(value.links)) return defaults;
    const { logoUrl, ...stored } = withoutPrimaryColor(value);
    const storedLinks = value.links;
    const customLinks = Array.isArray(value.customLinks) ? value.customLinks : [];
    const settings = {
      ...stored,
      // Saved when a team gave its logo's address: a team that had a logo shows its avatar.
      useAvatar:
        "useAvatar" in stored ? stored.useAvatar : typeof logoUrl === "string" && !!logoUrl,
      // Saved before the prefix could be turned off: on.
      prefixAppNames: "prefixAppNames" in stored ? stored.prefixAppNames : defaults.prefixAppNames,
      linkAccents: "linkAccents" in stored ? stored.linkAccents : defaults.linkAccents,
      // Saved before button text was a choice: automatic.
      buttonText: "buttonText" in stored ? stored.buttonText : defaults.buttonText,
      // Links there are now, from the record when it has them; a link that's gone (FRCTools
      // Orders, FRCBOM) is dropped.
      links: Object.fromEntries(
        Object.entries(defaults.links).map(([key, url]) => [
          key,
          key in storedLinks ? storedLinks[key] : url,
        ]),
      ),
      hiddenLinks: Array.isArray(value.hiddenLinks)
        ? value.hiddenLinks.filter(
            (key) =>
              typeof key === "string" && Object.prototype.hasOwnProperty.call(defaults.links, key),
          )
        : [],
      // Saved before custom links: none.
      customLinks,
      // Saved before the grid could be reordered: the default order. Saved before a tile
      // existed: that tile in its default place.
      appOrder: Array.isArray(value.appOrder)
        ? completeAppOrder(value.appOrder, customLinks.filter(isCustomLink))
        : defaults.appOrder,
    };
    return isTeamUiSettings(settings) ? settings : defaults;
  } catch {
    return defaults;
  }
}

/** A team's appearance: what its admins saved, or its defaults (its own name and number). */
export async function loadTeamUi(db: Db, teamId: string) {
  const [row, team] = await Promise.all([
    db
      .select({ settingsJson: teamUiSettings.settingsJson, updatedAt: teamUiSettings.updatedAt })
      .from(teamUiSettings)
      .where(eq(teamUiSettings.teamId, teamId))
      .get(),
    db.select({ name: teams.name }).from(teams).where(eq(teams.id, teamId)).get(),
  ]);
  const defaults = teamUiDefaults(teamId, team?.name);
  return {
    settings: row ? readTeamUiSettings(row.settingsJson, defaults) : defaults,
    defaults,
    updatedAt: row?.updatedAt ?? null,
  };
}

/**
 * The team's name changed in its Team Appearance: G3ID's copy of the team and the platform's
 * registry take it too, so every page and the operators' console call the team what it calls
 * itself. The platform's copy is best effort: a save is never refused because it couldn't be told.
 */
export async function renameTeam(
  env: AppEnv["Bindings"],
  db: Db,
  teamId: string,
  name: string,
): Promise<void> {
  await db
    .update(teams)
    .set({ name, updatedAt: Math.floor(Date.now() / 1000) })
    .where(eq(teams.id, teamId));
  if (!env.PLATFORM) return;
  try {
    const res = await env.PLATFORM.fetch(
      new Request(`http://platform/api/internal/teams/${encodeURIComponent(teamId)}/name`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      }),
    );
    if (!res.ok) console.error("[rename] platform", res.status, await res.text().catch(() => ""));
  } catch (err) {
    console.error("[rename] platform", err);
  }
}
