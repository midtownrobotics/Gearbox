// SPDX-License-Identifier: AGPL-3.0-only
import { apiPath } from "@g3/site-config";
import { Card, ConfirmButton, ErrorBanner } from "@g3/ui";
import { useEffect, useState } from "react";

// The team's external apps this member let sign them in (G3ID's GET /oidc/grants, through
// /id/api; docs/roadmap/connections.md C.5), and taking that back (DELETE /oidc/grants/:clientId):
// its tokens stop working and it asks again at the next sign-in.

type Allowed = { clientId: string; name: string; url: string; items: string[]; grantedAt: number };

export function AllowedAppsCard() {
  const [apps, setApps] = useState<Allowed[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`${apiPath("id")}/oidc/grants`, { credentials: "include" })
      .then((res) => (res.ok ? (res.json() as Promise<Allowed[]>) : []))
      .then(setApps)
      .catch(() => setApps([]));
  }, []);

  async function revoke(app: Allowed) {
    setBusy(true);
    setError("");
    const res = await fetch(`${apiPath("id")}/oidc/grants/${encodeURIComponent(app.clientId)}`, {
      method: "DELETE",
      credentials: "include",
    }).catch(() => null);
    setBusy(false);
    if (res?.ok || res?.status === 404) {
      setApps((list) => list?.filter((a) => a.clientId !== app.clientId) ?? null);
    } else setError(`Couldn't take back ${app.name}'s access. Try again.`);
  }

  // Only once there's something to show.
  if (!apps?.length) return null;
  return (
    <Card title="Apps you allowed">
      <p className="mb-3 text-sm text-secondary-600">
        Your team's own apps that you let sign you in. Remove one and it asks again the next time
        you sign in to it.
      </p>
      {error && <ErrorBanner message={error} />}
      <ul className="divide-y divide-secondary-100">
        {apps.map((app) => (
          <li key={app.clientId} className="space-y-2 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0">
              <a
                href={app.url}
                className="font-medium text-secondary-900 hover:underline"
                title={app.url}
              >
                {app.name}
              </a>
              <p className="text-xs text-secondary-500">
                Allowed {new Date(app.grantedAt * 1000).toLocaleDateString()}:{" "}
                {app.items.join("; ")}
              </p>
            </div>
            <ConfirmButton
              size="sm"
              label="Remove"
              question={`Remove ${app.name}'s access? It asks again the next time you sign in to it.`}
              disabled={busy}
              onConfirm={() => revoke(app)}
            />
          </li>
        ))}
      </ul>
    </Card>
  );
}
