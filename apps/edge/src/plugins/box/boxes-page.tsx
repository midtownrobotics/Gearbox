// SPDX-License-Identifier: AGPL-3.0-only
import {
  Badge,
  Button,
  Card,
  ConfirmButton,
  Dialog,
  ErrorBanner,
  Field,
  Page,
  PageLoading,
  Stat,
  TextField,
  buttonClass,
  tones,
} from "@g3/ui";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { api, getErrorMessage } from "../../shared/api";
import { formatAgo, formatDateTime, formatDuration } from "../../shared/format";
import { useLoad } from "../../shared/use-load";
import { HardwareList, ServiceList, hardwareSummary } from "./hardware";
import { PairingCommands } from "./pairing";
import { UpdateControl, isNewer } from "./update";

async function loadBoxes() {
  const res = await api.boxes.$get();
  if (!res.ok) throw new Error(await getErrorMessage(res));
  return res.json();
}

type Boxes = Awaited<ReturnType<typeof loadBoxes>>;
type Box = Boxes["boxes"][number];

export function BoxesPage() {
  const { data, error, reload } = useLoad(loadBoxes, []);
  const [repairing, setRepairing] = useState<Box | null>(null);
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
      description="Pair your team's edge boxes. The main box runs Edge's network, printing, part lookup and door sounds."
      actions={
        <div className="flex flex-wrap gap-2">
          {data.boxes.filter((b) => b.connected && isNewer(data.latestVersion, b.agentVersion))
            .length > 1 && (
            <Button variant="secondary" onClick={() => setUpdateAll((n) => n + 1)}>
              Update all
            </Button>
          )}
          <Link to="/boxes/add" className={buttonClass()}>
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
      {data.boxes.length > 0 && !data.boxes.some((b) => b.main) && (
        <ErrorBanner message="None of your boxes is the main box, so Edge's features are off. Make one the main box." />
      )}
      {data.boxes.map((box) => (
        <BoxCard
          key={box.id}
          box={box}
          now={data.now}
          stateVersion={data.stateVersion}
          latestVersion={data.latestVersion}
          updateAll={updateAll}
          onChanged={reload}
          onRepair={() => setRepairing(box)}
        />
      ))}
      {repairing && (
        <RepairDialog
          box={repairing}
          onClose={() => {
            setRepairing(null);
            reload();
          }}
        />
      )}
    </Page>
  );
}

