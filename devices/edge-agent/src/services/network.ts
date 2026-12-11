// SPDX-License-Identifier: AGPL-3.0-only
// The network service's bundle entry: run by the supervisor as its own process (core/service.ts).
import { runService } from "../core/service";
import { createNetworkModule } from "../modules/network";

await runService("network", createNetworkModule);
