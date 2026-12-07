// SPDX-License-Identifier: AGPL-3.0-only
import { adminPlugin } from "./plugins/admin";
import { authPlugin } from "./plugins/auth";
import { kioskPlugin } from "./plugins/kiosk";
import { oidcPlugin } from "./plugins/oidc";

export const plugins = [authPlugin, adminPlugin, kioskPlugin, oidcPlugin];
