// SPDX-License-Identifier: AGPL-3.0-only

import { type AppName, appUrl } from "@g3/site-config";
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
  SuccessBanner,
  Switch,
  TextField,
  appOn,
  buttonClass,
  tones,
} from "@g3/ui";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { type Box, loadBoxes } from "./boxes-page";
import { BoxDisplays } from "./displays";
import { HardwareList, ServiceList, hardwareSummary } from "./hardware";
import { PairingCommands } from "./pairing";
import { api, formatAgo, formatDateTime, formatDuration, getErrorMessage, useLoad } from "./shared";
import { UpdateControl } from "./update";

// One box's page (/admin/boxes/:id): how it is, its update, what it runs and its options, its
// connection, addresses and hardware. Choosing a service here changes only this box (Edge's
// PUT /services/:id/boxes/:boxId); each app's own page still chooses all its boxes at once.

export function BoxPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { data, error, reload } = useLoad(loadBoxes, []);
  const [renaming, setRenaming] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (error) {
    return (
      <Page title="Box">
        <ErrorBanner message={error} />
      </Page>
    );
  }
  if (!data) return <PageLoading />;
  const box = data.boxes.find((b) => b.id === id);
  if (!box) {
    return (
      <Page title="Box">
        <Card>
          <p className="text-secondary-600">
            This box isn't one of your team's anymore.{" "}
            <Link to="/admin/boxes" className="text-primary-700 underline">
              Back to Boxes
            </Link>
          </p>
        </Card>
      </Page>
    );
  }

  async function remove() {
    setActionError(null);
    const res = await api.boxes[":id"].$delete({ param: { id } });
    if (!res.ok) return setActionError(await getErrorMessage(res));
    navigate("/admin/boxes");
  }

  const now = data.now;
  return (
    <Page
      title={box.name}
      description={hardwareSummary(box.hardware) || undefined}
      actions={
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setRenaming(true)}>
            Rename
          </Button>
          <ConfirmButton
            label="Re-pair"
            question={`Re-pair ${box.name}? Its current key stops working once it's paired again.`}
            onConfirm={() => setRepairing(true)}
          />
          <ConfirmButton
            label="Remove"
            question={`Remove ${box.name}? Its key stops working right away.${box.services.length ? ` ${box.services.map((s) => s.label).join(", ")} stop until you choose another box for them.` : ""}`}
            confirmLabel="Remove"
            onConfirm={() => void remove()}
          />
        </div>
      }
    >
      <p>
        <Link to="/admin/boxes" className="text-sm text-primary-700 underline">
          ← All boxes
        </Link>
      </p>
      {actionError && <ErrorBanner message={actionError} />}

      <Card>
        <p className="flex items-center gap-2 font-medium text-secondary-900">
          <span
            className={`w-2.5 h-2.5 shrink-0 rounded-full ${box.connected ? "bg-emerald-500" : "bg-secondary-300"}`}
            aria-hidden
          />
          {box.connected ? "Connected" : "Not connected"}
        </p>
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
          </div>
        ) : (
          <p className="text-sm text-secondary-500 mt-3">This box hasn't connected yet.</p>
        )}
        <UpdateControl box={box} latest={data.latestVersion} updateAll={0} onUpdated={reload} />
        <p className="text-xs text-secondary-400 mt-4">
          Paired by {box.pairedByName} on {formatDateTime(box.pairedAt)} · key ends in {box.keyHint}
        </p>
      </Card>

      <Card title="Connection">
        <BoxDetails box={box} />
      </Card>

      <BoxServices box={box} onChanged={reload} />

      <BoxDisplays box={box} />

      {renaming && (
        <RenameDialog
          box={box}
          onClose={(saved) => {
            setRenaming(false);
            if (saved) reload();
          }}
        />
      )}
      {repairing && (
        <RepairDialog
          box={box}
          onClose={() => {
            setRepairing(false);
            reload();
          }}
        />
      )}
    </Page>
  );
}

const NEED_LABELS: Record<string, string> = {
  "two network ports": "two wired network ports",
  "two network links": "two network connections (wired or wifi)",
  cups: "printing (CUPS)",
  gpio: "GPIO",
  audio: "a sound output",
};

