// SPDX-License-Identifier: AGPL-3.0-only
import { createEdgeDb } from "../db";
import type { AppEnv } from "../types";
import {
  DISCONNECT_PATH,
  LINK_ERROR_HEADER,
  LINK_TIMEOUT_HEADER,
  STATUS_PATH,
  agentLink,
} from "./agent-link";
import type { LinkStatus } from "./agent-link";
import { mainBox } from "./box-key";

/** The agent couldn't be used: 503 when the box isn't connected or didn't answer in time. */
export class AgentError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503,
  ) {
    super(message);
  }
}

const OFFLINE = "The edge box isn't connected right now. Try again once it's back online.";
export const NO_MAIN_BOX =
  "Your team has no main edge box. An admin chooses one on the Boxes page.";

type AgentInit = RequestInit & { timeoutMs?: number };

/**
 * Calls one box's agent API over its link (its WebSocket to the box's AgentLink Durable Object).
 * The agent adds its own key, so the request runs exactly as if it had been made on the box.
 * Throws AgentError when the box can't be used; otherwise returns the agent's response as-is.
 */
export async function boxFetch(
  env: AppEnv["Bindings"],
  boxId: string,
  path: string,
  init: AgentInit = {},
) {
  const { timeoutMs = 15_000, ...rest } = init;
  // Through Request, so FormData and other bodies get their Content-Type.
  const request = new Request(`http://agent${path}`, rest);
  request.headers.set(LINK_TIMEOUT_HEADER, String(timeoutMs));
  const res = await agentLink(env, boxId).fetch(request);
  const failure = res.headers.get(LINK_ERROR_HEADER);
  if (failure === "timeout") throw new AgentError("The edge box didn't respond in time.", 503);
  if (failure) throw new AgentError(OFFLINE, 503);
  return res;
}

/**
 * Calls the team's main box: the one that runs Edge's built-in features (network, printing, part
 * lookup, door sounds) until apps run their own services on boxes (docs/roadmap/edge.md, E.5).
 */
export async function agentFetch(
  env: AppEnv["Bindings"],
  teamId: string,
  path: string,
  init: AgentInit = {},
) {
  const box = await mainBox(createEdgeDb(env.EDGE_DB), teamId);
  if (!box) throw new AgentError(NO_MAIN_BOX, 503);
  return boxFetch(env, box.id, path, init);
}

/** Whether a box is connected right now, and since when. */
export async function linkStatus(env: AppEnv["Bindings"], boxId: string): Promise<LinkStatus> {
  const res = await agentLink(env, boxId).fetch(`http://agent${STATUS_PATH}`);
  return (await res.json()) as LinkStatus;
}

/** Closes a box's connection (its key changed, or it was removed). */
export async function disconnectBox(env: AppEnv["Bindings"], boxId: string) {
  await agentLink(env, boxId).fetch(`http://agent${DISCONNECT_PATH}`);
}

export type LinkState = "connected" | "not_answering" | "offline";

/**
 * Checks the worker → agent link: whether the box's WebSocket is open, and
 * that the agent answers on it (GET /health), with the round trip time.
 */
export async function probeLink(
  env: AppEnv["Bindings"],
  boxId: string,
): Promise<{
  state: LinkState;
  detail: string | null;
  latencyMs: number | null;
  connectedAt: number | null;
  lastHeartbeatAt: number | null;
}> {
  const link = await linkStatus(env, boxId);
  const base = { connectedAt: link.connectedAt, lastHeartbeatAt: link.lastHeartbeatAt };
  if (!link.connected) return { state: "offline", detail: null, latencyMs: null, ...base };
  const started = Date.now();
  try {
    const res = await boxFetch(env, boxId, "/health", { timeoutMs: 8_000 });
    const latencyMs = Date.now() - started;
    if (res.ok) return { state: "connected", detail: null, latencyMs, ...base };
    return { state: "not_answering", detail: `HTTP ${res.status}`, latencyMs, ...base };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { state: "not_answering", detail, latencyMs: null, ...base };
  }
}

/** For a 404 from a route the agent has had since this version. */
export const AGENT_TOO_OLD = "The edge box's agent is too old for this. Upgrade it.";
