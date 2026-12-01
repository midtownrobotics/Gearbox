// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "edge",
  name: "Edge",
  summary:
    "The team's edge boxes: add and update them, for other apps to run their services on (Network, printing, part lookup).",
  roles: ["admin"],
  integrations: ["edge box"],
  availability: "every team",
  preview:
    "Edge isn't ready for other teams yet. You're welcome to try it, but it may not work with your setup, and we can't promise help or fixes.",
  version: packageJson.version,
  hooks: { seed: false, delete: true, move: true, export: true, demo: false, storage: false },
  settings: [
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
