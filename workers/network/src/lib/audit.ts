// SPDX-License-Identifier: AGPL-3.0-only
import { withTeam } from "@g3/auth";
import type { NetworkDb } from "../db";
import { networkAudit } from "../db/schema";

export function writeAudit(
  db: NetworkDb,
  teamId: string,
  user: { id: string; displayName: string },
  action: string,
  detail: Record<string, unknown>,
) {
  return db.insert(networkAudit).values(
    withTeam(teamId, {
      userId: user.id,
      userDisplayName: user.displayName,
      action,
      detail: JSON.stringify(detail),
      createdAt: Math.floor(Date.now() / 1000),
    }),
  );
}
