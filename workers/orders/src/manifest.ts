// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "orders",
  name: "Orders",
  summary: "Parts requests, approvals, vendor carts, budgets and deliveries.",
  roles: ["admin", "mentor", "member", "kiosk"],
  integrations: ["slack or discord", "edge box", "share-a-cart"],
  availability: "every team",
  version: packageJson.version,
  hooks: { seed: true, delete: true, move: true, export: true, demo: true, storage: false },
  settings: [
    {
      key: "currency",
      label: "Currency",
      type: "text",
      default: "USD",
      help: "A 3-letter code (USD, CAD, EUR) for budgets and prices",
      editedBy: "mentor",
      page: "/admin",
    },
    {
      key: "fiscalYearStart",
      label: "Fiscal year starts",
      type: "month",
      default: 7,
      help: "Budgets run from this month",
      editedBy: "mentor",
      page: "/admin",
    },
    {
      key: "salesTaxPercent",
      label: "Default sales tax rate",
      type: "number",
      default: 0,
      min: 0,
      max: 100,
      help: "A percent of a new order's items, at vendors that charge tax",
      editedBy: "mentor",
      page: "/admin",
    },
    {
      key: "namingTemplate",
      label: "Request names",
      type: "text",
      default: "{vendor} {sku} – {title}",
      help: "Must include {title}",
      editedBy: "mentor",
      page: "/admin",
    },
    {
      key: "inventoryRequired",
      label: "Receiving needs an Inventory place",
      type: "boolean",
      default: false,
      editedBy: "mentor",
      page: "/admin",
    },
  ],
  plugins: [],
  // What Orders runs on the team's edge boxes (docs/roadmap/edge.md, E.6): admins choose the boxes
  // on Orders' Admin page.
  services: [
    {
      name: "lookup",
      label: "Part lookup",
      summary:
        "Fills in a part's details from vendor links Orders can't read by itself, such as Amazon, McMaster-Carr and DigiKey.",
      bundle: "lookup",
      boxes: "many",
      needs: [],
      page: "/admin",
      options: [],
    },
  ],
});
