// SPDX-License-Identifier: AGPL-3.0-only
import {
  type PortalTileKey,
  type TeamUiLinkKey,
  appUrl,
  completeAppOrder,
  customTileKey,
  externalTileKey,
  faviconUrl,
  pageTeamId,
  portalAppLabels,
  teamLabel,
} from "@g3/site-config";
import {
  Loading,
  NotYourTeam,
  PublicSiteLink,
  TeamIcon,
  buttonClass,
  rememberTeam,
  signInUrl,
  useExternalApps,
  usePageTeamAvatar,
  useTeamApps,
  useTeamNames,
  useTeamUiSettings,
} from "@g3/ui";
import { type ReactNode, useEffect, useState } from "react";
import type { IconType } from "react-icons";
import { FaDiscord, FaGithub, FaGlobe, FaInstagram, FaSlack } from "react-icons/fa";
import attendanceIcon from "../../assets/app-icons/attendance.svg";
import inventoryIcon from "../../assets/app-icons/inventory.svg";
import networkIcon from "../../assets/app-icons/network.svg";
import ordersIcon from "../../assets/app-icons/orders.svg";
import pitIcon from "../../assets/app-icons/pit.svg";
import plannerIcon from "../../assets/app-icons/planner.svg";
import scheduleIcon from "../../assets/app-icons/schedule.svg";
import scoutingIcon from "../../assets/app-icons/scouting.svg";
import shopIcon from "../../assets/app-icons/shop.svg";
import skillsIcon from "../../assets/app-icons/skills.svg";
import { useMe } from "../../shared/me";
import { BlueAllianceIcon, FirstIcon, Match13Icon, StatboticsIcon } from "./link-icons";
import { HomeNotifications } from "./notifications";
import { TermsNotice } from "./terms-notice";

// The team's apps show their own app icon, its accent in the team's primary color (TeamIcon).
// Other links are drawn to match it: a black tile with a white symbol, and a ↗ in that color for
// sites outside the team's apps. (`bg-black` isn't touched by dark mode, and neither is the
// color variable used directly, where the `text-primary-500` class would be lightened.)
type App = {
  /** Which tile it is, for the team's order (Team Appearance's "Apps grid order"); for an app, its slug. */
  key: PortalTileKey;
  label: string;
  href: string;
  external?: boolean;
  linkKey?: TeamUiLinkKey;
  /** Shown on hover: an external app's summary. */
  title?: string;
} & ({ tile: string } | { icon?: IconType; logoSrc?: string; favicon?: string; initial?: string });

const APPS: App[] = [
  {
    key: "shop",
    label: "Shop",
    href: appUrl("shop"),
    tile: shopIcon,
  },
  {
    key: "pit",
    label: "Pit",
    href: appUrl("pit"),
    tile: pitIcon,
  },
  {
    key: "skillTree",
    label: "Skill Tree",
    href: appUrl("skillTree"),
    tile: skillsIcon,
  },
  {
    key: "scouting",
    label: "Scouting",
    href: appUrl("scouting"),
    tile: scoutingIcon,
  },
  {
    key: "orders",
    label: "Orders",
    href: appUrl("orders"),
    tile: ordersIcon,
  },
  {
    key: "inventory",
    label: "Inventory",
    href: appUrl("inventory"),
    tile: inventoryIcon,
  },
  {
    key: "schedule",
    label: "Schedule",
    href: appUrl("schedule"),
    tile: scheduleIcon,
  },
  {
    key: "planner",
    label: "Planner",
    href: appUrl("planner"),
    tile: plannerIcon,
  },
  {
    key: "attendance",
    label: "Attendance",
    href: appUrl("attendance"),
    tile: attendanceIcon,
  },
  {
    key: "network",
    label: "Network",
    href: appUrl("network"),
    tile: networkIcon,
  },
  {
    label: "Public Site",
    key: "publicSite",
    linkKey: "publicSite",
    href: "",
    icon: FaGlobe,
    external: true,
  },
  {
    label: "Slack",
    key: "slack",
    linkKey: "slack",
    href: "",
    icon: FaSlack,
    external: true,
  },
  {
    label: "Discord",
    key: "discord",
    linkKey: "discord",
    href: "",
    icon: FaDiscord,
    external: true,
  },
  {
    label: "GitHub",
    key: "github",
    linkKey: "github",
    href: "",
    icon: FaGithub,
    external: true,
  },
  {
    label: "Instagram",
    key: "instagram",
    linkKey: "instagram",
    href: "",
    icon: FaInstagram,
    external: true,
  },
  {
    label: "FRC-Events",
    key: "frcEvents",
    linkKey: "frcEvents",
    href: "",
    icon: FirstIcon,
    external: true,
  },
  {
    label: "The Blue Alliance",
    key: "blueAlliance",
    linkKey: "blueAlliance",
    href: "",
    icon: BlueAllianceIcon,
    external: true,
  },
  {
    label: "Statbotics",
    key: "statbotics",
    linkKey: "statbotics",
    href: "",
    icon: StatboticsIcon,
    external: true,
  },
  {
    key: "match13",
    label: "match13",
    linkKey: "match13",
    href: "",
    icon: Match13Icon,
    external: true,
  },
];

