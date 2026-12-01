// SPDX-License-Identifier: AGPL-3.0-only
import { edgeService } from "@g3/auth";
import type { AppEnv } from "../types";

// Network's services on the team's edge boxes (docs/roadmap/edge.md, E.7): `network:router` (usage,
// sites, who's online, blocking) and `network:door-sounds`, reached through Edge (`edgeService` in
// @g3/auth) on the boxes the team's admins chose on Network's Admin page. Paths are the service's
// own: Edge adds its bundle's name.

/** The box couldn't be used: no box runs the service (503), it's offline or too slow (503). */
export class BoxError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503,
    /** "no_box" when no box runs the service. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** For a 404 from a route the agent has had since this version. */
export const AGENT_TOO_OLD =
  "The edge box's agent is too old for this. Update it on Edge's Boxes page.";

/**
 * Calls one of Network's services on its box. Throws BoxError when Edge couldn't reach a box that
 * runs it; otherwise returns the service's answer as-is.
 */
export async function boxFetch(
  env: AppEnv["Bindings"],
  teamId: string,
  service: "network:router" | "network:door-sounds",
  path: string,
  init: Parameters<ReturnType<typeof edgeService>["fetch"]>[1] = {},
) {
  const res = await edgeService(env, teamId, service).fetch(path, init);
  if (res.status !== 503) return res;
  const body = (await res
    .clone()
    .json()
    .catch(() => ({}))) as { error?: string; code?: string };
  throw new BoxError(body.error ?? "The edge box isn't connected right now.", 503, body.code);
}

/**
 * Tells the box running Network to fetch and apply the desired state now. Best-effort: if the box
 * isn't connected, it catches up on its next upload (within 5 minutes of reconnecting), since every
 * answer to it carries the version.
 */
export async function pokeRouter(env: AppEnv["Bindings"], teamId: string) {
  await edgeService(env, teamId, "network:router")
    .poke()
    .catch((err) =>
      console.warn("[Box] sync poke failed", err instanceof Error ? err.message : err),
    );
}
