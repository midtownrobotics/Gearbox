// SPDX-License-Identifier: AGPL-3.0-only
import type { G3AuthVariables } from "@g3/auth";
import type { AgentLink } from "./lib/agent-link";

export type AppEnv = {
  Bindings: {
    EDGE_DB: D1Database;
    G3ID: Fetcher;
    /** The platform: the team's external apps, whose own services boxes run (C.8). */
    PLATFORM?: Fetcher;
    /** Network's worker: what its services on boxes send it (calls out). */
    NETWORK: Fetcher;
    /** Pit: its match log downloaders' calls out. */
    PIT: Fetcher;
    /** Holds each box's WebSocket (lib/agent-link.ts), one instance per box. */
    AGENT_LINK: DurableObjectNamespace<AgentLink>;
    /** The agent's builds and their manifest (src/lib/releases.ts). */
    RELEASES: R2Bucket;
    /** Local dev only: team addresses go through the dev gateway. */
    LOCAL_GATEWAY_URL?: string;
  };
  Variables: G3AuthVariables & {
    /** On a box's own requests (middleware/auth.ts): which box. */
    boxId: string;
  };
};
