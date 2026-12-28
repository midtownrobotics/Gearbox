// SPDX-License-Identifier: AGPL-3.0-only
import { decryptSecret, encryptSecret, inTeam, withTeam } from "@g3/auth";
import { eq, inArray } from "drizzle-orm";
import type { createShopDb } from "../db";
import { adminSettings } from "../db/schema";

// A team's settings: one row per key in admin_settings, kept to the team. Secrets (Onshape keys)
// are stored encrypted with the worker's SECRETS_KEY (encryptSecret in @g3/auth).

type ShopDb = ReturnType<typeof createShopDb>;

export const SETTING = {
  /** A Slack or Discord channel id, on whichever the team uses (the row keys are from before Discord). */
  releaseChannel: "slack_release_channel_id",
  summaryChannel: "slack_summary_channel_id",
  /** "1" when every part ends with the quality check. */
  qualityCheckRequired: "quality_check_required",
  /** The Quality Control process the required check uses. */
  qualityCheckProcess: "quality_check_process_id",
  /** "1" when Quality Control steps are finished by a quality report. */
  qualityReports: "quality_reports_enabled",
  onshapeDocument: "onshape_document_id",
  onshapeMainAssembly: "onshape_main_assembly_id",
  onshapeCompany: "onshape_company_id",
  /** Encrypted. */
  onshapeApiKey: "onshape_api_key",
  onshapeApiSecret: "onshape_api_secret",
  onshapeWebhookPrimary: "onshape_webhook_key_primary",
  onshapeWebhookSecondary: "onshape_webhook_key_secondary",
  /** Why the team's latest webhook events were dropped, as JSON (`lib/onshape-webhook-health.ts`). */
  onshapeWebhookProblem: "onshape_webhook_problem",
  /** Shop's default printer, `{ box, name }` as JSON: where its print buttons print (routes/print.ts). */
  defaultPrinter: "default_printer",
} as const;

/** A Slack channel id (C0123456789) or a Discord one (17 to 20 digits). */
export const isChannelId = (value: string) =>
  /^[CG][A-Z0-9]+$/.test(value) || /^\d{17,20}$/.test(value);

export async function getSetting(db: ShopDb, teamId: string, key: string) {
  const row = await db
    .select({ value: adminSettings.value })
    .from(adminSettings)
    .where(inTeam(adminSettings, teamId, eq(adminSettings.key, key)))
    .get();
  return row?.value || null;
}

/** Several settings at once, by key (missing ones left out). */
export async function getSettings(db: ShopDb, teamId: string, keys: string[]) {
  const rows = await db
    .select({ key: adminSettings.key, value: adminSettings.value })
    .from(adminSettings)
    .where(inTeam(adminSettings, teamId, inArray(adminSettings.key, keys)))
    .all();
  return new Map(rows.filter((r) => r.value).map((r) => [r.key, r.value]));
}

export async function setSetting(db: ShopDb, teamId: string, key: string, value: string) {
  const updatedAt = Math.floor(Date.now() / 1000);
  await db
    .insert(adminSettings)
    .values(withTeam(teamId, { key, value, updatedAt }))
    .onConflictDoUpdate({
      target: [adminSettings.teamId, adminSettings.key],
      set: { value, updatedAt },
    });
}

export async function deleteSetting(db: ShopDb, teamId: string, key: string) {
  await db.delete(adminSettings).where(inTeam(adminSettings, teamId, eq(adminSettings.key, key)));
}

export async function setSecret(
  db: ShopDb,
  teamId: string,
  key: string,
  value: string,
  secretsKey: string | undefined,
) {
  await setSetting(db, teamId, key, await encryptSecret(value, secretsKey));
}

export async function readSecret(sealed: string | undefined, secretsKey: string | undefined) {
  return sealed ? decryptSecret(sealed, secretsKey) : null;
}
