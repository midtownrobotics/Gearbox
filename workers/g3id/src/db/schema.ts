// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

// Teams (migration 0013). Every account belongs to exactly one team; there is no memberships
// table, and roles stay on the user (isAdmin, isMentor, status).
export const teams = sqliteTable(
  "teams",
  {
    /** The team's key, its program and number: "frc1648", "ftc12345" (migration 0025). */
    id: text("id").primaryKey(),
    program: text("program", { enum: ["frc", "ftc"] })
      .notNull()
      .default("frc"),
    teamNumber: integer("team_number").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [unique().on(t.program, t.teamNumber)],
);

/** Team-wide file cleanup choice; an absent row keeps the existing automatic-cleanup default. */
export const teamStoragePolicy = sqliteTable("team_storage_policy", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => teams.id, { onDelete: "cascade" }),
  automaticDeletion: integer("automatic_deletion", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at").notNull(),
});

/** One presentation record per team; the current deployment reads only its configured team key. */
export const teamUiSettings = sqliteTable("team_ui_settings", {
  teamId: text("team_id").primaryKey(),
  settingsJson: text("settings_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").references(() => coreUsers.id, { onDelete: "set null" }),
});

/**
 * The sign-in methods a team allows (migration 0016); no row: all of them. The team's chat (Slack
 * or Discord) is always on.
 */
export const teamSignInMethods = sqliteTable("team_sign_in_methods", {
  teamId: text("team_id").primaryKey(),
  google: integer("google").notNull().default(1),
  github: integer("github").notNull().default(1),
  steam: integer("steam").notNull().default(1),
  kioskPin: integer("kiosk_pin").notNull().default(1),
  /** People can sign up with Google or GitHub, not only the team's chat (migration 0023). */
  openSignup: integer("open_signup").notNull().default(0),
  /** Email and password sign-in, off by default (migration 0026, lib/email-sign-in.ts). */
  emailPassword: integer("email_password").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").references((): AnySQLiteColumn => coreUsers.id, {
    onDelete: "set null",
  }),
});

export const coreUsers = sqliteTable(
  "core_users",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references((): AnySQLiteColumn => teams.id),
    email: text("email").notNull().unique(),
    /** Their full name: entered when they sign up, changed by an admin (migration 0020). */
    displayName: text("display_name").notNull(),
    /**
     * The name on the chat account they signed up with (Slack or Discord), never edited. For
     * accounts from before 0020, the name they had then.
     */
    username: text("username"),
    /** 1 until someone new enters their name; their team's admins hear of them after that. */
    needsName: integer("needs_name").notNull().default(0),
    status: text("status").notNull(),
    isAdmin: integer("is_admin").notNull().default(0),
    isMentor: integer("is_mentor").notNull().default(0),
    mergedIntoUserId: text("merged_into_user_id").references((): AnySQLiteColumn => coreUsers.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastLoginAt: integer("last_login_at"),
    /** When they last used any app (/auth/me), at most a minute out (migration 0022). */
    lastSeenAt: integer("last_seen_at"),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    check(
      "core_users_status_check",
      sql`${table.status} IN ('pending', 'active', 'rejected', 'merged')`,
    ),
    index("core_users_team_id_idx").on(table.teamId),
  ],
);

export const coreUserIdentities = sqliteTable(
  "core_user_identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => coreUsers.id),
    provider: text("provider").notNull(),
    providerId: text("provider_id"),
    providerEmail: text("provider_email"), // email or username from provider
    passwordHash: text("password_hash"), // Argon2 hash — implementation pending
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    tokenExpiresAt: integer("token_expires_at"),
    tokenScopes: text("token_scopes"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check(
      "core_user_identities_provider_check",
      sql`${table.provider} IN ('local', 'google', 'slack', 'discord', 'github', 'steam')`,
    ),
    unique("core_user_identities_provider_provider_id_uniq").on(table.provider, table.providerId),
    index("core_user_identities_user_id_idx").on(table.userId),
  ],
);

/** A box's display's sessions (migration 0031, lib/display-sessions.ts). */
export const displaySessions = sqliteTable(
  "display_sessions",
  {
    sessionId: text("session_id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    boxId: text("box_id").notNull(),
    output: text("output").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("display_sessions_display").on(t.teamId, t.boxId, t.output, t.createdAt)],
);

export const coreSessions = sqliteTable("core_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => coreUsers.id),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const coreSlackLinkCodes = sqliteTable(
  "core_slack_link_codes",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    userId: text("user_id").references(() => coreUsers.id), // null for signin codes
    /** 4 digits, unique within the team (migration 0015); expired codes are deleted after a day. */
    code: text("code").notNull(),
    type: text("type").notNull(),
    pollingToken: text("polling_token"),
    redirectUrl: text("redirect_url"), // where to redirect after successful auth
    expiresAt: integer("expires_at").notNull(),
    used: integer("used").notNull().default(0),
    status: text("status").notNull().default("pending"), // pending, success, failed, linked, signup_pending
    statusMessage: text("status_message"), // error message if status is 'failed'
    sessionId: text("session_id"), // session ID if status is 'success'
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(table.teamId, table.code),
    check("core_slack_link_codes_type_check", sql`${table.type} IN ('signin', 'link')`),
    check(
      "core_slack_link_codes_status_check",
      sql`${table.status} IN ('pending', 'success', 'failed', 'linked', 'signup_pending')`,
    ),
  ],
);

