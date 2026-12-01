// SPDX-License-Identifier: AGPL-3.0-only
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Network's data (docs/roadmap/edge.md, E.7): the team's network, as its edge box running Network
// reports it, and the team's blocking. Every table is one team's data: it has `team_id`, and every
// query on it goes through inTeam/withTeam from @g3/auth. The tables came from Edge's database
// (copied once per team, lib/import.ts), with the same names and columns.

/** The team a row belongs to ("frc<number>"). */
const teamId = () => text("team_id").notNull();

export const networkAudit = sqliteTable("network_audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: teamId(),
  userId: text("user_id").notNull(),
  userDisplayName: text("user_display_name").notNull(),
  action: text("action").notNull(),
  detail: text("detail"),
  createdAt: integer("created_at").notNull(),
});

/** How far each team's one-time copy from Edge's database has got (lib/import.ts). */
export const networkImports = sqliteTable("network_imports", {
  teamId: text("team_id").primaryKey(),
  /** The table being copied (its place in the list), and the last row copied from it. */
  tableIndex: integer("table_index").notNull().default(0),
  afterRow: integer("after_row").notNull().default(0),
  startedAt: integer("started_at").notNull(),
  doneAt: integer("done_at"),
});

export const netClients = sqliteTable(
  "net_clients",
  {
    teamId: teamId(),
    mac: text("mac").notNull(),
    hostname: text("hostname"),
    displayName: text("display_name"),
    lastIp: text("last_ip"),
    isInfrastructure: integer("is_infrastructure").notNull().default(0),
    firstSeenAt: integer("first_seen_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.mac] })],
);

const usageColumns = () => ({
  teamId: teamId(),
  mac: text("mac").notNull(),
  ts: integer("ts").notNull(),
  dlBytes: integer("dl_bytes").notNull(),
  ulBytes: integer("ul_bytes").notNull(),
});

export const netUsage = sqliteTable("net_usage", usageColumns(), (t) => [
  primaryKey({ columns: [t.teamId, t.ts, t.mac] }),
]);

export const netUsageHourly = sqliteTable("net_usage_hourly", usageColumns(), (t) => [
  primaryKey({ columns: [t.teamId, t.ts, t.mac] }),
]);

/** A team's network settings (one row per team; lib's getSettings makes it). */
export const netSettings = sqliteTable("net_settings", {
  teamId: text("team_id").primaryKey(),
  /** 0: no cap set. */
  capBytes: integer("cap_bytes").notNull(),
  cycleStartDay: integer("cycle_start_day").notNull(),
  updatedAt: integer("updated_at").notNull(),
  enforce: integer("enforce").notNull().default(0),
  dnsHardening: integer("dns_hardening").notNull().default(0),
  stateVersion: integer("state_version").notNull().default(1),
  /** The Network box's time zone: the team's days and cycles are counted in it (UTC until known). */
  timeZone: text("time_zone"),
  /** The state version the Network box last applied (blocking "pending" until it matches). */
  appliedStateVersion: integer("applied_state_version").notNull().default(0),
  /** 1: the sites each device uses are recorded (off by default, migration 0002). */
  recordSites: integer("record_sites").notNull().default(0),
});

export const netBlocklists = sqliteTable("net_blocklists", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: teamId(),
  name: text("name").notNull(),
  action: text("action", { enum: ["block", "throttle"] }).notNull(),
  rateKbps: integer("rate_kbps"),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const netBlocklistDomains = sqliteTable(
  "net_blocklist_domains",
  {
    teamId: teamId(),
    blocklistId: integer("blocklist_id")
      .notNull()
      .references(() => netBlocklists.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
  },
  (t) => [primaryKey({ columns: [t.blocklistId, t.domain] })],
);

export const netGrants = sqliteTable("net_grants", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: teamId(),
  mac: text("mac").notNull(),
  blocklistId: integer("blocklist_id").references(() => netBlocklists.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  reason: text("reason"),
  createdBy: text("created_by").notNull(),
  createdByName: text("created_by_name").notNull(),
  createdAt: integer("created_at").notNull(),
  revokedAt: integer("revoked_at"),
});

const siteUsageColumns = () => ({
  teamId: teamId(),
  mac: text("mac").notNull(),
  ts: integer("ts").notNull(),
  site: text("site").notNull(),
  dlBytes: integer("dl_bytes").notNull(),
  ulBytes: integer("ul_bytes").notNull(),
});

export const netSiteUsage = sqliteTable("net_site_usage", siteUsageColumns(), (t) => [
  primaryKey({ columns: [t.teamId, t.ts, t.mac, t.site] }),
]);

export const netSiteUsageDaily = sqliteTable("net_site_usage_daily", siteUsageColumns(), (t) => [
  primaryKey({ columns: [t.teamId, t.ts, t.mac, t.site] }),
]);
