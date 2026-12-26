// SPDX-License-Identifier: AGPL-3.0-only
import type { AppName } from "@g3/site-config";
import { Badge, Card, ConfirmQuestion, ErrorBanner, Switch, buttonClass, tones } from "@g3/ui";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  type IntegrationStatus,
  type LibraryApp,
  appIntegrations,
  platform,
} from "../../lib/platform";

// Edge boxes on the Integrations page (docs/roadmap/edge.md): Edge has no pages of its own, so it's
// switched on and off here (the platform's library, like any app: switched off, its data is kept 90
// days) instead of on Manage Apps, and its boxes are managed on the Boxes page (/admin/boxes).

const USES: { app: AppName; text: string }[] = [
  { app: "network", text: "Network shows the shop network's data use and runs its blocking." },
  { app: "orders", text: "Orders looks up part details from a vendor link." },
  { app: "shop", text: "Shop prints to the shop's printers." },
];

export function EdgeCard({
  apps,
  onChanged,
}: {
  apps: LibraryApp[];
  onChanged: (apps: LibraryApp[]) => void;
}) {
  const edge = apps.find((a) => a.slug === "edge");
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const on = edge?.enabled ?? false;

  useEffect(() => {
    if (!on) return setStatus(null);
    appIntegrations("edge")
      .then((state) => setStatus(state["edge box"] ?? null))
      .catch(() => setStatus(null));
  }, [on]);

  if (!edge) return null;
  const enabled = new Set(apps.filter((a) => a.enabled).map((a) => a.slug));
  const uses = USES.filter((u) => enabled.has(u.app)).map((u) => u.text);

  async function change(next: boolean) {
    setAsking(false);
    setBusy(true);
    setError("");
    try {
      const result = await platform<{ apps: LibraryApp[] }>("/team/library/edge", {
        method: "PUT",
        body: { enabled: next },
      });
      onChanged(result.apps);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn't change it.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li>
      <Card>
        {edge.preview && (
          <p className="-mx-5 -mt-5 mb-4 rounded-t-xl border-b border-amber-300 bg-amber-50 px-5 py-2 text-xs text-amber-800">
            {edge.preview}
          </p>
        )}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold text-secondary-900">Edge boxes</h2>
            <p className="text-sm text-secondary-600">
              Small computers in your shop that apps run on: the network, printing and part lookup.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {on && status && (
              <Badge colors={status.connected ? tones.success : tones.neutral}>
                {status.connected ? "Connected" : "Not connected"}
              </Badge>
            )}
            <Switch
              checked={on}
              label={`Edge boxes ${on ? "on" : "off"}`}
              disabled={busy}
              onChange={() => (on ? setAsking(!asking) : change(true))}
            />
          </div>
        </div>
        {error && <ErrorBanner message={error} />}
        {asking && (
          <div className="mt-3">
            <ConfirmQuestion
              size="sm"
              question="Switch edge boxes off? Your boxes disconnect and apps stop using them. They're kept for 90 days if you switch back on."
              confirmLabel="Switch off"
              onConfirm={() => void change(false)}
              keepLabel="Keep them on"
              onKeep={() => setAsking(false)}
            />
          </div>
        )}
        {on && status?.detail && <p className="mt-2 text-sm text-amber-700">{status.detail}</p>}
        {on && uses.length > 0 && (
          <div className="mt-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-secondary-500">
              Used for
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-secondary-700">
              {uses.map((use) => (
                <li key={use}>{use}</li>
              ))}
            </ul>
          </div>
        )}
        {on && (
          <div className="mt-3">
            <Link to="/admin/boxes" className={buttonClass("primary", "sm")}>
              Boxes
            </Link>
          </div>
        )}
      </Card>
    </li>
  );
}
