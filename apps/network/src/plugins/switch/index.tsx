// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from "../../shared/plugin-types";
import { DoorSoundsPage } from "./sounds-page";
import { SoundSubmissionsPage } from "./submissions-page";

export const switchPlugin: Plugin = {
  name: "switch",
  routes: [
    { path: "/door-sounds", element: <DoorSoundsPage /> },
    { path: "/sound-requests", element: <SoundSubmissionsPage /> },
  ],
  navItems: [
    { label: "Suggest a sound", to: "/sound-requests", order: 71, group: "Door Sounds" },
    {
      label: "Door Sounds",
      to: "/door-sounds",
      order: 70,
      group: "Door Sounds",
      mentorOnly: true,
    },
  ],
};
