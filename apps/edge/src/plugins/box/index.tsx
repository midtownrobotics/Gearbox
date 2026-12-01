// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from "../../shared/plugin-types";
import { AddBoxPage } from "./add-box-page";
import { BoxesPage } from "./boxes-page";
import { ServicesPage } from "./services-page";

export const boxPlugin: Plugin = {
  name: "box",
  routes: [
    { path: "/boxes", element: <BoxesPage /> },
    { path: "/boxes/add", element: <AddBoxPage /> },
    { path: "/services", element: <ServicesPage /> },
  ],
  navItems: [
    { label: "Services", to: "/services", order: 99, adminOnly: true },
    { label: "Boxes", to: "/boxes", order: 100, adminOnly: true },
  ],
};
