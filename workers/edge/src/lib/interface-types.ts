// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Wire types for a box's own addresses: the agent's GET /interfaces (every port, no roles), and the
 * Network service's GET /network/interfaces (its shop network and internet ports).
 */

export interface BoxAddress {
  /** e.g. "192.168.50.1" or "2607:fb90::1". */
  address: string;
  prefixLength: number;
  family: "ipv4" | "ipv6";
}

export interface BoxInterface {
  /** "lan" (the shop network) or "wan" (the internet), from the Network service; null from the box. */
  role: "lan" | "wan" | null;
  /** Linux name, e.g. "lan0". */
  name: string;
  /** Kernel operstate: "up", "down", "unknown", ... null if the interface is missing. */
  state: string | null;
  mac: string | null;
  /** Global addresses only (no link-local). */
  addresses: BoxAddress[];
}

export interface InterfacesResponse {
  checkedAt: number;
  interfaces: BoxInterface[];
}