function BoxCard({
  box,
  now,
  stateVersion,
  latestVersion,
  updateAll,
  onChanged,
  onRepair,
}: {
  box: Box;
  now: number;
  stateVersion: number;
  latestVersion: string | null;
  updateAll: number;
  onChanged: () => void;
  onRepair: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [details, setDetails] = useState(false);

  async function change(
    run: () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
  ) {
    setBusy(true);
    setError(null);
    const res = await run();
    setBusy(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    onChanged();
  }

  const param = { id: box.id };
  const applied = box.appliedStateVersion >= stateVersion;
  return (
    <Card>
      {error && <ErrorBanner message={error} />}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 font-medium text-secondary-900">
            <span
              className={`w-2.5 h-2.5 shrink-0 rounded-full ${box.connected ? "bg-emerald-500" : "bg-secondary-300"}`}
              aria-hidden
            />
            <span className="min-w-0">{box.name}</span>
            {box.main && <Badge colors={tones.info}>Main box</Badge>}
            <span className="text-sm font-normal text-secondary-500">
              {box.connected ? "Connected" : "Not connected"}
            </span>
          </p>
          {hardwareSummary(box.hardware) && (
            <p className="text-sm text-secondary-600 mt-1">{hardwareSummary(box.hardware)}</p>
          )}
          <p className="text-xs text-secondary-400 mt-1">
            Paired by {box.pairedByName} on {formatDateTime(box.pairedAt)} · key ends in{" "}
            {box.keyHint}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setRenaming(true)} disabled={busy}>
            Rename
          </Button>
          {!box.main && (
            <ConfirmButton
              size="sm"
              label="Make main box"
              question={`Make ${box.name} the main box? Edge's features move to it from the current main box.`}
              disabled={busy}
              onConfirm={() =>
                void change(() => api.boxes[":id"].$patch({ param, json: { main: true } }))
              }
            />
          )}
          <ConfirmButton
            size="sm"
            label="Re-pair"
            question={`Re-pair ${box.name}? Its current key stops working once it's paired again.`}
            disabled={busy}
            onConfirm={onRepair}
          />
          <ConfirmButton
            size="sm"
            label="Remove"
            question={`Remove ${box.name}? Its key stops working right away.${box.main ? " Edge's features stay off until you choose another main box." : ""}`}
            confirmLabel="Remove"
            disabled={busy}
            onConfirm={() => void change(() => api.boxes[":id"].$delete({ param }))}
          />
        </div>
      </div>

      {box.lastSeenAt !== null ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-4">
          <Stat
            label="Last contact"
            value={formatAgo(box.lastSeenAt, now)}
            hint={formatDateTime(box.lastSeenAt)}
          />
          <Stat label="Agent version" value={box.agentVersion ?? "—"} />
          {box.agentStartedAt !== null && (
            <Stat
              label="Agent uptime"
              value={formatDuration(now - box.agentStartedAt)}
              hint={`since ${formatDateTime(box.agentStartedAt)}`}
            />
          )}
          {box.main && (
            <Stat
              label="Settings"
              value={applied ? "Applied" : "Pending"}
              hint={
                applied
                  ? "Blocklists and exceptions are up to date"
                  : "The box hasn't applied the latest changes yet"
              }
            />
          )}
        </div>
      ) : (
        <p className="text-sm text-secondary-500 mt-3">This box hasn't connected yet.</p>
      )}

      <UpdateControl box={box} latest={latestVersion} updateAll={updateAll} onUpdated={onChanged} />

      <div className="mt-4">
        <Button size="sm" variant="secondary" onClick={() => setDetails((d) => !d)}>
          {details ? "Hide details" : "Details"}
        </Button>
      </div>
      {details && <BoxDetails box={box} />}

      {renaming && (
        <RenameDialog
          box={box}
          onClose={(saved) => {
            setRenaming(false);
            if (saved) onChanged();
          }}
        />
      )}
    </Card>
  );
}

