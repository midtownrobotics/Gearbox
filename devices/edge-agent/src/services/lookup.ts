// SPDX-License-Identifier: AGPL-3.0-only
// The lookup service's bundle entry: run by the supervisor as its own process (core/service.ts).
import { runService } from "../core/service";
import { createLookupModule } from "../modules/lookup";

await runService("lookup", createLookupModule);
