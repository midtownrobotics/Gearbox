// SPDX-License-Identifier: AGPL-3.0-only
import { hostname } from "node:os";
import { teamLabel, teamOfHost } from "@g3/site-config";

// The box's status screen (docs/roadmap/edge.md, E.12: Edge's `edge:status`): a page the agent
// serves at /screen/status, shown full screen on a display. It says which box this is and how it's
// doing, with nothing secret: no key, no addresses outside the box's own.

export interface StatusScreenData {
  workerUrl: string;
  version: string;
  connected: boolean;
  addresses: { name: string; addresses: string[] }[];
  services: { name: string; running: boolean }[];
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );

function teamOf(workerUrl: string) {
  try {
    const team = teamOfHost(new URL(workerUrl).hostname);
    return team ? teamLabel(team) : null;
  } catch {
    return null;
  }
}

export function statusScreen(data: StatusScreenData): string {
  const team = teamOf(data.workerUrl);
  const rows = data.addresses
    .filter((a) => a.addresses.length > 0)
    .map(
      (a) =>
        `<li><span class="label">${escapeHtml(a.name)}</span> ${a.addresses.map(escapeHtml).join(", ")}</li>`,
    )
    .join("");
  const services = data.services.length
    ? data.services
        .map(
          (s) =>
            `<li>${escapeHtml(s.name)} <span class="${s.running ? "ok" : "bad"}">${s.running ? "running" : "stopped"}</span></li>`,
        )
        .join("")
    : "<li>None</li>";
  // Refreshes itself, so it stays current on a screen nobody touches.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="30">
<title>Gearbox edge box</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: system-ui, sans-serif; background: #111; color: #eee; }
  main { max-width: 60rem; padding: 3rem; }
  h1 { font-size: 3rem; margin: 0 0 .25rem; }
  h2 { font-size: 1rem; text-transform: uppercase; letter-spacing: .1em; color: #999; margin: 2rem 0 .5rem; }
  p, li { font-size: 1.5rem; }
  ul { list-style: none; padding: 0; margin: 0; }
  .label { color: #999; }
  .ok { color: #4ade80; }
  .bad { color: #f87171; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(hostname())}</h1>
  <p>${team ? `${escapeHtml(team)} · ` : ""}Gearbox edge agent ${escapeHtml(data.version)} · <span class="${data.connected ? "ok" : "bad"}">${data.connected ? "Connected" : "Not connected"}</span></p>
  <h2>Addresses</h2>
  <ul>${rows || "<li>None</li>"}</ul>
  <h2>Services</h2>
  <ul>${services}</ul>
</main>
</body>
</html>`;
}