function RenameDialog({ box, onClose }: { box: Box; onClose: (saved: boolean) => void }) {
  const [name, setName] = useState(box.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const res = await api.boxes[":id"].$patch({ param: { id: box.id }, json: { name } });
    setBusy(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    onClose(true);
  }

  return (
    <Dialog title="Rename box" onClose={() => onClose(false)} size="md">
      <form onSubmit={save} className="space-y-4">
        {error && <ErrorBanner message={error} />}
        <Field label="Name">
          <TextField
            kind="device"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => onClose(false)}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Makes a code that gives a box a new key (the same commands as adding one). */
function RepairDialog({ box, onClose }: { box: Box; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ code: string; expiresAt: number } | null>(null);

  async function makeCode() {
    setBusy(true);
    setError(null);
    const res = await api.boxes["pairing-codes"].$post({ json: { boxId: box.id } });
    setBusy(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    setMade(await res.json());
  }

  return (
    <Dialog title={`Re-pair ${box.name}`} onClose={onClose} size="xl">
      <div className="space-y-4">
        {error && <ErrorBanner message={error} />}
        {made ? (
          <>
            <PairingCommands code={made.code} expiresAt={made.expiresAt} />
            <div className="flex justify-end">
              <Button onClick={onClose}>Done</Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-secondary-700">
              Make a code to give this box a new key, or to set it up again after reinstalling. Its
              current key keeps working until the code is used.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button onClick={() => void makeCode()} disabled={busy}>
                Make a pairing code
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

const LINK_STATES = {
  connected: { dot: "bg-emerald-500", label: "Connected" },
  not_answering: {
    dot: "bg-amber-400",
    label: "Connected, agent not answering",
    hint: "Check `systemctl status g3-edge-agent` on the box.",
  },
  offline: {
    dot: "bg-secondary-300",
    label: "Not connected",
    hint: "The box reconnects by itself once it's on and online.",
  },
} as const;

const ROLE_LABELS = {
  lan: { label: "LAN", hint: "The shop network" },
  wan: { label: "WAN", hint: "The internet" },
} as const;

/** A box's live connection check and its addresses. */
function BoxDetails({ box }: { box: Box }) {
  const param = { id: box.id };
  const connection = useLoad(async () => {
    const res = await api.boxes[":id"].connection.$get({ param });
    if (!res.ok) throw new Error(await getErrorMessage(res));
    return res.json();
  }, [box.id]);
  const interfaces = useLoad(async () => {
    if (!box.connected) return null;
    const res = await api.boxes[":id"].interfaces.$get({ param });
    if (!res.ok) throw new Error(await getErrorMessage(res));
    return res.json();
  }, [box.id]);

  const state = connection.data ? LINK_STATES[connection.data.state] : null;
  return (
    <div className="mt-4 space-y-4 border-t border-line pt-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {connection.error && <ErrorBanner message={connection.error} />}
          {!connection.data && !connection.error && (
            <p className="text-sm text-secondary-400">Checking…</p>
          )}
          {connection.data && state && (
            <>
              <p className="flex items-center gap-2 font-medium text-secondary-900">
                <span className={`w-2.5 h-2.5 rounded-full ${state.dot}`} aria-hidden />
                {state.label}
                {connection.data.latencyMs !== null && connection.data.state === "connected" && (
                  <span className="text-sm font-normal text-secondary-400">
                    {connection.data.latencyMs} ms
                  </span>
                )}
              </p>
              {"hint" in state && <p className="text-sm text-secondary-500 mt-1">{state.hint}</p>}
              {connection.data.detail && (
                <p className="text-xs text-secondary-400 mt-1">{connection.data.detail}</p>
              )}
            </>
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            connection.reload();
            interfaces.reload();
          }}
        >
          Check again
        </Button>
      </div>

      <div>
        <p className="text-xs font-bold uppercase tracking-widest text-secondary-400">Public</p>
        {box.publicIp ? (
          <p className="font-mono break-all text-secondary-900 mt-1">
            {box.publicIp}
            {box.publicIpSince && (
              <span className="text-xs text-secondary-400 font-sans">
                {" "}
                since {formatDateTime(box.publicIpSince)}
              </span>
            )}
          </p>
        ) : (
          <p className="text-sm text-secondary-500 mt-1">Not known yet.</p>
        )}
      </div>

      <div>
        <p className="text-xs font-bold uppercase tracking-widest text-secondary-400 mb-2">
          Services
        </p>
        <ServiceList boxId={box.id} connected={box.connected} />
      </div>

      <div>
        <p className="text-xs font-bold uppercase tracking-widest text-secondary-400 mb-2">
          Hardware
        </p>
        <HardwareList hardware={box.hardware} at={box.hardwareAt} />
      </div>

      {interfaces.error && <ErrorBanner message={interfaces.error} />}
      {interfaces.data && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-10 gap-y-4 min-w-0">
          {interfaces.data.interfaces.map((i) => (
            <div key={i.role} className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-widest text-secondary-400">
                {ROLE_LABELS[i.role].label}{" "}
                <span className="font-normal normal-case tracking-normal">
                  {ROLE_LABELS[i.role].hint} · {i.name}
                  {i.state && i.state !== "up" ? ` · ${i.state}` : ""}
                  {!i.state ? " · not found" : ""}
                </span>
              </p>
              {i.addresses.length === 0 ? (
                <p className="text-sm text-secondary-500 mt-1">No address</p>
              ) : (
                <ul className="mt-1 space-y-0.5">
                  {i.addresses.map((a) => (
                    <li
                      key={a.address}
                      className={`font-mono break-all ${a.family === "ipv4" ? "text-secondary-900" : "text-xs text-secondary-500"}`}
                    >
                      {a.address}
                      <span className="text-secondary-400">/{a.prefixLength}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
