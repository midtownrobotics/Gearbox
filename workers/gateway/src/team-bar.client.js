// SPDX-License-Identifier: AGPL-3.0-only
// Gearbox's team bar for a team's own apps (docs/roadmap/connections.md): the gateway serves this
// file as it is (src/team-bar.ts) at /.well-known/gearbox/bar.js on each external app's address.
// It's `<gearbox-bar>`, the same bar as Gearbox's own apps (packages/ui's AppNavBar and
// nav-bar.css: keep the two looking alike), in plain JavaScript so any app can use it:
// - the menu (a drawer with the team's home and apps, and its links), the wordmark (the team's
//   short name and the app's), the app's page links (`<a>` inside the element), "Hello, name!"
//   and the light/dark switch;
// - the team comes from /.well-known/gearbox/team.json beside it, or the app's GET /connect/team
//   answer (with the member's apps), given as `team` or a `<script type="application/json">`;
// - light/dark is Gearbox's shared `g3_theme` cookie, so a switch here switches every app;
// - the team's colors for the theme shown go on the page as `--gearbox-*` variables.
// Runs in the browser, on the app's page: nothing here may reach the app's server or Gearbox's.
(() => {
  if (customElements.get("gearbox-bar")) return;
  // Filled in by the gateway: Gearbox's source (the AGPL's offer, like AppNavBar's link).
  const SOURCE_URL = "__GEARBOX_SOURCE_URL__";
  const FONT_URL = "/.well-known/gearbox/agency-fb.ttf";
  const KEYS = ["page", "surface", "inset", "line", "text", "muted", "accent", "fill", "onFill"];
  const cssName = (key) => `--gearbox-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (text) => String(text ?? "").replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
  const safeUrl = (value) => {
    try {
      const url = new URL(value, location.href);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : "#";
    } catch {
      return "#";
    }
  };
  const originOf = (value) => {
    try {
      return new URL(value, location.href).origin;
    } catch {
      return "";
    }
  };

  // The fonts the bar's words use: the wordmark's (Agency FB, from the gateway) and Ubuntu, as on
  // Gearbox's pages. A font has to be declared on the page, not in the bar's shadow root.
  if (!document.getElementById("gearbox-bar-fonts")) {
    const fonts = document.createElement("style");
    fonts.id = "gearbox-bar-fonts";
    fonts.textContent = `@font-face{font-family:"Agency FB";src:url("${FONT_URL}") format("truetype");font-display:swap}`;
    document.head.append(fonts);
    const ubuntu = document.createElement("link");
    ubuntu.rel = "stylesheet";
    ubuntu.href = "https://fonts.googleapis.com/css2?family=Ubuntu:wght@400;500;700&display=swap";
    document.head.append(ubuntu);
  }

  const dark = matchMedia("(prefers-color-scheme: dark)");
  /** The member's saved choice, shared with every Gearbox page: "light", "dark" or null. */
  const savedTheme = () =>
    document.cookie.match(/(?:^|; *)g3_theme=(light|dark)(?:;|$)/)?.[1] ?? null;
  /** Saves it for every page on the platform's domain: this app's address is one label below it. */
  const saveTheme = (theme) => {
    const domain = location.hostname.split(".").slice(1).join(".");
    const scope = domain.includes(".") || domain === "localhost" ? `; domain=${domain}` : "";
    const secure = location.protocol === "https:" ? "; secure" : "";
    document.cookie = `g3_theme=${theme}; path=/; max-age=31536000; samesite=lax${scope}${secure}`;
  };
  const bars = new Set();

  let loading = null;
  const loadTeam = () => {
    loading ??= fetch("/.well-known/gearbox/team.json", { credentials: "omit" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
    return loading;
  };

  const icon = (path, size = 17) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const MOON = '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>';
  const SUN =
    '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>';
  const MENU = '<path d="M4 6h16M4 12h16M4 18h16"/>';
  const CLOSE = '<path d="M18 6 6 18M6 6l12 12"/>';

  // packages/ui/src/nav-bar.css, for a shadow root: the same sizes, spacing and colors.
  const STYLE = `
:host{display:block;position:sticky;top:0;z-index:50}
.wrap{--nav-bg:var(--surface);--nav-line:var(--line);--nav-text:var(--muted);--nav-strong:var(--text);--nav-accent:var(--accent);--nav-control:var(--surface);--nav-control-line:color-mix(in srgb,var(--line),var(--muted) 9%);--nav-muted:color-mix(in srgb,var(--muted),var(--surface) 32%);font-family:"Ubuntu",system-ui,sans-serif}
.wrap.dark{--nav-text:color-mix(in srgb,var(--muted),var(--text) 41%);--nav-control:color-mix(in srgb,var(--surface),var(--text) 5%);--nav-control-line:color-mix(in srgb,var(--line),var(--text) 14%);--nav-muted:color-mix(in srgb,var(--muted),var(--surface) 20%)}
header{display:flex;align-items:center;height:56px;padding:0 24px;gap:28px;box-sizing:border-box;border-bottom:1px solid var(--nav-line);background:var(--nav-bg);color:var(--nav-text)}
.brand{flex-shrink:0;display:flex}
.wordmark{display:inline-flex;align-items:center;gap:10px;min-width:0;color:var(--nav-accent);font-family:var(--wordmark-font);font-size:26px;letter-spacing:.02em;line-height:1;text-decoration:none;white-space:nowrap}
.title{min-width:0;overflow:hidden;text-overflow:ellipsis}
.icon{display:block;width:30px;height:30px;flex-shrink:0}
img.icon.logo{width:auto;max-width:75px;object-fit:contain;border-radius:5px}
.initial{display:flex;align-items:center;justify-content:center;border-radius:7px;background:var(--fill);color:var(--on-fill);font:700 17px/1 "Ubuntu",system-ui,sans-serif;letter-spacing:0}
.pages{display:flex;flex:1;align-self:stretch;align-items:stretch;min-width:0;gap:28px;overflow-x:auto;scrollbar-width:none}
.pages::-webkit-scrollbar{display:none}
::slotted(a){display:flex;align-items:center;color:var(--nav-text);font-size:14px;font-weight:500;text-decoration:none;white-space:nowrap;transition:color 120ms}
::slotted(a:hover){color:var(--nav-strong)}
::slotted(a[aria-current]){color:var(--nav-accent);box-shadow:inset 0 -2px 0 var(--nav-accent)}
.end{display:flex;flex-shrink:0;align-items:center;gap:16px;margin-left:auto}
.text-link{color:var(--nav-text);font-size:14px;font-weight:500;text-decoration:none;white-space:nowrap}
.text-link:hover{color:var(--nav-strong)}
.hello{min-width:0;max-width:16rem;overflow:hidden;text-overflow:ellipsis}
button{font:inherit}
.theme{display:flex;align-items:center;gap:7px;margin:0;padding:9px 12px;border:1px solid var(--nav-control-line);border-radius:8px;background:var(--nav-control);color:var(--nav-text);font-size:13px;line-height:1;cursor:pointer}
.theme:hover{color:var(--nav-strong)}
.menu{display:flex;align-items:center;justify-content:center;margin:0 -14px 0 -8px;padding:6px;border:0;border-radius:8px;background:transparent;color:var(--nav-strong);cursor:pointer;flex-shrink:0}
a:focus-visible,button:focus-visible{outline:2px solid var(--nav-accent);outline-offset:2px}
.drawer{position:fixed;inset:0 auto 0 0;z-index:70;display:flex;flex-direction:column;width:260px;max-width:85vw;box-sizing:border-box;border-right:1px solid var(--nav-line);background:var(--nav-bg);color:var(--nav-text);transform:translateX(-100%);transition:transform 200ms ease;visibility:hidden}
.drawer.open{transform:translateX(0);visibility:visible}
.drawer-head{display:flex;align-items:center;justify-content:space-between;padding:16px 12px 16px 20px;border-bottom:1px solid var(--nav-line)}
.drawer-head .brand,.drawer-head .wordmark{min-width:0}.drawer-head .brand{flex-shrink:1}
.drawer-head .menu{margin:0}
.drawer-links{display:flex;flex:1;flex-direction:column;gap:16px;padding:16px;overflow-y:auto}
.group{display:flex;flex-direction:column;gap:2px}
.group+.group{padding-top:16px;border-top:1px solid var(--nav-line)}
.group-title{padding:0 8px 6px;color:var(--nav-muted);font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}
.link{position:relative;display:flex;align-items:center;height:44px;padding:0 8px;border-radius:8px;color:var(--nav-text);font-size:14px;font-weight:500;text-decoration:none;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.link:hover{color:var(--nav-strong)}
.link.active{color:var(--nav-accent)}
.link.active::after{content:"";position:absolute;top:50%;right:8px;width:6px;height:6px;border-radius:50%;background:var(--nav-accent);transform:translateY(-50%)}
.drawer-foot{display:flex;flex-direction:column;align-items:flex-start;gap:16px;padding:16px 20px 24px;border-top:1px solid var(--nav-line)}
.drawer-foot .theme{display:none}
.scrim{position:fixed;inset:0;z-index:60;margin:0;padding:0;border:0;background:rgba(0,0,0,.4);cursor:default}
.drawer-pages{display:none}
@media (max-width:1279px){header .theme .theme-label{display:none}header .theme{padding:8px}}
@media (min-width:768px) and (max-width:1023px){.hello{max-width:9rem}}
@media (max-width:767px){
header{gap:8px;padding:0 12px}.pages{display:none}
header .brand,header .wordmark{min-width:0}header .brand{flex-shrink:1}
.end{flex-shrink:100000;min-width:0}.end>:not(.hello){display:none}
.menu{margin:0}.drawer-pages{display:flex}.drawer-foot .theme{display:flex}}
@media (prefers-reduced-motion:reduce){.drawer{transition:none}}`;

  class GearboxBar extends HTMLElement {
    static get observedAttributes() {
      return ["app-name", "icon", "member", "sign-out", "help", "theme", "no-theme-toggle"];
    }
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._team = null;
      this._open = false;
      this._render = () => this.render();
      this._onKey = (event) => {
        if (event.key === "Escape" && this._open) this.toggle(false);
      };
      this._observer = new MutationObserver(() => this.render());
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
      bars.add(this);
      dark.addEventListener("change", this._render);
      // A choice made in another tab (another Gearbox app) shows when this one is back.
      window.addEventListener("focus", this._render);
      window.addEventListener("popstate", this._render);
      document.addEventListener("keydown", this._onKey);
      this.watch();
    }
    /** Follows the app's page links: a single-page app changing them, or moving on. */
    watch() {
      this._observer.observe(this, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["href", "aria-current"],
      });
    }
    disconnectedCallback() {
      bars.delete(this);
      dark.removeEventListener("change", this._render);
      window.removeEventListener("focus", this._render);
      window.removeEventListener("popstate", this._render);
      document.removeEventListener("keydown", this._onKey);
      this._observer.disconnect();
    }
    attributeChangedCallback() {
      if (this.isConnected) this.render();
    }
    /**
     * "light" or "dark": the theme attribute (the app pins one), else the member's saved choice,
     * else the team's default (system: the device's).
     */
    get mode() {
      const theme =
        this.getAttribute("theme") || savedTheme() || this._team?.defaultTheme || "system";
      return theme === "dark" || (theme === "system" && dark.matches) ? "dark" : "light";
    }
    /** Saves the member's choice ("light" or "dark") for every Gearbox page, this one included. */
    setTheme(theme) {
      if (theme !== "light" && theme !== "dark") return;
      saveTheme(theme);
      for (const bar of bars) bar.render();
      window.dispatchEvent(new CustomEvent("gearbox-theme", { detail: { theme } }));
    }
    /** Opens or closes the menu. */
    toggle(open) {
      if (this._open === open) return;
      this._open = open;
      const root = this.shadowRoot;
      root.querySelector(".drawer").classList.toggle("open", open);
      root.querySelector(".drawer").inert = !open;
      root.querySelector(".scrim").hidden = !open;
      root.querySelector("header .menu").setAttribute("aria-expanded", String(open));
      (open ? root.querySelector(".drawer .menu") : root.querySelector("header .menu")).focus();
    }
    /** The app's page links: the `<a>` elements inside it, the one for this page marked. */
    pageLinks() {
      const links = [...this.querySelectorAll(":scope > a[href]")];
      // The app marks its page with aria-current; otherwise the bar marks the longest link this
      // address is under (data-gearbox-current says it did, so it moves on when the page does).
      if (!links.some((a) => a.hasAttribute("aria-current") && !a.dataset.gearboxCurrent)) {
        const here = location.pathname;
        const under = links
          .map((a) => ({ a, path: new URL(a.href, location.href).pathname }))
          .filter(
            ({ a, path }) =>
              originOf(a.href) === location.origin &&
              (here === path || here.startsWith(path.endsWith("/") ? path : `${path}/`)),
          )
          .sort((x, y) => y.path.length - x.path.length)[0]?.a;
        this._observer.disconnect();
        for (const a of links) {
          if (a === under) {
            a.setAttribute("aria-current", "page");
            a.dataset.gearboxCurrent = "";
          } else {
            a.removeAttribute("aria-current");
            delete a.dataset.gearboxCurrent;
          }
        }
        if (this.isConnected) this.watch();
      }
      return links;
    }
    render() {
      const team = this._team;
      const mode = this.mode;
      const colors = team?.colors?.[mode] ?? null;
      if (colors && !this.hasAttribute("no-page-colors")) {
        const root = document.documentElement;
        for (const key of KEYS) root.style.setProperty(cssName(key), colors[key]);
        root.style.colorScheme = mode;
        root.dataset.gearboxTheme = mode;
      }
      const fallback =
        mode === "dark"
          ? {
              page: "#18181b",
              surface: "#1f1f23",
              inset: "#27272a",
              line: "#3f3f46",
              text: "#f4f4f5",
              muted: "#a1a1aa",
              accent: "#f4f4f5",
              fill: "#f4f4f5",
              onFill: "#18181b",
            }
          : {
              page: "#fafafa",
              surface: "#ffffff",
              inset: "#f4f4f5",
              line: "#e4e4e7",
              text: "#18181b",
              muted: "#71717a",
              accent: "#18181b",
              fill: "#18181b",
              onFill: "#ffffff",
            };
      const palette = colors ?? fallback;
      const vars = KEYS.map(
        (key) => `${cssName(key).replace("--gearbox-", "--")}:${palette[key]}`,
      ).join(";");
      const font = team?.font && team.font !== "system-ui" ? `"${team.font}",` : "";

      const appName = this.getAttribute("app-name") || document.title;
      const short = team?.shortName ?? "";
      const words =
        `${team?.prefixAppNames !== false && short ? `${short} ` : ""}${appName}`.toUpperCase();
      const home = team ? safeUrl(team.home) : "#";
      const appIcon = this.getAttribute("icon");
      const mark = appIcon
        ? `<img class="icon" src="${esc(safeUrl(appIcon))}" alt="">`
        : team?.avatar
          ? `<img class="icon logo" src="${esc(safeUrl(team.avatar))}" alt="">`
          : `<span class="icon initial" aria-hidden="true">${esc(([...appName][0] ?? "").toUpperCase())}</span>`;
      const brand = `<span class="brand"><a class="wordmark" href="${esc(location.origin)}/" title="${esc(team?.name ?? "")}">${mark}<span class="title">${esc(words)}</span></a></span>`;

      const member = this.getAttribute("member");
      const signOut = this.getAttribute("sign-out");
      const help = this.getAttribute("help");
      const next = mode === "dark" ? "light" : "dark";
      const toggle =
        this.hasAttribute("theme") || this.hasAttribute("no-theme-toggle")
          ? ""
          : `<button type="button" class="theme" aria-label="Switch to ${next} mode" title="Switch to ${next} mode">${icon(next === "dark" ? MOON : SUN)}<span class="theme-label">${next === "dark" ? "Dark mode" : "Light mode"}</span></button>`;

      const pages = this.pageLinks();
      const appLink = (item, current) =>
        `<a class="link${current ? " active" : ""}" href="${esc(safeUrl(item.url))}"${current ? ' aria-current="page"' : ""}>${esc(item.name)}</a>`;
      const apps = Array.isArray(team?.apps) ? team.apps : [];
      const links = Array.isArray(team?.links) ? team.links : [];
      const here = location.origin;
      const pagesGroup = pages.length
        ? `<div class="group drawer-pages">${pages
            .map((a) =>
              appLink({ name: a.textContent.trim(), url: a.href }, a.hasAttribute("aria-current")),
            )
            .join("")}</div>`
        : "";
      const appsGroup = `<div class="group"><span class="group-title">All Apps</span>${appLink({ name: "Portal", url: home }, false)}${apps
        .map((app) => appLink(app, originOf(app.url) === here))
        .join("")}</div>`;
      const linksGroup = links.length
        ? `<div class="group"><span class="group-title">Links</span>${links.map((link) => appLink(link, false)).join("")}</div>`
        : "";
      const drawer = `${pagesGroup}${appsGroup}${linksGroup}`;

      this.shadowRoot.innerHTML = `<style>${STYLE}</style><div class="wrap${mode === "dark" ? " dark" : ""}" style="${esc(vars)};--wordmark-font:${esc(font)}'Agency FB',sans-serif">
<header part="bar"><button type="button" class="menu" aria-label="Open menu" aria-expanded="false">${icon(MENU, 22)}</button>${brand}
<nav class="pages" aria-label="Pages"><slot></slot></nav>
<div class="end">${member ? `<a class="text-link hello" href="${esc(home)}account">Hello, ${esc(member)}!</a>` : ""}${toggle}</div></header>
<button type="button" class="scrim" aria-label="Close menu" hidden></button>
<div class="drawer" inert><div class="drawer-head">${brand}<button type="button" class="menu" aria-label="Close menu">${icon(CLOSE, 20)}</button></div>
<nav class="drawer-links" aria-label="Menu">${drawer}</nav>
<div class="drawer-foot">${toggle}${signOut ? `<a class="text-link" href="${esc(safeUrl(signOut))}">Sign out</a>` : ""}${help ? `<a class="text-link" href="${esc(safeUrl(help))}" target="_blank" rel="noreferrer">Need help?</a>` : ""}<a class="text-link" href="${esc(SOURCE_URL)}" target="_blank" rel="noreferrer">Gearbox source code</a></div></div></div>`;

      const root = this.shadowRoot;
      const wasOpen = this._open;
      this._open = false;
      root.querySelector("header .menu").addEventListener("click", () => this.toggle(true));
      root.querySelector(".drawer .menu").addEventListener("click", () => this.toggle(false));
      root.querySelector(".scrim").addEventListener("click", () => this.toggle(false));
      for (const button of root.querySelectorAll("button.theme")) {
        button.addEventListener("click", () => this.setTheme(next));
      }
      if (wasOpen) this.toggle(true);
    }
  }
  customElements.define("gearbox-bar", GearboxBar);
})();
