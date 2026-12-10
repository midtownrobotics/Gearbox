// SPDX-License-Identifier: AGPL-3.0-only
import {
  type TeamUiSettings,
  brandColor,
  builtInBrandColor,
  buttonTextColor,
  contrastRatio,
  defaultAppOrder,
  defaultTeamUiSettings,
  fillColor,
  hexToHsv,
  hsvToHex,
  teamAvatarUrl,
  teamKey,
  teamLinks,
  teamUiDefaults,
  withHueOf,
} from "@g3/site-config";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db";
import { teamUiSettings } from "../src/db/schema";
import { readTeamUiSettings } from "../src/lib/team-ui";
import { createTeam, createUser, g3id, sessionCookie, testEnv } from "./helpers";

/** What pages are sent: the settings, and the brand color for pages loaded before it was the accent. */
const served = (settings: TeamUiSettings) => ({
  ...settings,
  primaryColor: brandColor(settings),
});

describe("team UI settings", () => {
  it("serves current team defaults publicly", async () => {
    const response = await g3id("/team/ui");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(served(defaultTeamUiSettings));
    // The default accent keeps the built-in palette and icons.
    expect(brandColor(defaultTeamUiSettings)).toBe(builtInBrandColor);
  });

  it("only lets an active admin save them, and reflects the saved settings", async () => {
    const member = await sessionCookie(await createUser());
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const settings = {
      ...defaultTeamUiSettings,
      name: "Changed team",
      shortName: "Changed",
      linkAccents: false,
      light: { ...defaultTeamUiSettings.light, accent: "#123456" },
      buttonText: { light: "dark", dark: "light" },
      links: { ...defaultTeamUiSettings.links, github: "https://github.com/example" },
    };
    const put = (cookie?: string) =>
      g3id("/admin/team/ui", { method: "PUT", cookie, body: settings });
    expect((await put()).status).toBe(401);
    expect((await put(member)).status).toBe(403);
    expect((await put(admin)).status).toBe(200);
    // Pages get the light accent as the brand color, too.
    expect(await (await g3id("/team/ui")).json()).toEqual({ ...settings, primaryColor: "#123456" });
    expect(await (await g3id("/admin/team/ui", { cookie: admin })).json()).toMatchObject({
      settings,
      updatedAt: expect.any(Number),
    });
  });

  it("rejects invalid colors, unsafe links, and unknown fields without changing data", async () => {
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const before = await (await g3id("/team/ui")).json();
    const base = { ...defaultTeamUiSettings, shortName: "Good" };
    for (const invalid of [
      { ...base, light: { ...base.light, accent: "red" } },
      { ...base, dark: { ...base.dark, accent: "#12345" } },
      { ...base, linkAccents: "yes" },
      { ...base, buttonText: { light: "white", dark: "auto" } },
      { ...base, buttonText: { light: "auto" } },
      { ...base, buttonText: { light: "auto", dark: "auto", both: "auto" } },
      // The brand color is the light accent now: an editor from before can't save its own.
      { ...base, primaryColor: "#123456" },
      { ...base, links: { ...base.links, github: "javascript:alert(1)" } },
      { ...base, unexpected: true },
      { ...base, links: { ...base.links, frcEvents: "javascript:alert(1)" } },
      { ...base, hiddenLinks: ["unknown"] },
      { ...base, hiddenLinks: ["github", "github"] },
    ]) {
      expect(
        (await g3id("/admin/team/ui", { method: "PUT", cookie: admin, body: invalid })).status,
      ).toBe(400);
    }
    expect(await (await g3id("/team/ui")).json()).toEqual(before);
  });

  it("never reads another team's settings", async () => {
    const before = await (await g3id("/team/ui")).json();
    await createDb(testEnv.DB)
      .insert(teamUiSettings)
      .values({
        teamId: "frc9999",
        settingsJson: JSON.stringify({ ...defaultTeamUiSettings, name: "Other team" }),
        updatedAt: Math.floor(Date.now() / 1000),
      });
    expect(await (await g3id("/team/ui")).json()).toEqual(before);
  });

  it("gives a team that hasn't saved any its own name, number and links, not the site team's", async () => {
    const otherTeam = await createTeam();
    const number = Number(otherTeam.slice(3));
    const theirs = (await (
      await g3id("/team/ui", { headers: { "X-Team-Id": otherTeam } })
    ).json()) as typeof defaultTeamUiSettings;
    expect(theirs).toMatchObject({
      name: "Other Team",
      shortName: String(number),
      links: {
        publicSite: "",
        slack: "",
        blueAlliance: `https://www.thebluealliance.com/team/${number}`,
      },
    });
    const defaults = teamUiDefaults(otherTeam, "Other Team");
    expect(theirs).toEqual(served(defaults));

    // Their editor resets to these defaults, too.
    const theirAdmin = await sessionCookie(await createUser({ teamId: otherTeam, isAdmin: true }));
    expect(await (await g3id("/admin/team/ui", { cookie: theirAdmin })).json()).toMatchObject({
      settings: defaults,
      defaults,
    });
  });

  it("keeps each team's appearance to itself", async () => {
    const otherTeam = await createTeam();
    const theirAdmin = await sessionCookie(await createUser({ teamId: otherTeam, isAdmin: true }));
    const ours = await (await g3id("/team/ui")).json();
    const theirs = {
      ...defaultTeamUiSettings,
      name: "Their team",
      light: { ...defaultTeamUiSettings.light, accent: "#654321" },
    };
    expect(
      (await g3id("/admin/team/ui", { method: "PUT", cookie: theirAdmin, body: theirs })).status,
    ).toBe(200);
    // Their pages (the gateway's X-Team-Id) get theirs; ours are unchanged.
    expect(await (await g3id("/team/ui", { headers: { "X-Team-Id": otherTeam } })).json()).toEqual(
      served(theirs),
    );
    expect(await (await g3id("/team/ui")).json()).toEqual(ours);
    expect(await (await g3id("/admin/team/ui", { cookie: theirAdmin })).json()).toMatchObject({
      settings: theirs,
    });
  });

  it("renames the team here and in the platform's registry when its name changes", async () => {
    const team = await createTeam();
    const admin = await sessionCookie(await createUser({ teamId: team, isAdmin: true }));
    const registryName = async () =>
      (
        await (testEnv.PLATFORM as Fetcher).fetch(`http://platform/api/internal/teams/${team}/name`)
      ).json();
    const save = (name: string) =>
      g3id("/admin/team/ui", {
        method: "PUT",
        cookie: admin,
        body: { ...teamUiDefaults(team), name },
      });

    expect((await save("  Renamed Robotics ")).status).toBe(200);
    // The sign-in page's team (G3ID's copy) and the platform's registry both say the new name.
    expect(await (await g3id(`/teams/${team}`)).json()).toMatchObject({ name: "Renamed Robotics" });
    expect(await registryName()).toBe("Renamed Robotics");

    // A save that keeps the name doesn't tell the platform again.
    await (testEnv.PLATFORM as Fetcher).fetch(`http://platform/api/internal/teams/${team}/name`, {
      method: "PUT",
      body: JSON.stringify({ name: "untouched" }),
    });
    expect((await save("Renamed Robotics")).status).toBe(200);
    expect(await registryName()).toBe("untouched");
  });

  it("saves new portal URLs, preserves hidden URLs, accepts removed links, and restores all defaults", async () => {
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const settings = {
      ...defaultTeamUiSettings,
      dark: { ...defaultTeamUiSettings.dark, accent: "#112233" },
      hiddenLinks: ["blueAlliance", "publicSite"] as TeamUiSettings["hiddenLinks"],
      links: {
        ...defaultTeamUiSettings.links,
        frcEvents: "https://frc-events.firstinspires.org/team/9999",
        blueAlliance: "https://www.thebluealliance.com/team/9999",
        statbotics: "https://www.statbotics.io/team/9999",
        match13: "",
      },
    };
    expect(
      (await g3id("/admin/team/ui", { method: "PUT", cookie: admin, body: settings })).status,
    ).toBe(200);
    expect(await (await g3id("/team/ui")).json()).toEqual(served(settings));
    expect(
      (await g3id("/admin/team/ui", { method: "PUT", cookie: admin, body: defaultTeamUiSettings }))
        .status,
    ).toBe(200);
    expect(await (await g3id("/team/ui")).json()).toEqual(served(defaultTeamUiSettings));
  });

  it("adds new links to older stored settings without resetting branding or restoring removed links", async () => {
    const {
      hiddenLinks: _hidden,
      linkAccents: _linked,
      buttonText: _buttonText,
      links,
      ...appearance
    } = defaultTeamUiSettings;
    const legacy = {
      ...appearance,
      name: "Existing team",
      light: { ...appearance.light, text: "#abcdef", accent: "#0a7d55" },
      links: {
        publicSite: links.publicSite,
        slack: links.slack,
        github: "",
        instagram: links.instagram,
      },
    };
    await createDb(testEnv.DB)
      .insert(teamUiSettings)
      .values({
        teamId: teamKey,
        settingsJson: JSON.stringify(legacy),
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .onConflictDoUpdate({
        target: teamUiSettings.teamId,
        set: { settingsJson: JSON.stringify(legacy) },
      });
    const current = {
      ...legacy,
      linkAccents: true,
      buttonText: { light: "auto", dark: "auto" },
      links: { ...legacy.links, discord: links.discord, ...teamLinks },
      hiddenLinks: [],
      customLinks: [],
      appOrder: defaultAppOrder,
    };
    expect(await (await g3id("/team/ui")).json()).toEqual({ ...current, primaryColor: "#0a7d55" });
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    expect(await (await g3id("/admin/team/ui", { cookie: admin })).json()).toMatchObject({
      settings: current,
    });
  });

  it("keeps each team's order for the apps grid, and fills in tiles a saved order is missing", async () => {
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const reordered = [...defaultAppOrder].reverse();
    const put = (appOrder: unknown) =>
      g3id("/admin/team/ui", {
        method: "PUT",
        cookie: admin,
        body: { ...defaultTeamUiSettings, appOrder },
      });
    expect((await put(reordered)).status).toBe(200);
    expect(((await (await g3id("/team/ui")).json()) as { appOrder: string[] }).appOrder).toEqual(
      reordered,
    );
    // Every tile once: none missing, none twice, nothing unknown.
    expect((await put(reordered.slice(1))).status).toBe(400);
    expect((await put([...reordered, reordered[0]])).status).toBe(400);
    expect((await put([...reordered.slice(1), "nope"])).status).toBe(400);
    // Saved before a tile existed: it's added in its default place, after the saved ones.
    const older = readTeamUiSettings(
      JSON.stringify({ ...defaultTeamUiSettings, appOrder: ["orders", "shop"] }),
    );
    expect(older.appOrder.slice(0, 2)).toEqual(["orders", "shop"]);
    expect(older.appOrder).toHaveLength(defaultAppOrder.length);
    // A tile that's gone (Edge's, now in the home's Admin) is dropped from a saved order.
    const gone = readTeamUiSettings(
      JSON.stringify({ ...defaultTeamUiSettings, appOrder: ["edge", "shop"] }),
    );
    expect(gone.appOrder[0]).toBe("shop");
    expect(gone.appOrder).toHaveLength(defaultAppOrder.length);
    expect((await put(defaultAppOrder)).status).toBe(200);
  });

  it("keeps the team's external apps' tiles where it puts them in the grid", async () => {
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const put = (appOrder: unknown) =>
      g3id("/admin/team/ui", {
        method: "PUT",
        cookie: admin,
        body: { ...defaultTeamUiSettings, appOrder },
      });
    const order = ["external:stats", ...defaultAppOrder.slice(0, 2), "external:scale"];
    const full = [...order, ...defaultAppOrder.slice(2)];
    expect((await put(full)).status).toBe(200);
    expect(((await (await g3id("/team/ui")).json()) as { appOrder: string[] }).appOrder).toEqual(
      full,
    );
    // Read back as saved, never moved or dropped.
    expect(
      readTeamUiSettings(JSON.stringify({ ...defaultTeamUiSettings, appOrder: full })).appOrder,
    ).toEqual(full);
    // Not a web address part, twice, or more than a team can have.
    expect((await put(["external:Not OK", ...defaultAppOrder])).status).toBe(400);
    expect((await put(["external:stats", "external:stats", ...defaultAppOrder])).status).toBe(400);
    const many = Array.from({ length: 11 }, (_, i) => `external:app${i}`);
    expect((await put([...many, ...defaultAppOrder])).status).toBe(400);
    expect((await put(defaultAppOrder)).status).toBe(200);
  });

  it("saves custom links with their tiles in the grid, and rejects bad ones", async () => {
    const admin = await sessionCookie(await createUser({ isAdmin: true }));
    const customLinks = [{ id: "wiki1", label: "Team wiki", url: "https://wiki.example.com" }];
    const put = (body: object) => g3id("/admin/team/ui", { method: "PUT", cookie: admin, body });
    const withLinks = (links: unknown[], appOrder: unknown[] = defaultAppOrder) => ({
      ...defaultTeamUiSettings,
      customLinks: links,
      appOrder,
    });
    const order = ["custom:wiki1", ...defaultAppOrder];
    expect((await put(withLinks(customLinks, order))).status).toBe(200);
    expect(await (await g3id("/team/ui")).json()).toMatchObject({ customLinks, appOrder: order });
    // Its tile must be in the order, once, and only while it's a link.
    expect((await put(withLinks(customLinks))).status).toBe(400);
    expect((await put(withLinks([], order))).status).toBe(400);
    for (const bad of [
      { ...customLinks[0], url: "http://wiki.example.com" },
      { ...customLinks[0], url: "" },
      { ...customLinks[0], label: " " },
      { ...customLinks[0], id: "Not An Id" },
      { ...customLinks[0], extra: true },
    ]) {
      expect((await put(withLinks([bad], [`custom:${bad.id}`, ...defaultAppOrder]))).status).toBe(
        400,
      );
    }
    expect((await put(defaultTeamUiSettings)).status).toBe(200);
  });

  it("drops links that are gone from older stored settings", () => {
    const { customLinks: _custom, ...appearance } = defaultTeamUiSettings;
    const read = readTeamUiSettings(
      JSON.stringify({
        ...appearance,
        links: { ...appearance.links, frcBom: "https://frcbom.com" },
        hiddenLinks: ["frcBom", "github"],
        appOrder: ["frcBom", ...defaultAppOrder],
      }),
    );
    expect(read).toEqual({ ...defaultTeamUiSettings, hiddenLinks: ["github"] });
  });

  it("reads a logo address saved before avatars as showing the team's avatar", () => {
    const { useAvatar: _avatar, ...appearance } = defaultTeamUiSettings;
    const read = (legacy: object) => readTeamUiSettings(JSON.stringify(legacy));
    expect(read({ ...appearance, logoUrl: "https://example.com/logo.png" })).toEqual({
      ...defaultTeamUiSettings,
      useAvatar: true,
    });
    expect(read({ ...appearance, logoUrl: "" })).toEqual(defaultTeamUiSettings);
  });

  it("reads a record saved before the app-name prefix setting as showing it", () => {
    const { prefixAppNames: _prefix, ...appearance } = defaultTeamUiSettings;
    expect(readTeamUiSettings(JSON.stringify(appearance))).toEqual(defaultTeamUiSettings);
    const off = { ...defaultTeamUiSettings, prefixAppNames: false };
    expect(readTeamUiSettings(JSON.stringify(off))).toEqual(off);
  });

  it("builds the avatar's address for the current year", () => {
    expect(teamAvatarUrl(1648, 2026)).toBe(
      "https://www.thebluealliance.com/avatar/2026/frc1648.png",
    );
    expect(teamAvatarUrl(254)).toContain(`/avatar/${new Date().getFullYear()}/frc254.png`);
  });

  describe("settings saved when the brand color was its own setting", () => {
    const { linkAccents: _linked, ...appearance } = defaultTeamUiSettings;
    const read = (legacy: object) => readTeamUiSettings(JSON.stringify(legacy));

    it("makes a chosen brand color the light accent, and gives an unchosen dark accent its hue", () => {
      const settings = read({ ...appearance, primaryColor: "#0b5fa5" });
      expect(settings).toEqual({
        ...defaultTeamUiSettings,
        light: { ...defaultTeamUiSettings.light, accent: "#0b5fa5" },
        // The default dark accent, turned to #0b5fa5's hue.
        dark: { ...defaultTeamUiSettings.dark, accent: "#2678bd" },
      });
      // So buttons, links and icons stay the color the team chose.
      expect(brandColor(settings)).toBe("#0b5fa5");
    });

    it("treats the dark accent that was the default then as unchosen", () => {
      const dark = { ...appearance.dark, accent: "#e8677c" };
      expect(read({ ...appearance, primaryColor: "#0b5fa5", dark }).dark.accent).toBe(
        withHueOf("#e8677c", "#0b5fa5"),
      );
    });

    it("keeps a dark accent the team chose", () => {
      const dark = { ...appearance.dark, accent: "#ffcc00" };
      expect(read({ ...appearance, primaryColor: "#123456", dark })).toEqual({
        ...defaultTeamUiSettings,
        light: { ...defaultTeamUiSettings.light, accent: "#123456" },
        dark,
      });
    });

    it("keeps the accents as saved when the brand color was the built-in one", () => {
      const light = { ...appearance.light, accent: "#0a7d55" };
      expect(read({ ...appearance, primaryColor: builtInBrandColor })).toEqual(
        defaultTeamUiSettings,
      );
      expect(read({ ...appearance, primaryColor: "#A32035", light })).toEqual({
        ...defaultTeamUiSettings,
        light,
      });
    });
  });
});

describe("accent colors", () => {
  it("reads a color's hue, saturation and value, and writes it back", () => {
    expect(hexToHsv("#ff0000")).toEqual({ h: 0, s: 1, v: 1 });
    expect(hexToHsv("#008000")).toEqual({ h: 120, s: 1, v: 128 / 255 });
    expect(hexToHsv("#808080")).toEqual({ h: 0, s: 0, v: 128 / 255 });
    expect(hexToHsv("#000000")).toEqual({ h: 0, s: 0, v: 0 });
    expect(hsvToHex({ h: 240, s: 1, v: 1 })).toBe("#0000ff");
    expect(hsvToHex({ h: 360, s: 0.5, v: 1 })).toBe("#ff8080");
    for (const hex of [
      "#a32035",
      "#bd263e",
      "#123456",
      "#0a7d55",
      "#ffcc00",
      "#fefefe",
      "#010203",
    ]) {
      expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    }
  });

  it("turns one color to another's hue, keeping its own saturation and value", () => {
    expect(withHueOf("#bf4040", "#0000ff")).toBe("#4040bf");
    expect(withHueOf("#bd263e", "#0b5fa5")).toBe("#2678bd");
    const before = hexToHsv("#bd263e");
    const linked = hexToHsv(withHueOf("#bd263e", "#1d4ed8"));
    expect(linked.s).toBe(before.s);
    expect(linked.v).toBe(before.v);
    expect(linked.h).toBeCloseTo(hexToHsv("#1d4ed8").h, 0);
    // A gray stays a gray whatever hue it's given, and has none to give.
    expect(withHueOf("#808080", "#ff0000")).toBe("#808080");
    expect(withHueOf("#a32035", "#777777")).toBe("#a32035");
    expect(withHueOf("#A32035", "#000000")).toBe("#a32035");
  });
});

describe("button text color", () => {
  const { light, dark } = defaultTeamUiSettings;
  // Both themes' accents the same color, so each theme's buttons are filled with it.
  const withAccent = (accent: string, buttonText = defaultTeamUiSettings.buttonText) => ({
    light: { ...light, accent },
    dark: { ...dark, accent },
    buttonText,
  });

  it("measures the contrast between two colors", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21);
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21);
    expect(contrastRatio("#777777", "#777777")).toBe(1);
  });

  it("is the text color that stands out more against the theme's accent, when automatic", () => {
    // A theme's buttons are filled with its accent (the built-in brand color for the default).
    expect(fillColor(defaultTeamUiSettings, "light")).toBe(builtInBrandColor);
    expect(fillColor(defaultTeamUiSettings, "dark")).toBe(dark.accent);
    // Both default accents are dark: light text, which is the dark palette's text color.
    expect(buttonTextColor(defaultTeamUiSettings, "light")).toBe(dark.text);
    expect(buttonTextColor(defaultTeamUiSettings, "dark")).toBe(dark.text);
    expect(buttonTextColor(withAccent("#ffcc00"), "light")).toBe(light.text);
    expect(buttonTextColor(withAccent("#123456"), "dark")).toBe(dark.text);
    // Each theme against its own accent.
    const split = { light: { ...light, accent: "#123456" }, dark: { ...dark, accent: "#ffcc00" } };
    expect(buttonTextColor(split, "light")).toBe(dark.text);
    expect(buttonTextColor(split, "dark")).toBe(light.text);
  });

  it("is the team's choice for each theme, whatever the contrast", () => {
    const chosen = withAccent("#ffcc00", { light: "light", dark: "dark" });
    expect(buttonTextColor(chosen, "light")).toBe(dark.text);
    expect(buttonTextColor(chosen, "dark")).toBe(light.text);
    const mixed = withAccent("#123456", { light: "dark", dark: "auto" });
    expect(buttonTextColor(mixed, "light")).toBe(light.text);
    expect(buttonTextColor(mixed, "dark")).toBe(dark.text);
  });

  it("is automatic for settings from before it was a choice, and light for a color half typed", () => {
    expect(buttonTextColor({ light: { ...light, accent: "#ffcc00" }, dark }, "light")).toBe(
      light.text,
    );
    expect(buttonTextColor(withAccent("#ffc"), "light")).toBe(dark.text);
    expect(buttonTextColor(withAccent("#ffc"), "dark")).toBe(dark.text);
  });
});
