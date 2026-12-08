// SPDX-License-Identifier: AGPL-3.0-only

// The team bar for a team's external apps (docs/roadmap/connections.md), served by the gateway on
// each app's own address at /.well-known/gearbox/bar.js: a `<gearbox-bar>` element in plain
// JavaScript (no framework, no build), so any app can use it. Its look and the team's links come
// from /.well-known/gearbox/team.json beside it; the app gives it the member's apps by setting
// `team` to its `GET /connect/team` answer (or a `<script type="application/json">` inside it).
// It also sets the team's colors as `--gearbox-*` variables on the page, for the app's own styles.
// Kept as text: never put a backtick or a dollar-brace in it.

export const TEAM_BAR_SCRIPT = `"use strict";
(() => {
  if (customElements.get("gearbox-bar")) return;
  const KEYS = ["page", "surface", "inset", "line", "text", "muted", "accent", "fill", "onFill"];
  const cssName = (key) => "--gearbox-" + key.replace(/[A-Z]/g, (ch) => "-" + ch.toLowerCase());
  const esc = (text) =>
    String(text == null ? "" : text).replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
    );
  const safeUrl = (value) => {
    try {
      const url = new URL(value, location.href);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : "#";
    } catch {
      return "#";
    }
  };
  const dark = matchMedia("(prefers-color-scheme: dark)");
  let loading = null;
  const loadTeam = () =>
    loading ||
    (loading = fetch("/.well-known/gearbox/team.json", { credentials: "omit" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null));

  const STYLE =
    ":host{display:block;position:sticky;top:0;z-index:50;font-family:system-ui,-apple-system,'Segoe UI',sans-serif}" +
    ".bar{display:flex;align-items:center;gap:.75rem;min-height:3.5rem;padding:0 1rem;box-sizing:border-box;background:var(--surface);color:var(--text);border-bottom:1px solid var(--line)}" +
    ".brand{display:flex;align-items:center;gap:.6rem;min-width:0;color:inherit;text-decoration:none}" +
    ".brand img{width:2rem;height:2rem;border-radius:.4rem;object-fit:contain;flex:none}" +
    ".mark{display:flex;align-items:center;justify-content:center;width:2rem;height:2rem;border-radius:.4rem;background:var(--fill);color:var(--on-fill);font-weight:700;flex:none}" +
    ".name{font-family:var(--font);font-weight:700;font-size:1.25rem;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".name .short{color:var(--accent)}" +
    ".grow{flex:1;min-width:0;display:flex;align-items:center;gap:.75rem}" +
    ".member{color:var(--muted);font-size:.9rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:12rem}" +
    ".out{color:var(--accent);font-size:.9rem;text-decoration:none;white-space:nowrap}.out:hover{text-decoration:underline}" +
    ".apps{position:relative}" +
    "button{display:flex;align-items:center;gap:.4rem;font:inherit;font-size:.9rem;font-weight:600;padding:.4rem .75rem;border:0;border-radius:.5rem;background:var(--fill);color:var(--on-fill);cursor:pointer}" +
    "button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}" +
    "nav{position:absolute;right:0;top:calc(100% + .4rem);min-width:14rem;max-height:70vh;overflow:auto;padding:.4rem;background:var(--surface);border:1px solid var(--line);border-radius:.6rem;box-shadow:0 8px 24px rgba(0,0,0,.18)}" +
    "nav[hidden]{display:none}" +
    "nav h2{margin:.5rem .6rem .2rem;font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}" +
    "nav a{display:block;padding:.4rem .6rem;border-radius:.4rem;color:var(--text);text-decoration:none;font-size:.95rem;overflow-wrap:anywhere}" +
    "nav a:hover{background:var(--inset)}nav a[aria-current]{font-weight:700;color:var(--accent)}" +
    "@media (max-width:640px){.member{display:none}.name{font-size:1.05rem}}";

  class GearboxBar extends HTMLElement {
    static get observedAttributes() {
      return ["app-name", "member", "sign-out", "theme"];
    }
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._team = null;
      this._open = false;
      this._onTheme = () => this.render();
      this._onClick = (event) => {
        if (this._open && !event.composedPath().includes(this)) this.toggle(false);
      };
      this._onKey = (event) => {
        if (event.key === "Escape" && this._open) {
          this.toggle(false);
          this.shadowRoot.querySelector("button").focus();
        }
      };
    }
    /** The team, from the app's GET /connect/team (with the member's apps). */
    set team(value) {
      this._team = value || null;
      this.render();
    }
    get team() {
      return this._team;
    }
    connectedCallback() {
      const inline = this.querySelector('script[type="application/json"]');
      if (inline && !this._team) {
        try {
          this._team = JSON.parse(inline.textContent);
        } catch {}
      }
      this.render();
      if (!this._team) {
        loadTeam().then((team) => {
          if (team && !this._team) {
            this._team = team;
            this.render();
          }
        });
      }
      dark.addEventListener("change", this._onTheme);
      document.addEventListener("click", this._onClick);
      document.addEventListener("keydown", this._onKey);
    }
    disconnectedCallback() {
      dark.removeEventListener("change", this._onTheme);
      document.removeEventListener("click", this._onClick);
      document.removeEventListener("keydown", this._onKey);
    }
    attributeChangedCallback() {
      if (this.isConnected) this.render();
    }
    /** "light" or "dark": the theme attribute, else the team's default (system: the device's). */
    get mode() {
      const theme = this.getAttribute("theme") || (this._team && this._team.defaultTheme) || "system";
      return theme === "dark" || (theme === "system" && dark.matches) ? "dark" : "light";
    }
    toggle(open) {
      this._open = open;
      const nav = this.shadowRoot.querySelector("nav");
      const button = this.shadowRoot.querySelector("button");
      if (nav) nav.hidden = !open;
      if (button) button.setAttribute("aria-expanded", String(open));
    }
    render() {
      const team = this._team;
      const mode = this.mode;
      const colors = team && team.colors ? team.colors[mode] : null;
      if (colors && !this.hasAttribute("no-page-colors")) {
        const root = document.documentElement;
        for (const key of KEYS) root.style.setProperty(cssName(key), colors[key]);
        root.style.colorScheme = mode;
        root.dataset.gearboxTheme = mode;
      }
      const vars = colors
        ? KEYS.map((key) => cssName(key).replace("--gearbox-", "--") + ":" + colors[key]).join(";")
        : "--page:#fff;--surface:#fff;--inset:#f4f4f5;--line:#e4e4e7;--text:#18181b;--muted:#71717a;--accent:#18181b;--fill:#18181b;--on-fill:#fff";
      const font = team && team.font && team.font !== "system-ui" ? "'" + team.font + "'," : "";
      const appName = this.getAttribute("app-name") || "";
      const member = this.getAttribute("member");
      const signOut = this.getAttribute("sign-out");
      const short = team ? team.shortName : "";
      const home = team ? safeUrl(team.home) : "#";
      const here = location.origin;
      const link = (item) => {
        const url = safeUrl(item.url);
        let current = false;
        try {
          current = new URL(url).origin === here;
        } catch {}
        return (
          '<a href="' + esc(url) + '"' + (current ? ' aria-current="page"' : "") + ">" + esc(item.name) + "</a>"
        );
      };
      const apps = team && Array.isArray(team.apps) ? team.apps : [];
      const links = team && Array.isArray(team.links) ? team.links : [];
      const menu =
        '<a href="' + esc(home) + '">' + esc(team ? team.label + " home" : "Team home") + "</a>" +
        (apps.length ? "<h2>Apps</h2>" + apps.map(link).join("") : "") +
        (links.length ? "<h2>Links</h2>" + links.map(link).join("") : "");
      const mark = team && team.avatar
        ? '<img src="' + esc(safeUrl(team.avatar)) + '" alt="">'
        : '<span class="mark" aria-hidden="true">' + esc((Array.from(short)[0] || "").toUpperCase()) + "</span>";
      this.shadowRoot.innerHTML =
        "<style>:host{" + vars + ";--font:" + font + "system-ui,sans-serif}" + STYLE + "</style>" +
        '<div class="bar" part="bar">' +
        '<a class="brand" href="' + esc(home) + '" title="' + esc(team ? team.name : "") + '">' + mark +
        '<span class="name"><span class="short">' + esc(short) + "</span>" + (short && appName ? " " : "") + esc(appName) + "</span></a>" +
        '<div class="grow"><slot></slot></div>' +
        (member ? '<span class="member">' + esc(member) + "</span>" : "") +
        (signOut ? '<a class="out" href="' + esc(safeUrl(signOut)) + '">Sign out</a>' : "") +
        '<div class="apps"><button type="button" aria-haspopup="true" aria-expanded="false">All apps</button>' +
        "<nav hidden>" + menu + "</nav></div></div>";
      this.shadowRoot.querySelector("button").addEventListener("click", () => this.toggle(!this._open));
      if (this._open) this.toggle(true);
    }
  }
  customElements.define("gearbox-bar", GearboxBar);
})();
`;
