// SPDX-License-Identifier: AGPL-3.0-only
// The switch service's bundle entry: run by the supervisor as its own process (core/service.ts).
import { runService } from "../core/service";
import { createSwitchModule } from "../modules/switch";

await runService("switch", createSwitchModule);
