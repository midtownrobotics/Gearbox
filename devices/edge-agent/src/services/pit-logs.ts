// SPDX-License-Identifier: AGPL-3.0-only
// Pit's match log downloader's bundle entry: run by the supervisor as its own process
// (core/service.ts).
import { runService } from "../core/service";
import { createPitLogsModule } from "../modules/pit-logs";

await runService("pit-logs", (ctx) => createPitLogsModule(ctx));
