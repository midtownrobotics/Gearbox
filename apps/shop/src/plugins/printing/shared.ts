// SPDX-License-Identifier: AGPL-3.0-only
import { printerAlerts } from "@g3/worker-shop/print-types";
import { type DependencyList, useEffect, useState } from "react";
import { api } from "../../shared/api";
import { getErrorMessage } from "../../shared/api-error";

// Shared by Shop's Print and Printers pages (docs/roadmap/edge.md, E.6): the printers on every
// edge box running Shop's printing, each with its box.

/** A hono client answer, as a fetch Response (for getErrorMessage). */
export const asResponse = (res: unknown) => res as Response;

export async function loadPrinters() {
  const res = await api.print.printers.$get();
  if (!res.ok) throw new Error(await getErrorMessage(asResponse(res)));
  return res.json();
}

export type Printers = Awaited<ReturnType<typeof loadPrinters>>;
export type PrinterRow = Printers["printers"][number];

/** One printer's key across boxes: its box and its CUPS name. */
export const printerKey = (p: { box: string; name: string }) => `${p.box}/${p.name}`;

/** A printer's name for people, with its box when there's more than one. */
export function printerLabel(p: PrinterRow, boxes: number) {
  const name = p.description ?? p.name;
  return boxes > 1 ? `${name} (${p.boxName})` : name;
}

/** Plain-English problems this printer reports (out of paper, jam, ...), errors first. */
export function alertsFor(p: PrinterRow) {
  return printerAlerts(p.stateReasons);
}

/** Green "Ready", amber "Printing", red "Needs attention", or gray "Stopped". */
export function printerStatus(p: PrinterRow) {
  if (alertsFor(p).some((a) => a.severity === "error")) {
    return { dot: "bg-red-500", label: "Needs attention" };
  }
  if (p.state === "stopped" || !p.acceptingJobs) {
    return { dot: "bg-secondary-300", label: p.acceptingJobs ? "Stopped" : "Not accepting jobs" };
  }
  if (p.state === "processing") return { dot: "bg-amber-400", label: "Printing" };
  return { dot: "bg-emerald-500", label: "Ready" };
}

/** Message for a request that never got a response (offline, blocked, server down). */
export function networkError(err: unknown) {
  const detail = err instanceof Error ? ` (${err.message})` : "";
  return `Couldn't reach Shop${detail}. Check your connection and try again.`;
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

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function formatAgo(ts: number, now = Date.now() / 1000) {
  const s = Math.max(0, Math.round(now - ts));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
