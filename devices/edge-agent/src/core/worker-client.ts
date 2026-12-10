// SPDX-License-Identifier: AGPL-3.0-only
import type { EdgeApp } from "@g3/worker-edge";
import type { AgentApp as NetworkAgentApp } from "@g3/worker-network/agent-app";
import { hc } from "hono/client";
import type { AgentConfig } from "./config";
import { sandboxInstalled } from "./sandbox";
import { AGENT_VERSION } from "./version";

/** The time zone the box is set to (`timedatectl set-timezone`); the team's days are counted in it. */
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Sent on every request to the worker (and when opening the link): the team's
 * box's key, and what the worker shows on the Boxes page.
 */
export function agentHeaders(config: AgentConfig, startedAt: number, sync: SyncState) {
  return {
    Authorization: `Bearer ${config.agentKey}`,
    "X-G3-Agent-Version": AGENT_VERSION,
    "X-G3-Agent-Started": String(startedAt),
    "X-G3-Agent-State-Version": String(sync.applied),
    "X-G3-Agent-Time-Zone": TIME_ZONE,
    // This box runs external apps' services apart from itself (core/sandbox.ts): Edge sends them
    // only then.
    ...(sandboxInstalled() ? { "X-G3-Agent-Sandbox": "1" } : {}),
  };
}

/** Typed client for the worker's agent routes. */
export function createWorkerClient(config: AgentConfig, startedAt: number, sync: SyncState) {
  return hc<EdgeApp>(config.workerUrl, { headers: () => agentHeaders(config, startedAt, sync) });
}

/**
 * Network's box routes (docs/roadmap/edge.md, E.7), for its `network:router` service: through
 * Edge's calls out for that service, which checks this box runs it and passes the call to Network.
 */
export function createNetworkClient(config: AgentConfig, startedAt: number, sync: SyncState) {
  return hc<NetworkAgentApp>(`${config.workerUrl}/agent/services/network:router/out`, {
    headers: () => agentHeaders(config, startedAt, sync),
  });
}

export type NetworkClient = ReturnType<typeof createNetworkClient>;

/** The desired-state version (from the worker) that has been applied on this box. */
export interface SyncState {
  applied: number;
}

/** The worker's current desired-state version, from an agent response (0 if absent). */
export function desiredVersion(res: { headers: Headers }) {
  return Number(res.headers.get("X-G3-State-Version") ?? 0) || 0;
}

export type WorkerClient = ReturnType<typeof createWorkerClient>;
