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
  /** Only shown to the team's admins. */
  requiresAdmin?: boolean;
  /** Items with the same group are shown together under its name. */
  group?: string;
  /** Only while the team has this app on (Boxes: Edge, switched on on Integrations). */
  needsApp?: AppName;
}

export interface Plugin {
  name: string;
  routes: PluginRoute[];
  navItems?: PluginNavItem[];
}
