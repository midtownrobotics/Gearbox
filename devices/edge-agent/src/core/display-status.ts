// SPDX-License-Identifier: AGPL-3.0-only
import type { DisplayHelperStatus } from "./display";
import type { UnitState } from "./sandbox";

// How each display is doing, for the box's page (docs/roadmap/edge.md, E.12): showing its screen,
// still setting up, waiting for something on the box, or a problem the page says in words. The
// agent works it out from what it was told, what the root helper said, the screens' unit, and on a
// desktop box what the session's helper reported (core/desktop-run.ts).

export type DisplayState = "showing" | "starting" | "waiting" | "problem";

export interface DisplayStatus {
  output: string;
  /** The screen it was told to show, and its address (the page compares them with what it saved). */
  screen: string;
  url: string | null;
  label: string;
  state: DisplayState;
  /** What to tell the admin, or null when there's nothing to add. */
  message: string | null;
}

/** A window on a desktop box, as its session's helper reports it. */
export interface DesktopWindow {
  output: string;
  url: string;
  state: "open" | "closed" | "failed" | "no-browser";
  browser?: string;
  error?: string;
}

export interface DesktopReport {
  at: number;
  windows: DesktopWindow[];
}

export interface StatusInput {
  /** What each display was told to show, with its address once resolved (null if it couldn't be). */
  displays: {
    output: string;
    screen: string;
    label: string;
    url: string | null;
    bundle?: string;
  }[];
  /** Why a display's address couldn't be made ("HDMI-A-1: …"). */
  resolveErrors: string[];
  mode: "console" | "desktop" | "off";
  /** The agent's own reason for drawing nothing (its units aren't installed). */
  note: string | null;
  helper: DisplayHelperStatus;
  /** When the agent last asked the root helper for something (wanted.json changed), in seconds. */
  askedAt: number | null;
  now: number;
  /** Connected outputs. */
  connected: string[];
  /** Whether a service's screen's service runs on the box. */
  serviceRunning: (bundle: string) => boolean;
  unit: UnitState | null;
  desktop: DesktopReport | null;
}

/**
 * A display's address as the agent reports or logs it (/health, the box's page, the journal): the
 * sign-in code of a screen that signs in (ID's /auth/display; `token` from an older Edge) left
 * out, since whoever has it first can sign in as the display.
 */
export function reportedUrl(url: string): string;
export function reportedUrl(url: string | null): string | null;
export function reportedUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.endsWith("/api/auth/display")) return url;
    if (!parsed.searchParams.has("code") && !parsed.searchParams.has("token")) return url;
    parsed.searchParams.delete("code");
    parsed.searchParams.delete("token");
    return parsed.toString();
  } catch {
    return url;
  }
}

/** How long the root helper may take to start before the page says it didn't. */
const HELPER_SECONDS = 60;
/** How long a desktop's report counts: its helper reports every 10 seconds. */
const DESKTOP_REPORT_SECONDS = 45;

const forOutput = (errors: string[], output: string) =>
  errors.find((e) => e.startsWith(`${output}: `))?.slice(output.length + 2) ?? null;

/** Errors not about any one display (installing, the unit). */
const general = (errors: string[]) => errors.filter((e) => !/^[A-Za-z0-9-]+: /.test(e));

export function displayStatuses(input: StatusInput): DisplayStatus[] {
  return input.displays.map((d) => {
    const base = { output: d.output, screen: d.screen, url: reportedUrl(d.url), label: d.label };
    const is = (state: DisplayState, message: string | null): DisplayStatus => ({
      ...base,
      state,
      message,
    });

    const resolveError = forOutput(input.resolveErrors, d.output);
    if (resolveError || d.url === null) return is("problem", resolveError ?? "It can't be shown.");
    if (d.bundle && !input.serviceRunning(d.bundle)) {
      return is(
        "problem",
        `Its service isn't running on this box. Switch it on under Services, or choose another screen.`,
      );
    }
    if (input.note && input.mode === "off") return is("problem", input.note);

    if (input.mode === "desktop") return desktopStatus(d, input, is);

    const { helper, askedAt, now } = input;
    const answered = askedAt === null || helper.at >= askedAt;
    if (helper.state === "installing" && answered) {
      return is(
        "starting",
        "Installing what the box needs to show screens. This takes a few minutes the first time.",
      );
    }
    if (!answered) {
      return now - (askedAt ?? now) < HELPER_SECONDS
        ? is("starting", "Setting it up.")
        : is(
            "problem",
            "The box didn't set it up. Run its install command again (Re-pair), then try again.",
          );
    }
    const helperError = forOutput(helper.errors, d.output) ?? general(helper.errors)[0] ?? null;
    if (helperError) return is("problem", helperError);
    if (!input.connected.includes(d.output)) {
      return is("problem", "Nothing is plugged into it, or the display is off.");
    }
    const unit = input.unit;
    if (unit?.state === "activating") return is("starting", "Starting.");
    if (!unit?.active) {
      return is(
        "problem",
        `The screens didn't start${unit && unit.restarts > 0 ? ` (tried ${unit.restarts} times)` : ""}. Check that the display works with the box's console.`,
      );
    }
    return is("showing", null);
  });
}

function desktopStatus(
  d: StatusInput["displays"][number],
  input: StatusInput,
  is: (state: DisplayState, message: string | null) => DisplayStatus,
): DisplayStatus {
  const report = input.desktop;
  if (!report || input.now - report.at > DESKTOP_REPORT_SECONDS) {
    return is(
      "waiting",
      "Shows once someone is signed in to the box's desktop. If someone is, they need to sign out and back in once.",
    );
  }
  const window = report.windows.find((w) => w.output === d.output && w.url === d.url);
  if (!window) return is("starting", "Opening it on the desktop.");
  if (window.state === "open") {
    return is("showing", `In a full-screen window${window.browser ? ` (${window.browser})` : ""}.`);
  }
  if (window.state === "closed") {
    return is(
      "waiting",
      "Someone closed it on the desktop. It opens again when they sign in again, or when you choose another screen.",
    );
  }
  if (window.state === "no-browser") {
    return is("problem", "The box has no Cog, Chrome, Chromium or Firefox to show it with.");
  }
  return is("problem", `It didn't open${window.error ? `: ${window.error}` : "."}`);
}

/** A desktop helper's report, checked: a few windows of plain values, or null. */
export function parseDesktopReport(value: unknown, now: number): DesktopReport | null {
  const windows = (value as { windows?: unknown })?.windows;
  if (!Array.isArray(windows) || windows.length > 16) return null;
  const out: DesktopWindow[] = [];
  const short = (v: unknown, max: number) =>
    typeof v === "string" && v.length <= max ? v : undefined;
  for (const w of windows as Record<string, unknown>[]) {
    const output = short(w?.output, 32);
    const url = short(w?.url, 2000);
    const state = w?.state;
    if (!output || !url) return null;
    if (state !== "open" && state !== "closed" && state !== "failed" && state !== "no-browser") {
      return null;
    }
    out.push({
      output,
      url,
      state,
      ...(short(w.browser, 40) ? { browser: short(w.browser, 40) } : {}),
      ...(short(w.error, 200) ? { error: short(w.error, 200) } : {}),
    });
  }
  return { at: now, windows: out };
}
