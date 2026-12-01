// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam } from "@g3/auth";
import { eq } from "drizzle-orm";
import type { EdgeDb } from "../db";
import { edgeBoxes } from "../db/schema";

// Each box has its own key, which it gets by pairing (routes/pair.ts: an admin's code, traded once
// by `g3-edge-agent pair`); only its SHA-256 is kept. The box sends it as `Authorization: Bearer
// <key>` on every request and when it opens its link, on its own team's address, so a key only
// ever opens its own box's link.

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256(value: string) {
  return toHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  );
}

export const hashKey = sha256;

/** A new box key: "edge_" and 43 random base64url characters. */
export function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `edge_${b64}`;
}

/** Letters and digits that can't be mistaken for each other (no 0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** A pairing code to type on the box: eight characters, shown as "ABCD-EFGH". */
export function newPairingCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** A code as typed: any case, with or without its dash or spaces. */
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** A box's id: 32 hex characters. */
export const newBoxId = () => toHex(crypto.getRandomValues(new Uint8Array(16)));

/** The team's box with this key, if any. */
export async function boxForKey(db: EdgeDb, teamId: string, key: string) {
  if (!key) return undefined;
  return db
    .select({ id: edgeBoxes.id, main: edgeBoxes.main })
    .from(edgeBoxes)
    .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.keyHash, await hashKey(key))))
    .get();
}

/** The team's main box (runs Edge's built-in features), if it has one. */
export function mainBox(db: EdgeDb, teamId: string) {
  return db
    .select()
    .from(edgeBoxes)
    .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.main, 1)))
    .get();
}

/** One of the team's boxes. */
export function teamBox(db: EdgeDb, teamId: string, boxId: string) {
  return db
    .select()
    .from(edgeBoxes)
    .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, boxId)))
    .get();
}

/** Every box the team has paired, oldest first. */
export function teamBoxes(db: EdgeDb, teamId: string) {
  return db.select().from(edgeBoxes).where(inTeam(edgeBoxes, teamId)).orderBy(edgeBoxes.pairedAt);
}
