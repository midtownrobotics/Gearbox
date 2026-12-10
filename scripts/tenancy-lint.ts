// SPDX-License-Identifier: AGPL-3.0-only
// Tenancy lint (roadmap Phase 3): in every app that serves many teams, a query on a team's table
// must go through the team-scoped helpers in @g3/auth (`inTeam`, `withTeam`),
// so a forgotten team filter fails CI instead of showing one team another team's rows.
//
//   pnpm lint:tenancy
//
// For each app below it reports:
//   - a raw D1 `.prepare(` call (queries go through Drizzle and the helpers);
//   - a Drizzle `from`/`update`/`delete`/join on a team table whose statement has no `inTeam(`,
//     or an `insert` into one with no `withTeam(` (or, for INSERT … SELECT, no `inTeam(` select);
//   - a `sql` template that names a team table.
// A query that must read every team's rows (a cron job finding which teams to work on) goes on the
// line after a `// tenancy: all teams (<why>)` comment, which a reviewer can see and question.
// An app joins this list when its Phase 3 pull request makes it team-scoped.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

type App = {
  dir: string;
  /** The Drizzle table variables that hold a team's rows, and their SQL names. */
  teamTables: Record<string, string>;
};

const APPS: App[] = [
  {
    dir: "workers/scouting",
    teamTables: {
      autoRoutines: "auto_routines",
      boylebucksAccounts: "boylebucks_accounts",
      boylebucksLedger: "boylebucks_ledger",
      fieldMapPublishers: "field_map_publishers",
      fieldMaps: "field_maps",
      gameBets: "game_bets",
      gameParlayLegs: "game_parlay_legs",
      gameParlays: "game_parlays",
      manualEvents: "manual_events",
      manualMatches: "manual_matches",
      manualScanCache: "manual_scan_cache",
      manualScanUsage: "manual_scan_usage",
      manualTeams: "manual_teams",
      robotImages: "robot_images",
      robotTeams: "robot_teams",
      scoutingEngagementSettings: "scouting_engagement_settings",
      scoutingFormSubmissions: "scouting_form_submissions",
      scoutingForms: "scouting_forms",
      scoutingMatchAssignments: "scouting_match_assignments",
      seasonExports: "season_exports",
      seasonExportParts: "season_export_parts",
      serviceHelpers: "service_helpers",
      serviceTickets: "service_tickets",
      strategyAdmins: "strategy_admins",
      strategyAnnouncements: "strategy_announcements",
      strategyEventConfig: "strategy_event_config",
      strategyPresence: "strategy_presence",
      teamCommentsTable: "team_comments",
      tierLists: "tier_lists",
    },
  },
  // Every other table hangs off the team's tree set and is reached by the set's id.
  { dir: "workers/skill-tree", teamTables: { treeSets: "tree_sets" } },
  {
    dir: "workers/attendance",
    teamTables: {
      attendanceMembers: "attendance_members",
      attendanceSessions: "attendance_sessions",
      attendanceTotals: "attendance_totals",
      attendanceSettings: "attendance_settings",
    },
  },
  {
    dir: "workers/pit",
    teamTables: {
      settings: "settings",
      checklistLists: "checklist_lists",
      checklistItems: "checklist_items",
      checklistIssues: "checklist_issues",
      checklistArchives: "checklist_archives",
      batteries: "batteries",
      logDownloaders: "log_downloaders",
      logDownloaderCodes: "log_downloader_codes",
      matchLogs: "match_logs",
      scopeSettings: "scope_settings",
      scopeAssets: "scope_assets",
    },
  },
  {
    dir: "workers/orders",
    // lookup_cache is shared: vendors' public product pages, by link.
    teamTables: {
      budgetCategories: "budget_categories",
      vendorOrders: "vendor_orders",
      orderCharges: "order_charges",
      categoryBudgets: "category_budgets",
      vendors: "vendors",
      vendorCredits: "vendor_credits",
      orderRequests: "order_requests",
      requestEvents: "request_events",
      appSettings: "app_settings",
      categoryRules: "category_rules",
      catalogFamilies: "catalog_families",
      catalogItems: "catalog_items",
      catalogCategories: "catalog_categories",
      appUsers: "app_users",
      partLists: "part_lists",
      partListItems: "part_list_items",
    },
  },
  {
    dir: "workers/shop",
    teamTables: {
      subsystems: "subsystems",
      partDefinitions: "part_definitions",
      partInstances: "part_instances",
      processes: "processes",
      partDefinitionProcessBlueprints: "part_definition_process_blueprints",
      partInstanceProcesses: "part_instance_processes",
      actions: "actions",
      kioskPresence: "kiosk_presence",
      onshapeReleases: "onshape_releases",
      onshapeParts: "onshape_parts",
      drawings: "drawings",
      files: "files",
      stagingBatches: "staging_batches",
      stagingBatchRemovals: "staging_batch_removals",
      adminSettings: "admin_settings",
      shopManagers: "shop_managers",
      qualityReports: "quality_reports",
      qualityCheckItems: "quality_check_items",
      onshapeApiUsage: "onshape_api_usage",
      onshapeApiErrors: "onshape_api_errors",
      releaseTrackers: "release_trackers",
      releaseTrackerStudios: "release_tracker_studios",
      releaseTrackerParts: "release_tracker_parts",
      releaseTrackerFeatures: "release_tracker_features",
      releaseTrackerVersions: "release_tracker_versions",
    },
  },
  {
    dir: "workers/edge",
    teamTables: {
      edgeBoxes: "edge_boxes",
      edgePairingCodes: "edge_pairing_codes",
      edgeServiceBoxes: "edge_service_boxes",
      edgeExternalLists: "edge_external_lists",
      edgeExternalApprovals: "edge_external_approvals",
      edgeAudit: "edge_audit",
      netClients: "net_clients",
      netUsage: "net_usage",
      netUsageHourly: "net_usage_hourly",
      netSettings: "net_settings",
      netBlocklists: "net_blocklists",
      netBlocklistDomains: "net_blocklist_domains",
      netGrants: "net_grants",
      netSiteUsage: "net_site_usage",
      netSiteUsageDaily: "net_site_usage_daily",
    },
  },
  {
    dir: "workers/network",
    teamTables: {
      networkAudit: "network_audit",
      networkImports: "network_imports",
      netClients: "net_clients",
      netUsage: "net_usage",
      netUsageHourly: "net_usage_hourly",
      netSettings: "net_settings",
      netBlocklists: "net_blocklists",
      netBlocklistDomains: "net_blocklist_domains",
      netGrants: "net_grants",
      netSiteUsage: "net_site_usage",
      netSiteUsageDaily: "net_site_usage_daily",
    },
  },
  {
    dir: "workers/inventory",
    teamTables: {
      fields: "fields",
      locations: "locations",
      robots: "robots",
      subsystems: "subsystems",
      units: "units",
      items: "items",
      itemListings: "item_listings",
      stock: "stock",
      itemEvents: "item_events",
      intakeReceipts: "intake_receipts",
    },
  },
  {
    dir: "workers/schedule",
    teamTables: {
      schedules: "schedules",
      scheduleDays: "schedule_days",
      schedulePeriods: "schedule_periods",
      roles: "roles",
      scheduleAttendees: "schedule_attendees",
      assignments: "assignments",
      notificationsSent: "notifications_sent",
      scheduleEditors: "schedule_editors",
      friends: "friends",
    },
  },
  {
    dir: "workers/planner",
    teamTables: {
      cards: "cards",
      boardColumns: "board_columns",
      cardMembers: "card_members",
      plannerSettings: "planner_settings",
      overviews: "overviews",
      overviewCards: "overview_cards",
      trustedStudents: "trusted_students",
    },
  },
];

