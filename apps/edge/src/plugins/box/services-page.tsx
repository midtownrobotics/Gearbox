// SPDX-License-Identifier: AGPL-3.0-only
import { EdgeServices, Page } from "@g3/ui";

/**
 * Which boxes run each of Edge's services, for admins (docs/roadmap/edge.md, E.5). The services
 * move to their own apps' Admin pages in E.6 and E.7; the picker is the same shared part.
 */
export function ServicesPage() {
  return (
    <Page
      title="Services"
      description="Choose which of your boxes run each service. A box starts or stops one within a minute of saving."
    >
      <EdgeServices app="edge" />
    </Page>
  );
}
