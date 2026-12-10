// SPDX-License-Identifier: AGPL-3.0-only
import type { G3AuthVariables } from "@g3/auth";

export type AppEnv = {
  Bindings: {
    PLATFORM_DB: D1Database;
    G3ID: Fetcher;
    /**
     * The team-scoped apps. Deleting a team deletes its data in each (their
     * /api/internal/teams/:id; the gateway never answers /api/internal).
     */
    ATTENDANCE: Fetcher;
    EDGE: Fetcher;
    INVENTORY: Fetcher;
    ORDERS: Fetcher;
    PIT: Fetcher;
    SHOP: Fetcher;
    SCHEDULE: Fetcher;
    NETWORK: Fetcher;
    PLANNER: Fetcher;
    SCOUTING: Fetcher;
    SKILL_TREE: Fetcher;
    /** The Slack app (G3ID's): installed into a team's workspace during sign-up. */
    SLACK_CLIENT_ID: string;
    SLACK_CLIENT_SECRET?: string;
    /** The Discord app (G3ID's): added to a team's server during sign-up. Always set. */
    DISCORD_CLIENT_ID: string;
    DISCORD_CLIENT_SECRET: string;
    /**
     * Gearbox's GitHub repository ("owner/name"), where members' reports become issues
     * (src/reports.ts), with a token that may make and read its issues. Without the token, reports
     * are kept and wait for it.
     */
    GITHUB_REPO?: string;
    GITHUB_TOKEN?: string;
    /**
     * The operators' Cloudflare page (src/cloudflare.ts): a read-only API token for the account and
     * the account's id. Without them, the page says how to add them.
     */
    CLOUDFLARE_API_TOKEN?: string;
    CLOUDFLARE_ACCOUNT_ID?: string;
    /**
     * Encrypts each external app's gateway secret in D1 (src/external-apps.ts): 32 random bytes,
     * base64 (`openssl rand -base64 32`).
     */
    SECRETS_KEY?: string;
    /** Local dev only: the dev gateway (http://localhost:8796), for the platform's and teams' addresses. */
    LOCAL_GATEWAY_URL?: string;
  };
  /** The signed-in user, on the operators' console (`requireAuth` from @g3/auth). */
  Variables: G3AuthVariables;
};
