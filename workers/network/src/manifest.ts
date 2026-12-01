// SPDX-License-Identifier: AGPL-3.0-only
import { defineManifest } from "@g3/auth";
import packageJson from "../package.json";

// What this app tells the platform about itself (roadmap 4.1; the type is in @g3/auth).
export const manifest = defineManifest({
  slug: "network",
  name: "Network",
  summary:
    "The shop network, through the team's edge box: data use by device and site, blocking, a shared drive and door sounds.",
  roles: ["admin", "member"],
  integrations: ["edge box"],
  availability: "every team",
  preview:
    "Network isn't ready for other teams yet. You're welcome to try it, but it may not work with your setup, and we can't promise help or fixes.",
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
      page: "/",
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
      page: "/",
    },
    {
      key: "enforce",
      label: "Blocking on",
      type: "boolean",
      default: false,
      editedBy: "admin",
      page: "/controls",
    },
    {
      key: "dnsHardening",
      label: "DNS hardening",
      type: "boolean",
      default: false,
      help: "Devices can only use the box's DNS",
      editedBy: "admin",
      page: "/controls",
    },
    {
      key: "recordSites",
      label: "Record sites",
      type: "boolean",
      default: false,
      help: "The sites each device uses, seen only by admins; switching it off deletes them",
      editedBy: "admin",
      page: "/controls",
    },
  ],
  plugins: [],
  // What Network runs on the team's edge boxes (docs/roadmap/edge.md, E.7): admins choose the
  // boxes on Network's Admin page.
  services: [
    {
      name: "router",
      label: "Network",
      summary:
        "Data use by device and site, who's online, and blocking. Runs on the box that's the shop's router.",
      bundle: "network",
      boxes: "one",
      needs: ["two network ports"],
      page: "/admin",
      options: [
        {
          key: "lanInterface",
          label: "Shop network port",
          help: "Its name on the box",
          env: "EDGE_LAN_IF",
          default: "lan0",
        },
        {
          key: "wanInterface",
          label: "Internet port",
          help: "Its name on the box",
          env: "EDGE_WAN_IF",
          default: "wan0",
        },
        {
          key: "lanIp",
          label: "Box's shop network address",
          env: "EDGE_LAN_IP",
          default: "192.168.50.1",
        },
      ],
    },
    {
      name: "drive",
      label: "Shop drive",
      summary: "A shared drive for big files on the shop network.",
      bundle: "drive",
      boxes: "one",
      needs: [],
      page: "/admin",
      options: [
        {
          key: "host",
          label: "Address it answers on",
          help: "The box's address on the shop network",
          env: "EDGE_DRIVE_HOST",
          default: "192.168.50.1",
        },
      ],
    },
    {
      name: "door-sounds",
      label: "Door sounds",
      summary: "Plays a sound when the shop door opens.",
      bundle: "switch",
      boxes: "one",
      needs: ["gpio", "audio"],
      page: "/admin",
      options: [
        {
          key: "gpio",
          label: "Door switch input",
          help: "The GPIO value file the switch is wired to",
          env: "EDGE_SWITCH_GPIO_VALUE_PATH",
          default: "/sys/class/gpio/gpio92/value",
        },
        {
          key: "audioDevice",
          label: "Speaker",
          help: "The ALSA device to play on",
          env: "EDGE_SWITCH_AUDIO_DEVICE",
          default: "plughw:CARD=rockchipes8388,DEV=0",
        },
      ],
    },
  ],
});
