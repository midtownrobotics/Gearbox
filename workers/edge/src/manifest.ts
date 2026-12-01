// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "edge",
  name: "Edge",
  summary:
    "The team's own network box: data use, blocking, printing, a shop drive and door sounds.",
  roles: ["admin", "member"],
  integrations: ["edge box"],
  availability: "every team",
  preview:
    "Edge isn't ready for other teams yet. You're welcome to try it, but it may not work with your setup, and we can't promise help or fixes.",
  version: packageJson.version,
  hooks: { seed: false, delete: true, move: true, export: true, demo: true, storage: false },
  settings: [
    {
      key: "capBytes",
      label: "Monthly data cap",
      type: "bytes",
      default: 0,
      help: "0 means no cap",
      editedBy: "admin",
      page: "/network",
    },
    {
      key: "cycleStartDay",
      label: "Billing day",
      type: "number",
      default: 1,
      min: 1,
      max: 31,
      help: "Day of the month the data cap starts again",
      editedBy: "admin",
      page: "/network",
    },
    {
      key: "enforce",
      label: "Blocking on",
      type: "boolean",
      default: false,
      editedBy: "admin",
      page: "/network/controls",
    },
    {
      key: "dnsHardening",
      label: "DNS hardening",
      type: "boolean",
      default: false,
      help: "Devices can only use the box's DNS",
      editedBy: "admin",
      page: "/network/controls",
    },
    {
      key: "boxKey",
      label: "Box keys",
      type: "secret",
      default: null,
      help: "Each box gets its own when it's paired on the Boxes page",
      editedBy: "admin",
      page: "/boxes",
      integration: "edge box",
    },
  ],
  plugins: [],
});
