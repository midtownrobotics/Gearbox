// SPDX-License-Identifier: AGPL-3.0-only
import { edgeService, requireAuth, teamHasApp } from "@g3/auth";
import {
  CLIENT_HEADER_NAMES,
  type ClientHeaders,
  type PartLookup,
} from "@g3/worker-orders/lookup-types";
import { eq, lt } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { createOrdersDb } from "../db";
import { lookupCache } from "../db/schema";
import { lookUpAtVendor } from "../lib/vendor-lookup";
import type { AppEnv } from "../types";

/** The team has no edge box (Edge off, or never set up): a site only the box can read. */
const NO_EDGE = {
  error:
    "This site needs an edge box running part lookup. An admin sets one up on Orders' Admin page.",
  code: "no_edge",
} as const;

const CACHE_MS = 7 * 24 * 60 * 60 * 1000;
/** Query params that only track where a click came from; dropped so they don't split the cache. */
const TRACKING_PARAMS = /^(utm_\w+|ref|ref_|fbclid|gclid|mc_cid|mc_eid|_pos|_sid|_ss|_psq|_v)$/;

const urlValidator = validator("query", (value, c): { url: string } => {
  if (typeof value.url !== "string" || !value.url.trim()) {
    return c.json({ error: "Pass a product page as ?url=" }, 400) as never;
  }
  let url: URL;
  try {
    url = new URL(value.url.trim());
  } catch {
    return c.json({ error: "Not a valid URL." }, 400) as never;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return c.json({ error: "Only http(s) URLs are supported." }, 400) as never;
  }
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  return { url: url.toString() };
});

/**
 * GET /lookup?url=<product page>: part details from a vendor link. Shopify stores and REV are
 * read straight from the vendor (`lib/vendor-lookup.ts`); anything else goes to the team's edge
 * box, when it has Edge, which fetches the page from the shop's connection (vendors like Amazon
 * block cloud IPs), using the requester's own browser headers where a page needs to see a
 * browser. Results are cached for 7 days. Requires a login so this isn't an open fetch proxy.
 */
export const lookupRouter = new Hono<AppEnv>().get("/", requireAuth, urlValidator, async (c) => {
  const { url } = c.req.valid("query");
  const db = createOrdersDb(c.env.ORDERS_DB);
  const now = Date.now();

  const cached = await db.select().from(lookupCache).where(eq(lookupCache.url, url)).get();
  if (cached && now - cached.fetchedAt < CACHE_MS) {
    return c.json({ ...(JSON.parse(cached.result) as PartLookup), fetchedAt: cached.fetchedAt });
  }

  const direct = await lookUpAtVendor(new URL(url));
  if (direct) return c.json({ ...(await remember(direct)), fetchedAt: now });

  if ((await teamHasApp(c.env, c.get("teamId"), "edge")) === false) return c.json(NO_EDGE, 422);
  const client: ClientHeaders = {};
  for (const [key, header] of Object.entries(CLIENT_HEADER_NAMES)) {
    const value = c.req.header(header);
    if (value) client[key as keyof ClientHeaders] = value;
  }
  // Orders' part lookup service, on a box the team's admins chose for it (any one that's connected).
  const res = await edgeService(c.env, c.get("teamId"), "orders:lookup").fetch("/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, client }),
    // Vendor fetches time out after 10 s each on the box; a lookup can chain a few.
    timeoutMs: 30_000,
  });
  const body = (await res.json().catch(() => ({}))) as PartLookup & {
    error?: string;
    code?: string;
  };
  if (!res.ok) {
    if (body.code === "no_box") return c.json(NO_EDGE, 422);
    if (res.status === 422) {
      // The box reached out fine; the vendor's site blocked it or isn't one we can read.
      return c.json(
        {
          error: `This site isn't supported for automatic lookup (${body.error ?? "it couldn't be read"}).`,
        },
        422,
      );
    }
    // Never 401: the member is signed in here, so the app mustn't send them to sign in again.
    const status = ([400, 404, 503] as const).find((s) => s === res.status) ?? 502;
    return c.json({ error: body.error ?? `Lookup failed (HTTP ${res.status}).` }, status);
  }

  return c.json({ ...(await remember(body as PartLookup)), fetchedAt: now });

  /** Keeps a result for 7 days, clearing out old ones. */
  async function remember(result: PartLookup) {
    await db
      .insert(lookupCache)
      .values({ url, result: JSON.stringify(result), fetchedAt: now })
      .onConflictDoUpdate({
        target: lookupCache.url,
        set: { result: JSON.stringify(result), fetchedAt: now },
      });
    c.executionCtx.waitUntil(
      db
        .delete(lookupCache)
        .where(lt(lookupCache.fetchedAt, now - CACHE_MS))
        .run(),
    );
    return result;
  }
});