/** The literal SQL a `sql` template writes: its text, not the `${…}` values put in. */
function templateText(template: ts.TemplateLiteral) {
  if (ts.isNoSubstitutionTemplateLiteral(template)) return template.text;
  return [template.head.text, ...template.templateSpans.map((span) => span.literal.text)].join(" ");
}

/** A `// tenancy: all teams (…)` comment on one of the few lines above the node's statement. */
function allTeamsAllowed(text: string, line: number) {
  const lines = text.split("\n");
  return lines
    .slice(Math.max(0, line - 3), line)
    .some((l) => /\/\/\s*tenancy: all teams \(.+\)/.test(l));
}

const SCOPED = new Set(["from", "update", "delete", "innerJoin", "leftJoin", "rightJoin"]);
// A URL's own path is "/C:/…" on Windows, which isn't a folder there.
const root = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

/** The whole statement a call is part of: up through the chain it's in. */
function chainOf(node: ts.Node): ts.Node {
  let current = node;
  while (
    current.parent &&
    (ts.isPropertyAccessExpression(current.parent) ||
      (ts.isCallExpression(current.parent) && current.parent.expression === current) ||
      ts.isAwaitExpression(current.parent))
  ) {
    current = current.parent;
  }
  return current;
}

const problems: string[] = [];

