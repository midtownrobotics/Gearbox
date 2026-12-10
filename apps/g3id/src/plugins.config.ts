// SPDX-License-Identifier: AGPL-3.0-only
import { adminPlugin } from "./plugins/admin";
import { authPlugin } from "./plugins/auth";
import { externalPlugin } from "./plugins/external";
import { kioskPlugin } from "./plugins/kiosk";

export const plugins = [authPlugin, adminPlugin, kioskPlugin, externalPlugin];
