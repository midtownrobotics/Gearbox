// SPDX-License-Identifier: AGPL-3.0-only
export { type StorageCleanupMode, teamStorageMode } from "./storage-policy";
import { sessionIdsIn } from "@g3/site-config";
import { TEAM_HEADER } from "./g3id";

export interface SessionBindings {
  SESSIONS: KVNamespace;
}

/**
 * The session ids in a Cookie header (`sessionIdsIn` from `@g3/site-config`). `plain`: whether
 * a plain g3_session counts (local dev only).
 */
export function getSessionIds(cookieHeader: string, plain = false): string[] {
  return sessionIdsIn(cookieHeader, plain);
}

export async function resolveUserId(
  cookieHeader: string,
  env: SessionBindings,
  plain = false,
): Promise<string | null> {
  for (const id of getSessionIds(cookieHeader, plain)) {
    const userId = await env.SESSIONS.get(`session:${id}`);
    if (userId) return userId;
  }
  return null;
}

export {
  type ChatCommand,
  type ChatCommandReply,
  type ChatCommandRequest,
  CHAT_COMMANDS,
  chatCommand,
} from "./chat-commands";
export {
  type Member,
  type TeamMessageRef,
  activeMembers,
  editTeamMessage,
  postTeamMessage,
  sendMemberDM,
  sendTeamMessage,
  teamHasApp,
  teamMembers,
} from "./members";
export {
  type TeamExport,
  deleteTeamRows,
  exportTeamRows,
  inTeam,
  moveR2Prefix,
  moveTarget,
  moveTeamRows,
  movedKey,
  teamExport,
  withTeam,
} from "./scope";
export { decryptSecret, encryptSecret } from "./secret-box";
export { type StorageByTeam, type TeamStorage, storageByTeam } from "./storage";
export {
  MAX_SHOP_FILE_BYTES,
  SCOUTING_STORAGE_LIMIT,
  SHOP_STORAGE_LIMIT,
  STORAGE_CLEANUP_RATIO,
  isStorageFileExpired,
  storageCleanupTime,
  storageRetentionCutoff,
  StorageLimitError,
  type StorageEviction,
  clearTeamStorageLock,
  moveTeamStorageRows,
  storageLimitResponse,
  withStorageLimit,
  withTeamStorageLock,
} from "./storage-limit";
export { notifyStorageCleanup } from "./storage-notice";
export { type TeamChange, changedFields, logTeamChange, settingLabels } from "./audit";
export {
  type IntegrationFact,
  type IntegrationStatus,
  type SettingValue,
  type TeamSettingsState,
  type TeamSettingsStore,
  formSettings,
  parseSettingValue,
  teamSettingsRoutes,
} from "./team-settings";

/**
 * Headers for calling another app's worker as the signed-in user (a service binding skips the
 * gateway): their session cookie and the request's team, so the other app signs them in to the
 * same team.
 */
export function forwardIdentity(c: {
  req: { header(name: string): string | undefined };
}): Record<string, string> {
  const headers: Record<string, string> = { Cookie: c.req.header("Cookie") ?? "" };
  const team = c.req.header(TEAM_HEADER);
  if (team) headers[TEAM_HEADER] = team;
  return headers;
}

export {
  type G3AuthEnv,
  type G3AuthVariables,
  hasMentorAccess,
  requireAdmin,
  requireAuth,
  requireMentor,
  requireOAuthSession,
  requestTeamId,
  TEAM_HEADER,
} from "./g3id";

export { type EdgeServiceBox, type EdgeServiceInit, edgeService } from "./edge";

export {
  type AppIntegration,
  type AppManifest,
  type AppPlugin,
  type AppRole,
  type AppService,
  type AppServiceOption,
  type AppSetting,
  type ServiceNeed,
  defineManifest,
} from "./manifest";

export {
  type StorageFile,
  type StorageAllowance,
  type StorageReport,
  listStorageObjects,
  storageFile,
  storageEligibleAfter,
  bucketStorageReport,
  downloadStorageFile,
} from "./storage-report";
export { notifyStorageUsage } from "./storage-notice";

export { storageArchive } from "./storage-archive";

export {
  storageArchiveParts,
  storageArchiveSelection,
  type StorageArchivePart,
} from "./storage-parts";
