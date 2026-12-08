// SPDX-License-Identifier: AGPL-3.0-only
import { wordmark } from "@g3/site-config";
import { AppNavBar, type AppNavItem, activePath, loadTeamUiFrom, setTheme } from "@g3/ui";
import navBarCss from "@g3/ui/nav-bar.css?inline";
import { type Root, createRoot } from "react-dom/client";

// `<gearbox-bar>`: Gearbox's own top bar (@g3/ui's AppNavBar, nothing copied) for a team's own
// apps (docs/roadmap/connections.md). The gateway serves this build at
// /.well-known/gearbox/bar.js on each external app's address, beside the team's appearance
// (`team-ui`, G3ID's), its look (`team.json`) and the wordmark's font. The app's page has no
// Gearbox session, so the app says who's signed in and gives their apps (its GET /connect/team
// answer, as `team` or a `<script type="application/json">` inside); the `<a>` inside are its pages.

const BASE = "/.well-known/gearbox/";

/** The team as GET /connect/team (or team.json, without apps) gives it. */
type Team = {
  home: string;
  avatar: string | null;
  apps: { key: string; name: string; url: string }[] | null;
};

// The bar's styles, the wordmark's font and the colors' public names, once per page. The bar
// isn't in a shadow root: its CSS follows <html data-theme>, as on Gearbox's pages.
function addStyles() {
  if (document.getElementById("gearbox-bar-styles")) return;
  const style = document.createElement("style");
  style.id = "gearbox-bar-styles";
  style.textContent = `${navBarCss}
@font-face{font-family:"Agency FB";src:url("${BASE}agency-fb.ttf") format("truetype");font-display:swap}
:root{--gearbox-page:var(--g3-page);--gearbox-surface:var(--g3-surface);--gearbox-inset:var(--g3-inset);--gearbox-line:var(--g3-line);--gearbox-text:var(--g3-text);--gearbox-muted:var(--g3-muted);--gearbox-accent:var(--g3-accent);--gearbox-fill:var(--g3-brand);--gearbox-on-fill:var(--g3-on-brand)}
gearbox-bar{display:contents}gearbox-bar>a,gearbox-bar>script{display:none}`;
  document.head.prepend(style);
  const ubuntu = document.createElement("link");
  ubuntu.rel = "stylesheet";
  ubuntu.href = "https://fonts.googleapis.com/css2?family=Ubuntu:wght@400;500;700&display=swap";
  document.head.append(ubuntu);
}

let appearance: Promise<void> | null = null;
let look: Promise<Team | null> | null = null;

class GearboxBar extends HTMLElement {
  static get observedAttributes() {
    return ["app-name", "icon", "member", "sign-out", "help"];
  }
  private root: Root | null = null;
  private given: Team | null = null;
  private fromGateway: Team | null = null;
  private mount: HTMLDivElement | null = null;
  private ready = false;
  // The app changing its page links (not the bar drawing itself).
  private readonly observer = new MutationObserver((records) => {
    if (records.some((record) => !this.mount?.contains(record.target))) this.draw();
  });
  private readonly onMove = () => this.draw();

  /** The member's GET /connect/team answer, with the apps they can open. */
  set team(value: Team | null) {
    this.given = value;
    this.draw();
  }
  get team(): Team | null {
    return this.given ?? this.fromGateway;
  }
  /** Switches light/dark for every Gearbox page, this one included. */
  setTheme(theme: "light" | "dark") {
    if (theme === "light" || theme === "dark") setTheme(theme);
  }

  connectedCallback() {
    addStyles();
    const inline = this.querySelector(':scope > script[type="application/json"]');
    if (inline && !this.given) {
      try {
        this.given = JSON.parse(inline.textContent ?? "") as Team;
      } catch {}
    }
    if (!this.root) {
      this.mount = document.createElement("div");
      this.mount.style.display = "contents";
      this.append(this.mount);
      this.root = createRoot(this.mount);
    }
    // The team's colors and names first, so the bar never shows another team's.
    appearance ??= loadTeamUiFrom(`${BASE}team-ui`);
    appearance.then(() => {
      this.ready = true;
      this.draw();
    });
    if (!this.given) {
      look ??= fetch(`${BASE}team.json`, { credentials: "omit" })
        .then((res) => (res.ok ? (res.json() as Promise<Team>) : null))
        .catch(() => null);
      look.then((team) => {
        this.fromGateway = team;
        this.draw();
      });
    }
    this.observer.observe(this, { childList: true, attributes: true, subtree: true });
    window.addEventListener("popstate", this.onMove);
  }

  disconnectedCallback() {
    this.observer.disconnect();
    window.removeEventListener("popstate", this.onMove);
  }

  attributeChangedCallback() {
    this.draw();
  }

  /** The app's pages: the `<a>` inside, the one for this page marked (or the app's aria-current). */
  private pages(): AppNavItem[] {
    const links = [...this.querySelectorAll<HTMLAnchorElement>(":scope > a[href]")];
    const ours = links.filter((a) => new URL(a.href).origin === location.origin);
    const marked = links.find((a) => a.hasAttribute("aria-current"));
    const current = marked
      ? marked.href
      : activePath(
          location.pathname,
          ours.map((a) => new URL(a.href).pathname),
        );
    return links.map((a) => ({
      key: a.href,
      label: a.textContent?.trim() ?? "",
      href: a.getAttribute("href") ?? a.href,
      active: marked ? a === marked : ours.includes(a) && new URL(a.href).pathname === current,
    }));
  }

  private draw() {
    const team = this.team;
    if (!this.root || !this.ready || !team) return;
    const member = this.getAttribute("member");
    const signOut = this.getAttribute("sign-out");
    this.root.render(
      <AppNavBar
        title={wordmark(this.getAttribute("app-name") || document.title)}
        icon={this.getAttribute("icon") ?? undefined}
        homeHref="/"
        items={this.pages()}
        actions={
          signOut ? (
            <a className="g3-nav-text-link" href={signOut}>
              Sign out
            </a>
          ) : undefined
        }
        account={!!member}
        outside={{
          home: team.home,
          avatar: team.avatar,
          member: member ? { name: member } : null,
          apps: this.given?.apps ?? null,
          help: this.getAttribute("help") ?? undefined,
        }}
      />,
    );
  }
}

if (!customElements.get("gearbox-bar")) customElements.define("gearbox-bar", GearboxBar);
