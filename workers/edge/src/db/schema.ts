// SPDX-License-Identifier: AGPL-3.0-only
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Every table is one team's data (roadmap Phase 3, migration 0005): it has `team_id`, and every
// query on it goes through inTeam/withTeam from @g3/auth. A team pairs any number of boxes
// (migration 0006), and chooses which run each service (migration 0008).

/** The team a row belongs to ("frc<number>"). */
const teamId = () => text("team_id").notNull();

/** A team's paired box: its key's hash (lib/box-key.ts) and what it last reported. */
export const edgeBoxes = sqliteTable("edge_boxes", {
  id: text("id").primaryKey(),
  teamId: teamId(),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  /** The key's last four characters, to tell keys apart. */
  keyHint: text("key_hint").notNull(),
  pairedBy: text("paired_by").notNull(),
  pairedByName: text("paired_by_name").notNull(),
  pairedAt: integer("paired_at").notNull(),
  /** From the agent's X-G3-Agent-* headers; null until it has connected. */
  agentVersion: text("agent_version"),
  agentStartedAt: integer("agent_started_at"),
  lastSeenAt: integer("last_seen_at"),
  appliedStateVersion: integer("applied_state_version").notNull().default(0),
  /** The box's public address: where its connections come from, per Cloudflare. */
  publicIp: text("public_ip"),
  /** When publicIp last changed. */
  publicIpSince: integer("public_ip_since"),
  /** The time zone the box is set to. */
  timeZone: text("time_zone"),
  /** What it has (its agent's hardware report, JSON), and when it said (migration 0007). */
  hardware: text("hardware"),
  hardwareAt: integer("hardware_at"),
});

/** Which boxes run which service (`<app>:<name>`), with its options there (JSON). */
export const edgeServiceBoxes = sqliteTable(
  "edge_service_boxes",
  {
    teamId: teamId(),
    service: text("service").notNull(),
    boxId: text("box_id").notNull(),
    options: text("options").notNull().default("{}"),
    assignedBy: text("assigned_by").notNull(),
    assignedByName: text("assigned_by_name").notNull(),
    assignedAt: integer("assigned_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.service, t.boxId] })],
);

/** What each of a box's displays shows (migration 0012, lib/displays.ts). */
export const edgeBoxDisplays = sqliteTable(
  "edge_box_displays",
  {
    teamId: teamId(),
    boxId: text("box_id").notNull(),
    output: text("output").notNull(),
    screen: text("screen").notNull(),
    url: text("url"),
    rotation: integer("rotation").notNull().default(0),
    touchscreen: text("touchscreen"),
    /**
     * For a screen that signs in: a one-time code ID's /auth/display takes (migrations 0014, 0015;
     * lib/display-sign-in.ts), good until `signInCodeExpiresAt` and spent once `signInCodeUsedAt`.
     */
    signInToken: text("sign_in_token"),
    signInCodeExpiresAt: integer("sign_in_code_expires_at"),
    signInCodeUsedAt: integer("sign_in_code_used_at"),
    assignedBy: text("assigned_by").notNull(),
    assignedByName: text("assigned_by_name").notNull(),
    assignedAt: integer("assigned_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.boxId, t.output] })],
);

/**
 * Codes an admin makes to pair a box (or re-pair one: `boxId`); used once, within 30 minutes. Once
 * used, `boxId` is the box it paired.
 */
/**
 * A team's external app's service list, as last read from its server (migration 0011;
 * lib/external-services.ts).
 */
export const edgeExternalLists = sqliteTable(
  "edge_external_lists",
  {
    teamId: teamId(),
    slug: text("slug").notNull(),
    services: text("services").notNull().default("[]"),
    error: text("error"),
    fetchedAt: integer("fetched_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.slug] })],
);

/** The permissions an admin approved for an external app's service (migration 0011). */
export const edgeExternalApprovals = sqliteTable(
  "edge_external_approvals",
  {
    teamId: teamId(),
    service: text("service").notNull(),
    permissions: text("permissions").notNull().default("[]"),
    approvedService: text("approved_service"),
    approvedBy: text("approved_by").notNull(),
    approvedByName: text("approved_by_name").notNull(),
    approvedAt: integer("approved_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.service] })],
);

export const edgePairingCodes = sqliteTable("edge_pairing_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: teamId(),
  codeHash: text("code_hash").notNull(),
  boxId: text("box_id"),
  name: text("name").notNull(),
  createdBy: text("created_by").notNull(),
  createdByName: text("created_by_name").notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
});

export const edgeAudit = sqliteTable("edge_audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: teamId(),
  userId: text("user_id").notNull(),
  userDisplayName: text("user_display_name").notNull(),
  action: text("action").notNull(),
  detail: text("detail"),
  createdAt: integer("created_at").notNull(),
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
