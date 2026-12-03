// SPDX-License-Identifier: AGPL-3.0-only
import { Button, Card, ErrorBanner, Page, PageLoading, buttonClass } from "@g3/ui";
import { useState } from "react";
import { Link } from "react-router-dom";
import { hardwareSummary } from "./hardware";
import { api, formatAgo, getErrorMessage, useLoad } from "./shared";
import { UpdateControl, isNewer } from "./update";

export async function loadBoxes() {
  const res = await api.boxes.$get();
  if (!res.ok) throw new Error(await getErrorMessage(res));
  return res.json();
}

type Boxes = Awaited<ReturnType<typeof loadBoxes>>;
export type Box = Boxes["boxes"][number];

export const boxPath = (id: string) => `/admin/boxes/${encodeURIComponent(id)}`;

export function BoxesPage() {
  const { data, error, reload } = useLoad(loadBoxes, []);
  const [updateAll, setUpdateAll] = useState(0);
  if (error) {
    return (
      <Page title="Boxes">
        <ErrorBanner message={error} />
      </Page>
    );
  }
  if (!data) return <PageLoading />;

  return (
    <Page
      title="Boxes"
      description="Your team's edge boxes. Open one to choose what it runs; each app can also choose its boxes on its own page."
      actions={
        <div className="flex flex-wrap gap-2">
          {data.boxes.filter((b) => b.connected && isNewer(data.latestVersion, b.agentVersion))
            .length > 1 && (
            <Button variant="secondary" onClick={() => setUpdateAll((n) => n + 1)}>
              Update all
            </Button>
          )}
          <Link to="/admin/boxes/add" className={buttonClass()}>
            Add a box
          </Link>
        </div>
      }
    >
      {data.boxes.length === 0 && (
        <Card>
          <p className="text-secondary-500">
            No boxes yet. Add one: it takes a single command on the box.
          </p>
        </Card>
      )}
      {data.boxes.map((box) => (
        <BoxCard
          key={box.id}
          box={box}
          now={data.now}
          latestVersion={data.latestVersion}
          updateAll={updateAll}
          onChanged={reload}
        />
      ))}
    </Page>
  );
}

/** A box in the list: how it is, its update, and a link to its own page for the rest. */
function BoxCard({
  box,
  now,
  latestVersion,
  updateAll,
  onChanged,
}: {
  box: Box;
  now: number;
  latestVersion: string | null;
  updateAll: number;
  onChanged: () => void;
}) {
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 font-medium text-secondary-900">
            <span
              className={`w-2.5 h-2.5 shrink-0 rounded-full ${box.connected ? "bg-emerald-500" : "bg-secondary-300"}`}
              aria-hidden
            />
            <Link to={boxPath(box.id)} className="min-w-0 hover:underline">
              {box.name}
            </Link>
            <span className="text-sm font-normal text-secondary-500">
              {box.connected ? "Connected" : "Not connected"}
            </span>
          </p>
          {hardwareSummary(box.hardware) && (
            <p className="text-sm text-secondary-600 mt-1">{hardwareSummary(box.hardware)}</p>
          )}
          <p className="text-sm text-secondary-600 mt-1">
            {box.services.length
              ? `Runs ${box.services.map((s) => s.label).join(", ")}`
              : "Runs no services yet."}
          </p>
          <p className="text-xs text-secondary-400 mt-1">
            {box.lastSeenAt !== null
              ? `Last contact ${formatAgo(box.lastSeenAt, now)} · agent ${box.agentVersion ?? "—"}`
              : "Hasn't connected yet"}
          </p>
        </div>
        <Link to={boxPath(box.id)} className={buttonClass("secondary", "sm")}>
          Open
        </Link>
      </div>
      <UpdateControl box={box} latest={latestVersion} updateAll={updateAll} onUpdated={onChanged} />
    </Card>
  );
}
