// SPDX-License-Identifier: AGPL-3.0-only
import { adminPlugin } from "./plugins/admin";
import { drivePlugin } from "./plugins/drive";
import { networkPlugin } from "./plugins/network";
import { switchPlugin } from "./plugins/switch";

export const plugins = [networkPlugin, drivePlugin, switchPlugin, adminPlugin];
