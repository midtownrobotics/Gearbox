// SPDX-License-Identifier: AGPL-3.0-only
// The supervisor ↔ service contract (core/service.ts, core/supervisor.ts). Bump it when either side
// changes what it expects of the other: a box then won't run a bundle its agent can't speak to, and
// says to update the agent. In its own file so the publish script (Node) can read it.

export const SERVICE_API = 1;
