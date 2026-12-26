// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "pit",
  name: "Pit",
  summary: "The pit at an event: checklists, match schedule and the team's stream.",
  roles: ["admin", "member", "kiosk"],
  integrations: ["the blue alliance"],
  availability: "every team",
  version: packageJson.version,
  hooks: { seed: false, delete: true, move: true, export: true, demo: true, storage: true },
  settings: [
    {
      key: "eventKey",
      label: "The Blue Alliance event key",
      type: "text",
      default: null,
      help: "Like 2026nyro",
      editedBy: "admin",
      page: "/admin",
    },
    {
      key: "nexusEventKey",
      label: "Nexus event key",
      type: "text",
      default: null,
      editedBy: "admin",
      page: "/admin",
    },
    {
      key: "iframeUrl",
      label: "Stream link",
      type: "url",
      default: null,
      editedBy: "admin",
      page: "/admin",
    },
    {
      key: "matchLogsWhenFull",
      label: "When Pit has 20 match logs",
      type: "choice",
      choices: [
        { value: "skip-new", label: "Don't save new ones" },
        { value: "delete-oldest", label: "Delete the oldest logs" },
      ],
      default: "skip-new",
      editedBy: "mentor",
      page: "/logs",
    },
  ],
  plugins: [],
  // On the team's edge boxes (Edge, docs/roadmap/pit-log-service.md): the match log downloader.
  services: [
    {
      name: "logs",
      label: "Match log downloader",
      summary:
        "Copies the robot's match logs when the box is on the robot's network, and uploads them to Pit.",
      bundle: "pit-logs",
      boxes: "many",
      needs: ["two network links"],
      page: "/admin",
      options: [
        {
          key: "keepDays",
          label: "Days to keep a log after upload",
          help: "Logs leave the box this many days after Pit has them.",
          env: "EDGE_KEEP_DAYS",
          default: "14",
        },
      ],
    },
  ],
  // For a box's display (Edge, docs/roadmap/edge.md E.12): signed in as the display, which only reads.
  screens: [
    {
      name: "monitor",
      label: "Monitor",
      summary: "The next match, the queue, batteries and checklists, for the pit's screen.",
      // Always full screen: no bar, no Full screen button.
      source: { kind: "page", path: "/monitor?fullscreen" },
      session: "display",
      // Who's in the pit now (shared/in-the-pit.tsx).
      reads: ["schedule"],
      input: "none",
    },
  ],
});
