// SPDX-License-Identifier: AGPL-3.0-only
import type { G3AuthVariables } from "@g3/auth";

export type AppEnv = {
  Bindings: {
    NETWORK_DB: D1Database;
    G3ID: Fetcher;
    /** Edge: calls to the team's boxes (edgeService in @g3/auth), and the history copied once. */
    EDGE: Fetcher;
    /** Local dev only: team addresses go through the dev gateway. */
    LOCAL_GATEWAY_URL?: string;
  };
  Variables: G3AuthVariables;
};

/** Pseudo-client key for total WAN bytes (what the carrier bills). */
export const WAN_KEY = "_wan";