/** The public site's tile: the team's avatar (Team Appearance), or a globe without one. */
function publicSiteMark(avatar: string | undefined): { logoSrc?: string; icon?: IconType } {
  return avatar ? { logoSrc: avatar } : { logoSrc: undefined, icon: FaGlobe };
}

const isApp = (key: PortalTileKey) => key in portalAppLabels;

/**
 * A custom link's mark: the site's own icon, loaded straight from the site by the browser, or a
 * globe when it has none.
 */
/** A site's icon; without one, `fallback` (a globe). */
function Favicon({ src, fallback = <FaGlobe /> }: { src: string; fallback?: ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (failed) return fallback;
  return (
    <img
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      className="w-7.5 h-7.5 object-contain"
      onError={() => setFailed(true)}
    />
  );
}

/** The team's home for someone signed out: sign in, join the team, or see its public site. */
function FrontDoor() {
  const names = useTeamNames();
  return (
    <main className="flex flex-1 items-center justify-center bg-page px-6 py-12">
      <div className="w-full max-w-sm space-y-8 text-center">
        <div>
          <p className="text-sm font-semibold uppercase tracking-widest text-primary-500">
            {teamLabel(pageTeamId)}
          </p>
          <h1 className="mt-1 text-4xl text-secondary-900">{names.name}</h1>
        </div>
        <div className="space-y-3">
          <a href={signInUrl()} className={`${buttonClass("primary", "lg")} w-full`}>
            Sign in
          </a>
          <a href={`${appUrl("id")}/signup`} className={`${buttonClass("secondary", "lg")} w-full`}>
            Sign up
          </a>
        </div>
        <div className="space-y-2">
          <PublicSiteLink />
          <NotYourTeam />
        </div>
      </div>
    </main>
  );
}

export function HomePage() {
  const teamUi = useTeamUiSettings();
  const avatar = usePageTeamAvatar();
  const me = useMe();
  const teamApps = useTeamApps(!!me);
  // The team's own apps this member can open (docs/roadmap/connections.md), in the grid's order.
  const externalApps = useExternalApps(!!me);
  const authState = me === undefined ? "checking" : me ? "authenticated" : "unauthenticated";
  // A member signed in on their team's home: the platform's site offers it as "My team".
  useEffect(() => {
    if (me) rememberTeam(pageTeamId);
  }, [me]);
  // In the team's order; a tile its saved order doesn't name keeps its default place.
  // From a G3ID older than custom links: none.
  const customLinks = teamUi.customLinks ?? [];
  const order = completeAppOrder(
    teamUi.appOrder ?? [],
    customLinks,
    externalApps.map((app) => app.slug),
  );
  const rank = (app: App) => order.indexOf(app.key);
  const custom: App[] = customLinks.map((link) => ({
    key: customTileKey(link.id),
    label: link.label,
    href: link.url,
    favicon: faviconUrl(link.url),
    external: true,
  }));
  // The app's own icon (its /favicon.ico, which the gateway passes on as an image) on a black
  // tile, or its initial without one; opened in the same tab like the team's built-in apps.
  const external: App[] = externalApps.map((app) => ({
    key: externalTileKey(app.slug),
    label: app.name,
    href: app.url,
    title: app.summary || undefined,
    favicon: faviconUrl(app.url),
    initial: [...app.name][0]?.toUpperCase(),
  }));
  const apps = [...APPS, ...custom, ...external]
    .sort((a, b) => rank(a) - rank(b))
    .map((app) => {
      if (!app.linkKey) return app;
      return {
        ...app,
        // The team's own links (Team Appearance); a link it hasn't set is left out.
        href: teamUi.links[app.linkKey] ?? "",
        ...(app.linkKey === "publicSite" ? publicSiteMark(avatar) : {}),
      };
    });

  if (authState === "checking" || (authState === "authenticated" && teamApps === null)) {
    return (
      <main className="flex-1 bg-page flex items-center justify-center px-6">
        <Loading />
      </main>
    );
  }

  // Signed out: the team's front door. Portal is the one place that doesn't go straight to sign in.
  if (authState === "unauthenticated") return <FrontDoor />;

  return (
    <main className="flex-1 bg-page px-6 py-12">
      <div className="max-w-2xl mx-auto">
        <div className="mb-10">
          <p className="text-primary-600 text-sm font-semibold uppercase tracking-widest mb-1">
            {teamLabel(pageTeamId)}
          </p>
          <h1 className="text-4xl font-bold text-secondary-900">{teamUi.shortName} Gearbox</h1>
          {me?.isAdmin && teamApps !== "all" && (teamApps?.size ?? 0) <= 2 && (
            <p className="mt-4 rounded-lg border border-line bg-surface p-4 text-secondary-700">
              Your team has no apps switched on yet.{" "}
              <a href="/admin/apps" className="font-semibold text-primary-600 hover:underline">
                Choose your apps
              </a>
            </p>
          )}
        </div>

        <TermsNotice />

        <div className="grid grid-cols-4 sm:grid-cols-5 gap-x-4 gap-y-8">
          {apps
            .filter(
              (app) =>
                app.href &&
                (!app.linkKey || !teamUi.hiddenLinks?.includes(app.linkKey)) &&
                // Only the apps the team has on.
                (!isApp(app.key) || teamApps === "all" || teamApps?.has(app.key)),
            )
            .map((app) => {
              return (
                <a
                  key={app.key}
                  href={app.href}
                  title={app.title}
                  target={app.external ? "_blank" : undefined}
                  rel={app.external ? "noopener noreferrer" : undefined}
                  className="flex flex-col items-center gap-2 group"
                >
                  {"tile" in app ? (
                    <TeamIcon
                      src={app.tile}
                      className="w-16 h-16 shadow-lg rounded-[14px] transition-transform duration-150 group-hover:scale-110"
                    />
                  ) : (
                    <div className="relative w-16 h-16 rounded-[14px] bg-black flex items-center justify-center shadow-lg transition-transform duration-150 group-hover:scale-110">
                      {app.logoSrc ? (
                        // As big as the other tiles' icons, clear of the corner's ↗, with the
                        // bar's rounded corners.
                        <img
                          src={app.logoSrc}
                          alt=""
                          className="w-7.5 h-7.5 object-contain rounded-[5px]"
                        />
                      ) : "favicon" in app && app.favicon ? (
                        <span className="text-white text-[34px]">
                          <Favicon
                            src={app.favicon}
                            fallback={
                              app.initial ? (
                                <span
                                  className="block text-[30px] font-semibold leading-none"
                                  aria-hidden
                                >
                                  {app.initial}
                                </span>
                              ) : undefined
                            }
                          />
                        </span>
                      ) : app.icon ? (
                        <span className="text-white text-[34px]">
                          <app.icon />
                        </span>
                      ) : "initial" in app && app.initial ? (
                        <span
                          className="text-white text-[30px] font-semibold leading-none"
                          aria-hidden
                        >
                          {app.initial}
                        </span>
                      ) : null}
                      {app.external && (
                        <span
                          className="absolute top-1.5 right-2 text-[11px] font-bold leading-none text-[var(--color-primary-500)]"
                          aria-hidden
                        >
                          ↗
                        </span>
                      )}
                    </div>
                  )}
                  <span className="w-full min-w-0 break-words text-xs text-center leading-tight transition-colors text-secondary-600 group-hover:text-secondary-900">
                    {app.label}
                  </span>
                </a>
              );
            })}
        </div>

        <HomeNotifications />
      </div>
    </main>
  );
}
