// SPDX-License-Identifier: AGPL-3.0-only
// The drive service's bundle entry: run by the supervisor as its own process (core/service.ts).
import { runService } from "../core/service";
import { createDriveModule } from "../modules/drive";

await runService("drive", createDriveModule);
