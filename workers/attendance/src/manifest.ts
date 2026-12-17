// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "attendance",
  name: "Attendance",
  summary: "Shop sign-in and sign-out at a kiosk, with hours and a leaderboard.",
  roles: ["admin", "member", "kiosk"],
  integrations: [],
  availability: "every team",
  version: packageJson.version,
  hooks: { seed: false, delete: true, move: true, export: true, demo: true, storage: false },
  // Edited on its own Admin page.
  settings: [
    {
      key: "schoolYearStart",
      label: "School year starts",
      type: "day of year",
      default: "08-01",
      help: "Month and day; hours count from here",
      editedBy: "admin",
      page: "/admin",
    },
    {
      key: "autoSignOutHours",
      label: "Auto sign-out",
      type: "number",
      default: 12,
      min: 1,
      max: 24,
      help: "Hours; a session open longer is closed and doesn't count",
      editedBy: "admin",
      page: "/admin",
    },
  ],
  plugins: [],
  // For a box's display (Edge, docs/roadmap/edge.md E.12): signed in as the display, which may
  // read the live code (GET /code).
  screens: [
    {
      name: "kiosk",
      label: "Sign-in QR codes",
      summary: "The sign-in and sign-out QR codes members scan.",
      source: { kind: "page", path: "/kiosk" },
      session: "display",
      input: "none",
    },
  ],
});
