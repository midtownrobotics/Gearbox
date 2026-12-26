// SPDX-License-Identifier: AGPL-3.0-only
import { adminPlugin } from "./plugins/admin";
import { drivePlugin } from "./plugins/drive";
import { networkPlugin } from "./plugins/network";

export const plugins = [networkPlugin, drivePlugin, adminPlugin];
