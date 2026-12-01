// SPDX-License-Identifier: AGPL-3.0-only
import { Badge, Button, ErrorBanner, SuccessBanner, tones } from "@g3/ui";
import { useEffect, useRef, useState } from "react";
import { api, getErrorMessage } from "../../shared/api";

/** Whether `latest` is a newer version than `current` (dotted numbers; anything else differs). */
export function isNewer(latest: string | null, current: string | null) {
  if (!latest || !current || latest === current) return false;
  const parts = (v: string) => v.split(/[.+-]/).map((p) => Number.parseInt(p, 10));
  const [a, b] = [parts(latest), parts(current)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (Number.isNaN(x) || Number.isNaN(y)) return true;
    if (x !== y) return x > y;
  }
  return false;
}

const STEPS: Record<string, string> = {
  requested: "Starting…",
  downloading: "Downloading…",
  installing: "Installing…",
  restarting: "Restarting…",
};
const FINISHED = new Set(["done", "current", "failed", "rolled back"]);
const POLL_MS = 3000;
/** How long to wait on a box (a slow hotspot download, a restart) before saying so. */
const GIVE_UP_MS = 10 * 60_000;

type Result = { ok: boolean; message: string };

/**
 * A box's update: an Update button when a newer agent is out, then how it's going until the box
 * is back on the new version. `updateAll` going up starts it too (the page's Update all).
 */
export function UpdateControl({
  box,
  latest,
  updateAll,
  onUpdated,
}: {
  box: { id: string; name: string; connected: boolean; agentVersion: string | null };
  latest: string | null;
  updateAll: number;
  onUpdated: () => void;
}) {
  const [step, setStep] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const stopped = useRef(false);
  const outdated = isNewer(latest, box.agentVersion);

  // Set again on mount: React's dev mode mounts, unmounts and mounts again.
  useEffect(() => {
    stopped.current = false;
    return () => {
      stopped.current = true;
    };
  }, []);

  async function start() {
    setResult(null);
    setStep(STEPS.requested);
    const param = { id: box.id };
    const res = await api.boxes[":id"].update.$post({ param });
    if (!res.ok) {
      setStep(null);
      return setResult({ ok: false, message: await getErrorMessage(res) });
    }
    const startedAt = Math.floor(Date.now() / 1000) - 5;
    const until = Date.now() + GIVE_UP_MS;
    while (!stopped.current && Date.now() < until) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      // While the agent restarts, the box is briefly unreachable: keep asking.
      const check = await api.boxes[":id"].update.$get({ param }).catch(() => null);
      if (!check?.ok) continue;
      const answer = await check.json();
      const status = answer.status;
      if (!status || status.at < startedAt) continue;
      if (!FINISHED.has(status.state)) {
        setStep(STEPS[status.state] ?? "Updating…");
        continue;
      }
      setStep(null);
      if (status.state === "done" || status.state === "current") {
        setResult({ ok: true, message: `${box.name} is on ${answer.version}.` });
        onUpdated();
      } else {
        setResult({ ok: false, message: status.error ?? "The update didn't finish." });
      }
      return;
    }
    if (!stopped.current) {
      setStep(null);
      setResult({
        ok: false,
        message: `${box.name} hasn't finished updating. Check it's online, then look again.`,
      });
    }
  }

  const startRef = useRef(start);
  startRef.current = start;
  const seen = useRef(updateAll);
  useEffect(() => {
    if (updateAll === seen.current) return;
    seen.current = updateAll;
    if (outdated && box.connected && !step) void startRef.current();
  }, [updateAll, outdated, box.connected, step]);

  if (!outdated && !step && !result) return null;
  return (
    <div className="mt-4 space-y-2">
      {result &&
        (result.ok ? (
          <SuccessBanner message={result.message} />
        ) : (
          <ErrorBanner message={result.message} />
        ))}
      {step ? (
        <p className="flex items-center gap-2 text-sm text-secondary-600">
          <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-amber-400" aria-hidden />
          Updating to {latest}: {step}
        </p>
      ) : (
        outdated && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge colors={tones.warning}>Update available: {latest}</Badge>
            <Button
              size="sm"
              onClick={() => void start()}
              blocked={!box.connected}
              title={box.connected ? undefined : "The box has to be connected to update."}
            >
              Update
            </Button>
          </div>
        )
      )}
    </div>
  );
}
