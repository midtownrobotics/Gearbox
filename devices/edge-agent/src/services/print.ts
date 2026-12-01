// SPDX-License-Identifier: AGPL-3.0-only
// The print service's bundle entry: run by the supervisor as its own process (core/service.ts).
import { runService } from "../core/service";
import { createPrintModule } from "../modules/print";

await runService("print", createPrintModule);
