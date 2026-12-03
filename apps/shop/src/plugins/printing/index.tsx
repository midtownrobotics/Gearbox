// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from "../../shared/plugin-types";
import { PrintPage } from "./print-page";
import { PrintersPage } from "./printers-page";

// Printing on the team's edge boxes (docs/roadmap/edge.md, E.6): Print for members (only while the
// team has Edge on), Printers for admins, from the Admin page.
export const printingPlugin: Plugin = {
  name: "printing",
  routes: [
    { path: "/print", element: <PrintPage /> },
    { path: "/admin/printers", element: <PrintersPage /> },
  ],
  navItems: [{ label: "Print", to: "/print", order: 4, requiresAuth: true, needsApp: "edge" }],
};
