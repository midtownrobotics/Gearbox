// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam } from "@g3/auth";
import { eq, gt, isNull } from "drizzle-orm";
import type { EdgeDb } from "../db";
import { edgePairingCodes } from "../db/schema";
import { normalizeCode, sha256 } from "./box-key";

export const INVALID_CODE =
  "That pairing code isn't right, or it has expired. Make a new one under Add a box on the Boxes page.";

/**
 * The team's pairing code as typed (any case, with or without its dash), if it's still usable:
 * not used yet and not expired. Checking it uses nothing up; only pairing does (routes/pair.ts).
 */
export async function usableCode(db: EdgeDb, teamId: string, typed: unknown) {
  const code = typeof typed === "string" ? normalizeCode(typed) : "";
  if (code.length !== 8) return undefined;
  return db
    .select()
    .from(edgePairingCodes)
    .where(
      inTeam(
        edgePairingCodes,
        teamId,
        eq(edgePairingCodes.codeHash, await sha256(code)),
        isNull(edgePairingCodes.usedAt),
        gt(edgePairingCodes.expiresAt, Math.floor(Date.now() / 1000)),
      ),
    )
    .get();
}
