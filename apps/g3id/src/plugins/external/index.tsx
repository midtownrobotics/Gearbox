// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from "../../shared/plugin-types";
import { ConsentPage } from "./consent-page";

/** Opening the team's external apps (docs/roadmap/connections.md, "Sign-in through the gateway"). */
export const externalPlugin: Plugin = {
  name: "external",
  routes: [{ path: "/external", element: <ConsentPage /> }],
};
