// SPDX-License-Identifier: AGPL-3.0-only
// The app's pages, as React components. The server renders them to HTML (server.tsx).

import type { ReactNode } from "react";

/** The signed-in member, from the gateway's X-Gearbox-Member header (only what this page uses). */
export type Member = { name: string };

/** The member's team, from the platform API's GET /connect/team (only what this page uses). */
export type Team = { name: string } & Record<string, unknown>;

// <gearbox-bar> is Gearbox's, not React's: tell TypeScript its attributes.
declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "gearbox-bar": { "app-name": string; member?: string; children?: ReactNode };
    }
  }
}

export const APP_NAME = "Hello World";

/** Every page: the team bar at the top, then the page's own content. */
export function Layout({
  member,
  team,
  children,
}: { member?: Member; team?: Team | null; children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{APP_NAME}</title>
        {/* The team bar, served by Gearbox on this app's own address. */}
        <script src="/.well-known/gearbox/bar.js" defer />
        <style>{STYLES}</style>
      </head>
      <body>
        {member && <TeamBar member={member} team={team ?? null} />}
        <main>{children}</main>
      </body>
    </html>
  );
}

/**
 * Gearbox's team bar: the app's name, its pages (the links inside), who's signed in, and the
 * team (the member's /connect/team answer) for the colors and the apps in its menu.
 */
function TeamBar({ member, team }: { member: Member; team: Team | null }) {
  return (
    <gearbox-bar app-name={APP_NAME} member={member.name}>
      {/*
        The app's pages, across the bar in this order (in its menu on a phone). To add one, add
        a link here, and answer its path in server.tsx with a page wrapped in Layout. The bar
        marks the link for the page you're on; give one aria-current="page" if it guesses wrong.
        A page only admins may see: add its link only when member.roles includes "admin", and
        check the role on the server too, since hiding a link doesn't stop anyone opening it.
      */}
      <a href="/">Home</a>
      {/*
        The team, for the bar's menu: only the member's token can say which apps they can open,
        so the bar can't ask for it itself. Without this it still draws (from the gateway's
        team.json), but with no apps in its menu. It's data, not code (type="application/json"),
        and written as it is, since React's escaping would break the JSON.
      */}
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON made safe by safeJson */}
      <script type="application/json" dangerouslySetInnerHTML={{ __html: safeJson(team) }} />
    </gearbox-bar>
  );
}

export function HomePage({ member, team }: { member: Member; team: Team | null }) {
  return (
    <Layout member={member} team={team}>
      <div className="card">
        <h1>Hello, {member.name}!</h1>
        <p>
          Welcome to {team?.name ?? "your team"}'s {APP_NAME} app.
        </p>
      </div>
    </Layout>
  );
}

/** A short message instead of a page: not signed in, not found, an error. */
export function MessagePage({ children }: { children: ReactNode }) {
  return (
    <Layout>
      <p>{children}</p>
    </Layout>
  );
}

// The bar sets these variables to the team's colors, light or dark.
const STYLES = `
  body { margin: 0; font-family: system-ui, sans-serif; background: var(--gearbox-page); color: var(--gearbox-text); }
  main { max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
  .card { background: var(--gearbox-surface); border: 1px solid var(--gearbox-line); border-radius: 0.75rem; padding: 1.25rem; }
  a { color: var(--gearbox-accent); }
`;

/** JSON that's safe inside a <script>: "</script>" in a name can't end it early. */
const safeJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