for (const app of APPS) {
  const sqlNames = Object.values(app.teamTables);
  for (const file of sourceFiles(join(root, app.dir, "src"))) {
    const text = readFileSync(file, "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    // A table's alias (`const s = alias(stock, "s")`) is the team table under another name.
    const tables: Record<string, string> = { ...app.teamTables };
    const findAliases = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === "alias"
      ) {
        const [of] = node.initializer.arguments;
        if (of && ts.isIdentifier(of) && of.text in app.teamTables) {
          tables[node.name.text] = app.teamTables[of.text];
        }
      }
      ts.forEachChild(node, findAliases);
    };
    findAliases(source);
    const at = (node: ts.Node) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      return `${relative(root, file)}:${line + 1}`;
    };

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const [first] = node.arguments;
        if (method === "prepare") {
          problems.push(`${at(node)}: raw D1 query; use Drizzle with inTeam/withTeam`);
        } else if (first && ts.isIdentifier(first) && first.text in tables) {
          const chain = chainOf(node);
          const statement = chain.getText(source);
          const { line } = source.getLineAndCharacterOfPosition(chain.getStart());
          if (allTeamsAllowed(text, line)) return ts.forEachChild(node, visit);
          // An INSERT … SELECT from the team's own rows (inTeam) keeps their team.
          const copiesTeamRows = statement.includes(".select(") && statement.includes("inTeam(");
          if (method === "insert" && !statement.includes("withTeam(") && !copiesTeamRows) {
            problems.push(`${at(node)}: insert into ${first.text} without withTeam()`);
          } else if (SCOPED.has(method) && !statement.includes("inTeam(")) {
            problems.push(`${at(node)}: ${method}(${first.text}) without inTeam()`);
          }
        }
      }
      if (
        ts.isTaggedTemplateExpression(node) &&
        ts.isIdentifier(node.tag) &&
        node.tag.text === "sql"
      ) {
        const template = templateText(node.template);
        for (const name of sqlNames) {
          if (new RegExp(`\\b${name}\\b`).test(template)) {
            problems.push(`${at(node)}: raw SQL on team table ${name}; use Drizzle with inTeam`);
          }
        }
        // Complex scoped projections may interpolate a Drizzle table rather than spell its SQL
        // name. Those sources still need their own team filter, including inside subqueries.
        if (ts.isTemplateExpression(node.template)) {
          let statement: ts.Node = node;
          while (statement.parent && !ts.isStatement(statement)) statement = statement.parent;
          const code = statement.getText(source);
          for (const span of node.template.templateSpans) {
            const value = span.expression;
            if (
              ts.isIdentifier(value) &&
              value.text in tables &&
              !new RegExp(`inTeam\\(\\s*${value.text}\\s*,`).test(code)
            ) {
              problems.push(`${at(node)}: SQL source ${value.text} without inTeam()`);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
}

if (problems.length > 0) {
  console.error(`Tenancy lint: ${problems.length} problem(s)\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`Tenancy lint: ${APPS.map((a) => a.dir).join(", ")} keep every team table scoped.`);
