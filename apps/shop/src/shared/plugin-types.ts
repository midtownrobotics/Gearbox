// SPDX-License-Identifier: AGPL-3.0-only
import type { AppName } from "@g3/site-config";
import type { ReactElement } from "react";

export interface PluginRoute {
  path: string;
  element: ReactElement;
}

export interface PluginNavItem {
  label: string;
  to: string;
  order: number;
  requiresAuth?: boolean;
  /** Only while the team has this app on (Print needs Edge). */
  needsApp?: AppName;
}

export interface Plugin {
  name: string;
  routes: PluginRoute[];
  navItems?: PluginNavItem[];
}