async function loadServices() {
  const res = await api.services.$get({ query: {} });
  if (!res.ok) throw new Error(await getErrorMessage(res));
  const listing = await res.json();
  // Only the services of apps the team has on, like everywhere else (an external app's are on
  // while it's on the team's list).
  const builtIn = listing.services.filter((s) => !s.external);
  const apps = [...new Set(builtIn.map((s) => s.id.split(":")[0]))];
  const on = new Set(
    (await Promise.all(apps.map(async (app) => ((await appOn(app)) ? app : null)))).filter(
      (app): app is string => app !== null,
    ),
  );
  return {
    ...listing,
    services: listing.services.filter((s) => s.external || on.has(s.id.split(":")[0])),
  };
}

type Listing = Awaited<ReturnType<typeof loadServices>>;
type Service = Listing["services"][number];

/** The service's own setup page in its app (`page` is a path there, or `<app>:<path>`). */
function servicePageUrl(service: Service & { page: string }) {
  const [app, path] = service.page.includes(":")
    ? (service.page.split(/:(.*)/s, 2) as [string, string])
    : [service.app, service.page];
  return `${appUrl(app as AppName)}${path}`;
}

/** Every service the team's apps have, with a switch to run it on this box and its options. */
function BoxServices({ box, onChanged }: { box: Box; onChanged: () => void }) {
  const { data, error, reload } = useLoad(loadServices, [box.id]);
  return (
    <Card title="Services">
      {error && <ErrorBanner message={error} />}
      {!data && !error && <p className="text-sm text-secondary-400">Loading…</p>}
      {data && data.services.length === 0 && (
        <p className="text-sm text-secondary-500">
          None of your team's apps run anything on edge boxes. Network, Shop and Orders do: switch
          one on under Manage Apps. Your team's own apps can too.
        </p>
      )}
      {data && data.services.length > 0 && (
        <ul className="divide-y divide-line">
          {data.services.map((service) => (
            <ServiceRow
              key={service.id}
              service={service}
              box={box}
              boxNames={new Map(data.boxes.map((b) => [b.id, b.name]))}
              onChanged={() => {
                reload();
                onChanged();
              }}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}

function ServiceRow({
  service,
  box,
  boxNames,
  onChanged,
}: {
  service: Service;
  box: Box;
  boxNames: Map<string, string>;
  onChanged: () => void;
}) {
  const mine = service.assigned.find((a) => a.boxId === box.id);
  const elsewhere = service.assigned.filter((a) => a.boxId !== box.id);
  const [options, setOptions] = useState<Record<string, string>>(mine?.options ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [moving, setMoving] = useState(false);
  const [approving, setApproving] = useState(false);
  const missing = service.missing[box.id];
  const external = service.external;
  const unapproved = external?.permissions.filter((p) => !p.approved) ?? [];
  const one = service.boxes === "one";
  const movesFrom = one && elsewhere.length > 0 ? boxNames.get(elsewhere[0].boxId) : undefined;

  async function save(run: boolean, approve = false) {
    setBusy(true);
    setError(null);
    setSaved(false);
    const res = await api.services[":id"].boxes[":boxId"].$put({
      param: { id: service.id, boxId: box.id },
      json: { run, options: run ? options : undefined, ...(approve ? { approve: true } : {}) },
    });
    setBusy(false);
    setMoving(false);
    setApproving(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    setSaved(true);
    onChanged();
  }

  /** Approves what a newer version asks for, while an older one runs. */
  async function approveNew() {
    setBusy(true);
    setError(null);
    const res = await api.services[":id"].approval.$post({ param: { id: service.id } });
    setBusy(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    onChanged();
  }

  const label = `Run ${service.label} on ${box.name}`;
  return (
    <li className="py-4 first:pt-0 last:pb-0 space-y-3">
      <div className="flex flex-wrap items-start gap-3">
        <Switch
          checked={Boolean(mine)}
          disabled={busy}
          label={label}
          onChange={(on) => {
            if (on && unapproved.length > 0) setApproving(true);
            else if (on && movesFrom) setMoving(true);
            else void save(on);
          }}
        />
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex flex-wrap items-center gap-2 font-medium text-secondary-900">
            {service.label}
            {missing && missing.length > 0 && (
              <Badge colors={tones.warning}>
                May not have {missing.map((n) => NEED_LABELS[n] ?? n).join(", ")}
              </Badge>
            )}
          </p>
          <p className="text-sm text-secondary-600">{service.summary}</p>
          {external && (
            <p className="text-xs text-secondary-500 mt-1">
              From {service.appName}, your team's own app. Gearbox doesn't check it.
              {external.running && external.running !== external.version
                ? ` Version ${external.running} runs; ${external.version} waits for your approval.`
                : ""}
              {external.listError ? ` Its list couldn't be read: ${external.listError}` : ""}
            </p>
          )}
          {elsewhere.length > 0 && (
            <p className="text-xs text-secondary-400 mt-1">
              {mine ? "Also on" : "Runs on"}{" "}
              {elsewhere.map((a) => boxNames.get(a.boxId) ?? "another box").join(", ")}
              {one ? " (one box at a time)" : ""}
            </p>
          )}
        </div>
        {service.page && (
          <a
            href={servicePageUrl({ ...service, page: service.page })}
            className={`${buttonClass("secondary", "sm")} shrink-0`}
            title={`Set up ${service.label} in ${service.appName}`}
          >
            Open in {service.appName}
          </a>
        )}
      </div>
      {(approving || (mine && unapproved.length > 0)) && (
        <div className="ml-14 space-y-2 rounded-lg bg-inset p-3 text-sm text-secondary-700">
          <p>
            {mine
              ? `Version ${external?.version} of ${service.label} also asks to:`
              : `${service.label} asks to:`}
          </p>
          <ul className="list-disc pl-5">
            {unapproved.map((p) => (
              <li key={p.key}>
                {p.label}
                {p.warning && <span className="block text-red-700">{p.warning}</span>}
              </li>
            ))}
          </ul>
          <p className="text-xs text-secondary-500">
            It runs on the box as its own user, with only what you approve.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void (mine ? approveNew() : save(true, true))}
            >
              {mine
                ? "Approve"
                : movesFrom
                  ? `Approve and move here from ${movesFrom}`
                  : "Approve and run"}
            </Button>
            {!mine && (
              <Button size="sm" variant="secondary" onClick={() => setApproving(false)}>
                Cancel
              </Button>
            )}
          </div>
        </div>
      )}
      {moving && movesFrom && (
        <div className="ml-14 flex flex-wrap items-center gap-2 text-sm text-secondary-700">
          {service.label} runs on {movesFrom} now. Move it here?
          <Button size="sm" onClick={() => void save(true)} disabled={busy}>
            Move here
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setMoving(false)}>
            Cancel
          </Button>
        </div>
      )}
      {error && <ErrorBanner message={error} />}
      {saved && (
        <SuccessBanner message={mine ? "Saved. The box picks it up within a minute." : "Saved."} />
      )}
      {mine && service.options.length > 0 && (
        <form
          className="ml-14 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save(true);
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {service.options.map((option) => (
              <Field
                key={option.key}
                label={option.label}
                hint={option.help ?? `Blank: ${option.default}`}
              >
                <TextField
                  kind="boxSetting"
                  value={options[option.key] ?? ""}
                  placeholder={option.default}
                  maxLength={200}
                  onChange={(e) => {
                    setSaved(false);
                    setOptions((o) => ({ ...o, [option.key]: e.target.value }));
                  }}
                />
              </Field>
            ))}
          </div>
          <Button size="sm" type="submit" disabled={busy}>
            Save options
          </Button>
        </form>
      )}
    </li>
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
    <div className="space-y-4">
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
          Running now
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
            <div key={i.name} className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-widest text-secondary-400">
                {i.role ? ROLE_LABELS[i.role].label : i.name}{" "}
                <span className="font-normal normal-case tracking-normal">
                  {i.role ? `${ROLE_LABELS[i.role].hint} · ${i.name}` : ""}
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
