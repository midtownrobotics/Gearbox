// SPDX-License-Identifier: AGPL-3.0-only
import { desc, gte, sql } from "drizzle-orm";
import { landingVisits } from "./db/schema";
import { db } from "./lib";
import type { AppEnv } from "./types";

// Visits to the public landing page, per day: the page sends one when it opens (once per browser
// tab session), and this counts it. Nothing about the visitor is stored. Operators see the counts
// in the console. (Whether the visitor was signed in was counted until sessions became host-only
// on each team's address, docs/roadmap/connections.md C.1b: the landing page never gets one, so
// `signed_in` stays as it was for days before that.)

export async function countVisit(env: AppEnv["Bindings"]) {
  const day = new Date().toISOString().slice(0, 10);
  await db(env)
    .insert(landingVisits)
    .values({ day, visits: 1, signedIn: 0 })
    .onConflictDoUpdate({
      target: landingVisits.day,
      set: { visits: sql`${landingVisits.visits} + 1` },
    });
}

/** The last `days` days with visits, newest first. */
export function recentVisits(env: AppEnv["Bindings"], days: number) {
  const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return db(env)
    .select()
    .from(landingVisits)
    .where(gte(landingVisits.day, since))
    .orderBy(desc(landingVisits.day));
}
