// SPDX-License-Identifier: AGPL-3.0-only
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Every table is one team's data and carries the team (migration 0011): every query goes through
// inTeam/withTeam from @g3/auth (roadmap Phase 3).

/**
 * A team's Pit settings by name: eventKey, nexusEventKey, iframeUrl, matchLogsWhenFull, and the
 * battery timers' state (../battery-timers.ts).
 */
export const settings = sqliteTable(
  "settings",
  {
    teamId: text("team_id").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.key] })],
);

export const checklistLists = sqliteTable("checklist_lists", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: text("team_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  createdAt: integer("created_at").notNull(),
});

export const checklistItems = sqliteTable(
  "checklist_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id").notNull(),
    listId: integer("list_id")
      .notNull()
      .references(() => checklistLists.id),
    index: integer("index").notNull(),
    type: text("type", { enum: ["item", "topic"] })
      .notNull()
      .default("item"),
    name: text("name").notNull(),
    description: text("description"),
    checked: integer("checked", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("checklist_items_list_index_idx").on(table.listId, table.index)],
);

export const batteries = sqliteTable("batteries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  teamId: text("team_id").notNull(),
  name: text("name").notNull(),
  state: text("state", { enum: ["Charging", "In Robot", "Idle", "Broken", "Next Up"] })
    .notNull()
    .default("Idle"),
  stateSince: integer("state_since").notNull(), // milliseconds from Date.now()
  voltage: real("voltage"),
  useCount: integer("use_count").notNull().default(0), // times put in the robot
  createdAt: integer("created_at").notNull(),
  // Its timer (migration 0018, ../battery-timers.ts): ms counted in its state up to
  // `countingSince`, which is null while the team's timers are paused.
  countedMs: integer("counted_ms").notNull().default(0),
  countingSince: integer("counting_since"),
});

export const checklistIssues = sqliteTable(
  "checklist_issues",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id").notNull(),
    itemId: integer("item_id")
      .notNull()
      .references(() => checklistItems.id),
    text: text("text").notNull(),
    createdAt: integer("created_at").notNull(),
    // Seconds; null while the issue is open. A resolved issue is kept only until the next archive
    // has recorded it (migration 0012), so every read of open issues leaves these out.
    resolvedAt: integer("resolved_at"),
  },
  (table) => [index("checklist_issues_item_created_idx").on(table.itemId, table.createdAt)],
);

/**
 * The checklists as they stood one time they were archived and reset (migration 0012): what it
 * was for, who archived it and when, and a JSON snapshot of every list, item and issue
 * (ArchiveSnapshot in ../archives.ts).
 */
export const checklistArchives = sqliteTable(
  "checklist_archives",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id").notNull(),
    event: text("event").notNull().default(""),
    type: text("type", { enum: ["match", "practice", "other"] }).notNull(),
    details: text("details").notNull().default(""),
    archivedAt: integer("archived_at").notNull(), // seconds
    archivedBy: text("archived_by").notNull(), // G3ID user id
    archivedByName: text("archived_by_name").notNull(),
    snapshot: text("snapshot").notNull(),
  },
  (table) => [index("checklist_archives_team_idx").on(table.teamId, table.id)],
);

/**
 * Edge boxes running Pit's match log downloader (`pit:logs`, migration 0023, ../downloaders.ts):
 * a row per box, made the first time it calls. Times are milliseconds.
 */
export const logDownloaders = sqliteTable(
  "log_downloaders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id").notNull(),
    /** The edge box (Edge's `edge_boxes.id`). */
    boxId: text("box_id").notNull(),
    /** The box's name, as Edge last gave it. */
    name: text("name").notNull(),
    lastSeenAt: integer("last_seen_at"),
    /** JSON, what it last said it was doing (`DownloaderStatus`). */
    status: text("status"),
    statusAt: integer("status_at"),
  },
  (t) => [uniqueIndex("log_downloaders_box_idx").on(t.teamId, t.boxId)],
);

/**
 * Match logs a log downloader uploaded (migration 0014), the files in the LOGS bucket at
 * `r2Key` (../match-logs.ts). Times are milliseconds.
 */
export const matchLogs = sqliteTable(
  "match_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id").notNull(),
    /** The event as AdvantageKit names it ("archimedes"). */
    event: text("event").notNull(),
    /** "Qual-13", "Elim-2", "Prct-0". */
    name: text("name").notNull(),
    matchType: text("match_type", { enum: ["q", "e", "p"] }).notNull(),
    matchNumber: integer("match_number").notNull(),
    /** Bytes as stored: gzipped (migration 0015). */
    size: integer("size").notNull(),
    /** The .wpilog's own bytes, unzipped; null for one stored before 0015. */
    rawSize: integer("raw_size"),
    /** Cut to part of the match on the downloader. */
    trimmed: integer("trimmed", { mode: "boolean" }).notNull().default(false),
    r2Key: text("r2_key").notNull(),
    status: text("status", { enum: ["uploading", "stored"] }).notNull(),
    /** The R2 multipart upload, while `uploading`. */
    uploadId: text("upload_id"),
    downloaderId: integer("downloader_id"),
    /** Kept when the downloader is removed. */
    downloaderName: text("downloader_name").notNull(),
    createdAt: integer("created_at").notNull(),
    uploadedAt: integer("uploaded_at"),
  },
  (t) => [uniqueIndex("match_logs_name_idx").on(t.teamId, t.event, t.name)],
);

/**
 * AdvantageScope Lite's preferences and layout for the team (migration 0016,
 * ../advantagescope.ts): each value it would keep in localStorage, by its key.
 */
export const scopeSettings = sqliteTable(
  "scope_settings",
  {
    teamId: text("team_id").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.key] })],
);

/** A field, robot or joystick asset the team uploaded to AdvantageScope, its files in LOGS. */
export const scopeAssets = sqliteTable(
  "scope_assets",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    teamId: text("team_id").notNull(),
    /** The asset's folder name ("Robot_Comet"), which says its kind. */
    name: text("name").notNull(),
    /** JSON: [{ name, size }], the files under the asset's R2 prefix. */
    files: text("files").notNull(),
    /** JSON: its config.json. */
    config: text("config").notNull(),
    /** Bytes, all its files. */
    size: integer("size").notNull(),
    uploadedBy: text("uploaded_by").notNull(),
    uploadedAt: integer("uploaded_at").notNull(),
  },
  (t) => [uniqueIndex("scope_assets_name_idx").on(t.teamId, t.name)],
);
