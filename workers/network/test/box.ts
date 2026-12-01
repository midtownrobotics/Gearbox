// SPDX-License-Identifier: AGPL-3.0-only
import { call } from "@g3/testing/worker";

/**
 * A call from the team's Network box, as Edge passes it on (its "calls out": the box's key checked,
 * then /api/internal/edge/router/* here with the team and the box's own headers).
 */
export function fromBox(teamId: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Team-Id", teamId);
  headers.set("X-Edge-Box-Id", `box-of-${teamId}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (!headers.has("X-G3-Agent-Version")) {
    headers.set("X-G3-Agent-Version", "test");
    headers.set("X-G3-Agent-Started", "1000");
  }
  return call(`/internal/edge/router${path}`, { ...init, headers });
}
