// SPDX-License-Identifier: AGPL-3.0-only
import { apiPath } from "@g3/site-config";
import { redirectToSignIn } from "@g3/ui";
import type { EdgeApp } from "@g3/worker-edge";
import { hc } from "hono/client";
import { type DependencyList, useEffect, useState } from "react";

// What the Boxes pages share (docs/roadmap/edge.md): Edge's API, through the gateway on the team's
// home (/api/~edge, same team), and small helpers. Edge has no pages of its own.

export const api = hc<EdgeApp>(apiPath("edge"), { init: { credentials: "include" } });

/** Why a call failed, from its JSON's `error`; a 401 goes to sign in. */
export async function getErrorMessage(res: { status: number; json(): Promise<unknown> }) {
  if (res.status === 401) {
    redirectToSignIn();
    return "Redirecting to sign in…";
  }
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) return body.error;
  } catch {}
  return `Request failed (${res.status}).`;
}

/** Loads data on mount (and when deps change). `reload` refetches without clearing. */
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass their own deps
  useEffect(() => {
    let canceled = false;
    load().then(
      (value) => {
        if (!canceled) {
          setData(value);
          setError(null);
        }
      },
      (err: unknown) => {
        if (!canceled) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      canceled = true;
    };
  }, [...deps, version]);
  return { data, error, reload: () => setVersion((v) => v + 1) };
}

/** Bytes in decimal units (1 GB = 1,000,000,000). */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toFixed(unit === 0 || value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export const formatDateTime = (ts: number) =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ts * 1000));

export function formatAgo(ts: number, now = Date.now() / 1000): string {
  const s = Math.max(0, Math.round(now - ts));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function formatDuration(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
