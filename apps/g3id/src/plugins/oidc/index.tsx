// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from "../../shared/plugin-types";
import { AuthorizePage } from "./authorize-page";

/** Signing in to the team's external apps (docs/roadmap/connections.md, C.4). */
export const oidcPlugin: Plugin = {
  name: "oidc",
  routes: [{ path: "/authorize", element: <AuthorizePage /> }],
};
