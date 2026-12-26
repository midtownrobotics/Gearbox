// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from "../../shared/plugin-types";
import { ClientDetailPage } from "./client-detail-page";
import { ClientsPage } from "./clients-page";
import { ControlsPage } from "./controls-page";
import { OverviewPage } from "./overview-page";
import { SiteDetailPage } from "./site-detail-page";
import { SitesPage } from "./sites-page";

export const networkPlugin: Plugin = {
  name: "network",
  routes: [
    { path: "/", element: <OverviewPage /> },
    { path: "/clients", element: <ClientsPage /> },
    { path: "/clients/:mac", element: <ClientDetailPage /> },
    { path: "/sites", element: <SitesPage /> },
    { path: "/sites/:site", element: <SiteDetailPage /> },
    { path: "/controls", element: <ControlsPage /> },
  ],
  navItems: [
    { label: "Overview", to: "/", order: 10, group: "Network" },
    { label: "Clients", to: "/clients", order: 11, group: "Network" },
    { label: "Sites", to: "/sites", order: 12, group: "Network", adminOnly: true },
    { label: "Controls", to: "/controls", order: 13, group: "Network", adminOnly: true },
  ],
};