/** Kiosk PINs, unique within a team. */
export const coreUserPins = sqliteTable(
  "core_user_pins",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    userId: text("user_id")
      .notNull()
      .unique()
      .references(() => coreUsers.id),
    pin: text("pin").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [unique().on(table.teamId, table.pin)],
);

export const kioskDevices = sqliteTable("kiosk_devices", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  name: text("name").notNull(),
  token: text("token").notNull().unique(),
  createdBy: text("created_by")
    .notNull()
    .references(() => coreUsers.id),
  createdAt: integer("created_at").notNull(),
  lastUsedAt: integer("last_used_at"),
  revokedAt: integer("revoked_at"),
});

export const kioskActivationCodes = sqliteTable("kiosk_activation_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  code: text("code").notNull().unique(),
  createdBy: text("created_by")
    .notNull()
    .references(() => coreUsers.id),
  deviceName: text("device_name").notNull(),
  expiresAt: integer("expires_at").notNull(),
  used: integer("used").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

/** Each team's Slack workspace (migration 0014). */
export const slackInstallations = sqliteTable("slack_installations", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => teams.id),
  /** The workspace's ID (T...), which slash commands and events arrive with. */
  slackTeamId: text("slack_team_id").notNull().unique(),
  slackTeamName: text("slack_team_name"),
  botUserId: text("bot_user_id"),
  /** Encrypted with SECRETS_KEY (`encryptSecret` in @g3/auth). */
  botTokenEncrypted: text("bot_token_encrypted").notNull(),
  installedBy: text("installed_by").references(() => coreUsers.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Each team's Discord server (migration 0019). One Discord app and bot token serve every team, so
 * this holds no secret. A team has this or a Slack installation, not both.
 */
export const discordInstallations = sqliteTable("discord_installations", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => teams.id),
  guildId: text("guild_id").notNull().unique(),
  guildName: text("guild_name"),
  installedBy: text("installed_by").references(() => coreUsers.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Codes emailed to check an address (migration 0026, lib/email-sign-in.ts): only their hash, and
 * the new password's hash until the code is used. Deleted a day after they're made.
 */
export const emailCodes = sqliteTable(
  "email_codes",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    purpose: text("purpose", { enum: ["add-password", "signup", "reset"] }).notNull(),
    email: text("email").notNull(),
    userId: text("user_id").references(() => coreUsers.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    passwordHash: text("password_hash"),
    attempts: integer("attempts").notNull().default(0),
    usedAt: integer("used_at"),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("email_codes_address").on(t.teamId, t.email, t.createdAt),
    index("email_codes_created").on(t.createdAt),
  ],
);

/** Emails sent, by UTC day (YYYY-MM-DD), team and kind; never the address (lib/email.ts). */
export const emailSends = sqliteTable(
  "email_sends",
  {
    day: text("day").notNull(),
    teamId: text("team_id").notNull(),
    kind: text("kind").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.teamId, t.kind] })],
);

/**
 * A team's external app (docs/roadmap/connections.md; migration 0030): made by the platform when
 * the team registers it. Its secret is for the app's own token (client credentials).
 */
export const appClients = sqliteTable(
  "app_clients",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    openTo: text("open_to", { enum: ["everyone", "mentors", "admins"] }).notNull(),
    /** JSON: the Gearbox scopes the team's admin chose. */
    scopes: text("scopes").notNull().default("[]"),
    /** The channel its `chat:post` posts in. */
    chatChannel: text("chat_channel"),
    secretHash: text("secret_hash").notNull(),
    /** Switched off by a Gearbox operator (C.9): signs nobody in. */
    switchedOffAt: integer("switched_off_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [unique().on(t.teamId, t.slug)],
);

/** What a member agreed an external app may have: its Gearbox scopes, space-separated. */
export const appGrants = sqliteTable(
  "app_grants",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => appClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => coreUsers.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    grantedAt: integer("granted_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.clientId, t.userId] }), index("app_grants_user").on(t.userId)],
);

/** The code back to the app's address after the member agrees, by its SHA-256: one use, a minute. */
export const appSignInCodes = sqliteTable(
  "app_sign_in_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => appClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => coreUsers.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("app_sign_in_codes_expires").on(t.expiresAt)],
);

/** A member's session on one external app's address (the gateway's cookie), by its SHA-256. */
export const appSessions = sqliteTable(
  "app_sessions",
  {
    sessionHash: text("session_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => appClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => coreUsers.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    index("app_sessions_expires").on(t.expiresAt),
    index("app_sessions_user").on(t.userId),
    index("app_sessions_client").on(t.clientId),
  ],
);

/**
 * Platform API tokens, by their SHA-256: a member's (the gateway hands one to the app with each
 * request) or, with no `userId`, the app's own (client credentials).
 */
export const appTokens = sqliteTable(
  "app_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => appClients.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => coreUsers.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    scope: text("scope").notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("app_tokens_expires").on(t.expiresAt),
    index("app_tokens_user").on(t.userId),
    index("app_tokens_client").on(t.clientId),
  ],
);
