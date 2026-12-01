// SPDX-License-Identifier: AGPL-3.0-only
import { EdgeServices, Page } from "@g3/ui";
import type { Plugin } from "../../shared/plugin-types";

/** Which of the team's edge boxes run Network's services, for admins (docs/roadmap/edge.md, E.7). */
function AdminPage() {
  return (
    <Page
      title="Admin"
      description="Choose which of your edge boxes run Network, the shop drive and door sounds. A box starts or stops one within a minute of saving."
    >
      <EdgeServices app="network" />
    </Page>
  );
}

export const adminPlugin: Plugin = {
  name: "admin",
  routes: [{ path: "/admin", element: <AdminPage /> }],
  navItems: [{ label: "Admin", to: "/admin", order: 200, adminOnly: true }],
};
