// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "edge",
  name: "Edge",
  summary:
    "Edge boxes: small computers in the shop that other apps run on (Network, printing, part lookup).",
  roles: ["admin"],
  integrations: ["edge box"],
  availability: "every team",
  preview:
    "Edge isn't ready for other teams yet. You're welcome to try it, but it may not work with your setup, and we can't promise help or fixes.",
  version: packageJson.version,
  // No pages of its own: its Boxes page is in Portal's admin, and it's switched on there, on
  // Integrations.
  switchedOn: "integrations",
  hooks: { seed: false, delete: true, move: true, export: true, demo: false, storage: false },
  settings: [
    {
      key: "boxKey",
      label: "Box keys",
      type: "secret",
      default: null,
      help: "Each box gets its own when it's added on the Boxes page",
      editedBy: "admin",
      page: "portal:/admin/boxes",
      integration: "edge box",
    },
  ],
  plugins: [],
});
