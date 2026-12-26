// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test";
import {
  type StatusInput,
  displayStatuses,
  parseDesktopReport,
  reportedUrl,
} from "./display-status";
import { isLocalName } from "./server";

// What the box's page says about each display (core/display-status.ts).

const NOW = 10_000;
const URL = "https://example.com/";

function input(extra: Partial<StatusInput> = {}): StatusInput {
  return {
    displays: [{ output: "HDMI-A-1", screen: "edge:url", label: "A web address", url: URL }],
    resolveErrors: [],
    mode: "console",
    note: null,
    helper: { at: NOW - 5, state: "done", errors: [] },
    askedAt: NOW - 10,
    now: NOW,
    connected: ["HDMI-A-1"],
    serviceRunning: () => true,
    unit: { active: true, state: "active", pid: 1, restarts: 0, exitStatus: null },
    desktop: null,
    ...extra,
  };
}

const one = (extra: Partial<StatusInput> = {}) => displayStatuses(input(extra))[0];

describe("a box without a desktop", () => {
  it("says it's showing when the screens run", () => {
    expect(one()).toMatchObject({ state: "showing", screen: "edge:url", url: URL });
  });

  it("says it's setting up until the root helper answers, then that it didn't", () => {
    const waiting = { helper: { at: NOW - 100, state: "done" as const, errors: [] } };
    expect(one({ ...waiting, askedAt: NOW - 5 }).state).toBe("starting");
    const late = one({ ...waiting, askedAt: NOW - 90 });
    expect(late.state).toBe("problem");
    expect(late.message).toContain("Re-pair");
  });

  it("says when it's installing", () => {
    const status = one({ helper: { at: NOW - 2, state: "installing", errors: [] } });
    expect(status.state).toBe("starting");
    expect(status.message).toContain("few minutes");
  });

  it("passes on the root helper's errors, for its display or the whole box", () => {
    const install = "Couldn't install Cog and Weston: check the box's internet.";
    expect(one({ helper: { at: NOW, state: "done", errors: [install] } })).toMatchObject({
      state: "problem",
      message: install,
    });
    const mine = one({
      helper: { at: NOW, state: "done", errors: ["HDMI-A-1: its address isn't one.", "DP-1: no."] },
    });
    expect(mine.message).toBe("its address isn't one.");
  });

  it("says when nothing is plugged in, or the screens didn't start", () => {
    expect(one({ connected: [] }).message).toContain("Nothing is plugged into it");
    const failed = one({
      unit: { active: false, state: "failed", pid: null, restarts: 4, exitStatus: 1 },
    });
    expect(failed).toMatchObject({ state: "problem" });
    expect(failed.message).toContain("tried 4 times");
  });

  it("says when a service's screen has no service running", () => {
    const status = one({
      displays: [
        { output: "HDMI-A-1", screen: "x:hello", label: "Hello", url: URL, bundle: "x-1" },
      ],
      serviceRunning: () => false,
    });
    expect(status.state).toBe("problem");
    expect(status.message).toContain("Services");
  });

  it("says when the agent can't show screens yet", () => {
    const note = "Update this box's agent to show screens on its displays.";
    expect(one({ mode: "off", note })).toMatchObject({ state: "problem", message: note });
  });
});

describe("a desktop box", () => {
  const desktop = (windows: unknown[], at = NOW - 5) => ({
    mode: "desktop" as const,
    desktop: { at, windows } as StatusInput["desktop"],
  });

  it("waits for someone to sign in", () => {
    expect(one({ mode: "desktop" }).state).toBe("waiting");
    // A report from a session that ended.
    expect(one(desktop([], NOW - 120)).state).toBe("waiting");
  });

  it("says what the window is doing", () => {
    const window = { output: "HDMI-A-1", url: URL };
    expect(one(desktop([{ ...window, state: "open", browser: "Chrome" }]))).toMatchObject({
      state: "showing",
      message: "In a full-screen window (Chrome).",
    });
    expect(one(desktop([{ ...window, state: "closed" }])).state).toBe("waiting");
    expect(one(desktop([{ ...window, state: "no-browser" }])).state).toBe("problem");
    expect(one(desktop([{ ...window, state: "failed", error: "Chrome stopped" }]))).toMatchObject({
      state: "problem",
      message: "It didn't open: Chrome stopped",
    });
    // Another address: the window for this one isn't open yet.
    expect(one(desktop([{ ...window, url: "https://other.example/", state: "open" }])).state).toBe(
      "starting",
    );
  });
});

describe("a desktop's report", () => {
  it("takes a few plain windows, and nothing else", () => {
    const window = { output: "HDMI-A-1", url: URL, state: "open" as const, browser: "Chrome" };
    expect(parseDesktopReport({ windows: [window] }, NOW)).toEqual({ at: NOW, windows: [window] });
    expect(parseDesktopReport({ windows: [{ ...window, state: "on fire" }] }, NOW)).toBeNull();
    expect(parseDesktopReport({ windows: Array(20).fill(window) }, NOW)).toBeNull();
    expect(parseDesktopReport("nope", NOW)).toBeNull();
  });
});

describe("a screen's sign-in code", () => {
  const signIn = "https://1648.example.org/id/api/auth/display?box=b1&output=HDMI-A-1&code=abc123";

  it("is left out of what the agent reports and logs", () => {
    expect(reportedUrl(signIn)).toBe(
      "https://1648.example.org/id/api/auth/display?box=b1&output=HDMI-A-1",
    );
    // An older Edge's token too.
    expect(reportedUrl(signIn.replace("code=", "token="))).toBe(
      "https://1648.example.org/id/api/auth/display?box=b1&output=HDMI-A-1",
    );
    const [status] = displayStatuses(
      input({
        displays: [{ output: "HDMI-A-1", screen: "pit:monitor", label: "Monitor", url: signIn }],
      }),
    );
    expect(status.url).not.toContain("abc123");
  });

  it("leaves every other address as it is, a web address's own token included", () => {
    expect(reportedUrl(URL)).toBe(URL);
    expect(reportedUrl("https://example.com/?token=mine")).toBe("https://example.com/?token=mine");
    expect(reportedUrl(null)).toBeNull();
  });

  it("is given to the desktop's helper only by the agent's local name", () => {
    expect(isLocalName("http://127.0.0.1:8700/screen/displays")).toBe(true);
    expect(isLocalName("http://localhost:8700/screen/displays")).toBe(true);
    // A site's name pointed at 127.0.0.1 (DNS rebinding).
    expect(isLocalName("http://evil.example.com:8700/screen/displays")).toBe(false);
  });
});
