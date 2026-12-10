// SPDX-License-Identifier: AGPL-3.0-only
import { hostname } from "node:os";
import { teamLabel, teamOfHost } from "@g3/site-config";

// The box's status screen (docs/roadmap/edge.md, E.12: Edge's `edge:status`): a page the agent
// serves at /screen/status, shown full screen on a display. It says which box this is and how it's
// doing, with nothing secret: no key, no addresses outside the box's own. It asks
// /screen/status.json every few seconds and redraws, so it follows the box (connected, a service
// stopping) without reloading, and says so while the agent isn't answering (restarting, updating)
// instead of showing a browser's error page.

export interface StatusScreenData {
  workerUrl: string;
  /** The box's name in Gearbox, or null before Edge has said (its hostname then). */
  boxName: string | null;
  version: string;
  connected: boolean;
  addresses: { name: string; addresses: string[] }[];
  /** Each service by its name for people ("Testing: Hello"). */
  services: { name: string; running: boolean }[];
}

/** What the page draws, as /screen/status.json answers it. */
export interface StatusScreenView {
  title: string;
  team: string | null;
  version: string;
  connected: boolean;
  addresses: { name: string; addresses: string[] }[];
  services: { name: string; running: boolean }[];
}

function teamOf(workerUrl: string) {
  try {
    const team = teamOfHost(new URL(workerUrl).hostname);
    return team ? teamLabel(team) : null;
  } catch {
    return null;
  }
}

export function statusView(data: StatusScreenData): StatusScreenView {
  return {
    title: data.boxName || hostname(),
    team: teamOf(data.workerUrl),
    version: data.version,
    connected: data.connected,
    addresses: data.addresses.filter((a) => a.addresses.length > 0),
    services: data.services,
  };
}

/** Kept in a script: `<` escaped so no value can end it. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/** How often the page asks for the box's state. */
const POLL_MS = 3000;

export function statusScreen(data: StatusScreenData): string {
  // Drawn by the page's script, from text only (textContent), never as HTML.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Gearbox edge box</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: system-ui, sans-serif; background: #111; color: #eee; }
  main { max-width: 60rem; padding: 3rem; }
  h1 { font-size: 3rem; margin: 0 0 .25rem; overflow-wrap: anywhere; }
  h2 { font-size: 1rem; text-transform: uppercase; letter-spacing: .1em; color: #999; margin: 2rem 0 .5rem; }
  p, li { font-size: 1.5rem; overflow-wrap: anywhere; }
  ul { list-style: none; padding: 0; margin: 0; }
  .label { color: #999; }
  .ok { color: #4ade80; }
  .bad { color: #f87171; }
  .warn { color: #fbbf24; }
</style>
</head>
<body>
<main>
  <h1 id="title"></h1>
  <p id="line"></p>
  <h2>Addresses</h2>
  <ul id="addresses"></ul>
  <h2>Services</h2>
  <ul id="services"></ul>
</main>
<script>
const first = ${scriptJson(statusView(data))};
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
function draw(view, answering) {
  document.getElementById("title").textContent = view.title;
  const line = document.getElementById("line");
  line.replaceChildren(
    (view.team ? view.team + " · " : "") + "Gearbox edge agent " + view.version + " · ",
    answering
      ? el("span", view.connected ? "Connected" : "Not connected", view.connected ? "ok" : "bad")
      : el("span", "Agent not answering", "warn"),
  );
  const addresses = view.addresses.map((a) => {
    const li = el("li");
    li.append(el("span", a.name, "label"), " " + a.addresses.join(", "));
    return li;
  });
  document.getElementById("addresses").replaceChildren(...(addresses.length ? addresses : [el("li", "None")]));
  const services = view.services.map((s) => {
    const li = el("li", s.name + " ");
    li.append(el("span", s.running ? "running" : "stopped", s.running ? "ok" : "bad"));
    return li;
  });
  document.getElementById("services").replaceChildren(...(services.length ? services : [el("li", "None")]));
}
let last = first;
draw(first, true);
async function poll() {
  try {
    const res = await fetch("status.json", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error();
    last = await res.json();
    draw(last, true);
  } catch {
    draw(last, false);
  }
  setTimeout(poll, ${POLL_MS});
}
setTimeout(poll, ${POLL_MS});
</script>
</body>
</html>`;
}
