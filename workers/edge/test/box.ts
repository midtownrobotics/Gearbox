// SPDX-License-Identifier: AGPL-3.0-only
import type { TestUser } from "@g3/testing/users";
import { call, jsonAs } from "@g3/testing/worker";

/** A request from a team's box: its key, on its team's address (the gateway's X-Team-Id). */
export function boxCall(teamId: string, key: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${key}`);
  headers.set("X-Team-Id", teamId);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (!headers.has("X-G3-Agent-Version")) {
    headers.set("X-G3-Agent-Version", "test");
    headers.set("X-G3-Agent-Started", "1000");
  }
  return call(path, { ...init, headers });
}

/**
 * Pairs a new box for the admin's team, as the Boxes page and `g3-edge-agent pair` do: a pairing
 * code, traded on the team's address for the box's key.
 */
export async function pairBox(admin: TestUser, name = "Edge box", services: string[] = []) {
  const { code } = await jsonAs<{ code: string }>(
    admin,
    "/boxes/pairing-codes",
    { method: "POST", body: { name } },
    201,
  );
  const box = await trade(admin.teamId, code);
  for (const service of services) await runOn(admin, service, [box.boxId]);
  return box;
}

/** Every service there is: a box like a team's one box before services. */
export const ALL_SERVICES = [
  "network:router",
  "network:drive",
  "network:door-sounds",
  "shop:print",
  "orders:lookup",
];

/** Chooses the boxes that run a service, like an app's Admin page. */
export function runOn(admin: TestUser, service: string, boxIds: string[]) {
  return jsonAs(admin, `/services/${service}`, { method: "PUT", body: { boxIds, options: {} } });
}

/** Trades a pairing code for a box's key, like `g3-edge-agent pair`. */
export async function trade(teamId: string, code: string) {
  const res = await call("/agent/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Team-Id": teamId },
    body: JSON.stringify({ code }),
  });
  if (res.status !== 201) throw new Error(`pairing failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { boxId: string; name: string; main: boolean; key: string };
}
