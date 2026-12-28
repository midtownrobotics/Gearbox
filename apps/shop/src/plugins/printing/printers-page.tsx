// SPDX-License-Identifier: AGPL-3.0-only
import {
  Button,
  Card,
  ConfirmButton,
  EdgeServices,
  ErrorBanner,
  Field,
  Loading,
  Page,
  TextField,
  buttonClass,
  inputClass,
} from "@g3/ui";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../shared/api";
import { getErrorMessage } from "../../shared/api-error";
import { PrinterAlerts } from "./alerts";
import {
  type PrinterRow,
  type Printers,
  alertsFor,
  asResponse,
  loadPrinters,
  networkError,
  printerKey,
  printerStatus,
  useLoad,
} from "./shared";

// Shop's Printers page, for admins (docs/roadmap/edge.md, E.6: moved from Edge): which edge boxes
// run Shop's printing, and the printers on each.

type Discovered = {
  uri: string;
  info: string | null;
  makeAndModel: string | null;
  location: string | null;
  addedAs: string | null;
};

/** A CUPS queue name from a printer's description: "Brother HL-L2350DW series" → "Brother_HL-L2350DW_series". */
function queueName(text: string) {
  return (
    text
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "Printer"
  );
}

export function PrintersPage() {
  const { data, error, reload } = useLoad(loadPrinters, []);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    try {
      const res = asResponse(await fn());
      setActionError(res.ok ? null : await getErrorMessage(res));
    } catch (err) {
      setActionError(networkError(err));
    } finally {
      setBusy(null);
      reload();
    }
  }

  return (
    <Page
      title="Printers"
      description="Choose which edge boxes print for Shop, and set up the printers on each. Shop's print buttons use the default printer, whichever box it's on."
      actions={
        <Link to="/admin" className={buttonClass("secondary")}>
          Back to Admin
        </Link>
      }
    >
      <EdgeServices app="shop" />
      {actionError && <ErrorBanner message={actionError} />}
      {data?.unavailable.map((u) => (
        <ErrorBanner key={u.box} message={`${u.boxName}: ${u.error}`} />
      ))}
      {error ? (
        <ErrorBanner message={error} />
      ) : !data ? (
        <Loading />
      ) : (
        data.boxes.map((box) => {
          const printers = data.printers.filter((p) => p.box === box.id);
          return (
            <Card key={box.id} title={`Printers on ${box.name}`}>
              {printers.length === 0 ? (
                <p className="text-sm text-secondary-400">
                  {box.connected ? "No printers yet." : "This box isn't connected."}
                </p>
              ) : (
                <ul className="divide-y divide-secondary-100">
                  {printers.map((p) => (
                    <PrinterItem key={printerKey(p)} printer={p} busy={busy} act={act} />
                  ))}
                </ul>
              )}
            </Card>
          );
        })
      )}
      {data && data.boxes.length > 0 && <AddPrinter onAdded={reload} listing={data} />}
    </Page>
  );
}

function PrinterItem({
  printer: p,
  busy,
  act,
}: {
  printer: PrinterRow;
  busy: string | null;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
}) {
  const status = printerStatus(p);
  const alerts = alertsFor(p);
  const param = { param: { name: p.name }, query: { box: p.box } };
  const printerApi = api.print.printers[":name"];
  return (
    <li className="py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-secondary-900">{p.description ?? p.name}</span>
        {p.isDefault && (
          <span className="text-xs font-bold uppercase tracking-widest text-primary-500">
            Default
          </span>
        )}
        <span className="flex items-center gap-1.5 text-sm text-secondary-500">
          <span className={`w-2 h-2 rounded-full ${status.dot}`} aria-hidden />
          {status.label}
        </span>
      </div>
      <p className="text-xs text-secondary-400">
        {[p.makeAndModel, p.location, p.name].filter(Boolean).join(" · ")}
      </p>
      <PrinterAlerts alerts={alerts} />
      {p.stateMessage && (
        <p className="text-xs text-secondary-500">Printer says: {p.stateMessage}</p>
      )}
      {p.markers.length > 0 && (
        <div className="flex flex-wrap gap-4">
          {p.markers.map((m) => (
            <div key={m.name} className="flex items-center gap-2 text-xs text-secondary-500">
              <span>{m.name}</span>
              <div className="w-20 h-1.5 rounded-full bg-secondary-100">
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.max(0, m.level)}%`,
                    background: m.color?.startsWith("#") ? m.color : undefined,
                  }}
                />
              </div>
              <span>{m.level >= 0 ? `${m.level}%` : "?"}</span>
            </div>
          ))}
        </div>
      )}
      {
        <div className="flex flex-wrap gap-1">
          {!p.isDefault && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy !== null}
              onClick={() =>
                act(`default-${printerKey(p)}`, () =>
                  printerApi[":action{default|resume|test}"].$post({
                    param: { name: p.name, action: "default" },
                    query: { box: p.box },
                  }),
                )
              }
            >
              Make default
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null}
            onClick={() =>
              act(`test-${printerKey(p)}`, () =>
                printerApi[":action{default|resume|test}"].$post({
                  param: { name: p.name, action: "test" },
                  query: { box: p.box },
                }),
              )
            }
          >
            {busy === `test-${printerKey(p)}` ? "Sending…" : "Print test page"}
          </Button>
          {(p.state === "stopped" || !p.acceptingJobs) && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy !== null}
              onClick={() =>
                act(`resume-${printerKey(p)}`, () =>
                  printerApi[":action{default|resume|test}"].$post({
                    param: { name: p.name, action: "resume" },
                    query: { box: p.box },
                  }),
                )
              }
            >
              Resume
            </Button>
          )}
          <ConfirmButton
            size="sm"
            label="Remove"
            question={`Remove ${p.description ?? p.name} from ${p.boxName}?`}
            disabled={busy !== null}
            onConfirm={() => void act(`remove-${printerKey(p)}`, () => printerApi.$delete(param))}
          />
        </div>
      }
    </li>
  );
}

/** Admin: find printers on a box's network, or add one by address. */
function AddPrinter({ onAdded, listing }: { onAdded: () => void; listing: Printers }) {
  const [box, setBox] = useState(listing.boxes[0]?.id ?? "");
  const existing = listing.printers.filter((p) => p.box === box);
  const [found, setFound] = useState<Discovered[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState("");

  async function discover() {
    setSearching(true);
    setError(null);
    try {
      const res = await api.print.discover.$post({ query: { box } });
      if (res.ok) setFound((await res.json()).printers);
      else setError(await getErrorMessage(asResponse(res)));
    } catch (err) {
      setError(networkError(err));
    } finally {
      setSearching(false);
    }
  }

  async function add(uri: string, label: string) {
    setAdding(uri);
    setError(null);
    let res: Response;
    try {
      res = asResponse(
        await api.print.printers.$post(
          { query: { box } },
          {
            init: {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                name: queueName(label),
                uri,
                description: label,
                makeDefault: existing.length === 0,
              }),
            },
          },
        ),
      );
    } catch (err) {
      setError(networkError(err));
      return;
    } finally {
      setAdding(null);
    }
    if (!res.ok) {
      setError(await getErrorMessage(res));
      return;
    }
    setFound(
      (f) => f?.map((d) => (d.uri === uri ? { ...d, addedAs: queueName(label) } : d)) ?? null,
    );
    setAddress("");
    onAdded();
  }

  // Accepts an IP/hostname or a full ipp://, ipps://, or socket:// URI.
  const manualUri = address.includes("://")
    ? address.trim()
    : address.trim()
      ? `ipp://${address.trim()}/ipp/print`
      : "";

  return (
    <Card title="Add a printer">
      <div className="space-y-4">
        {listing.boxes.length > 1 && (
          <Field label="On box">
            <select
              className={`${inputClass} max-w-full`}
              value={box}
              onChange={(e) => {
                setBox(e.target.value);
                setFound(null);
              }}
            >
              {listing.boxes.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" onClick={discover} disabled={searching}>
            {searching ? "Searching the shop network…" : "Find printers"}
          </Button>
          <span className="text-sm text-secondary-500">
            Looks for printers on the shop network. Takes about 10 seconds.
          </span>
        </div>
        {found &&
          (found.length === 0 ? (
            <p className="text-sm text-secondary-400">
              No printers found. Check the printer is on and connected to the shop network, or add
              it by address below.
            </p>
          ) : (
            <ul className="divide-y divide-secondary-100 border border-secondary-200 rounded-lg">
              {found.map((d) => {
                const label = d.info ?? d.makeAndModel ?? d.uri;
                return (
                  <li key={d.uri} className="px-3 py-2 flex flex-wrap items-center gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-secondary-900 truncate">{label}</p>
                      <p className="text-xs text-secondary-400 truncate">
                        {d.uri.replace(/\?.*$/, "")}
                      </p>
                    </div>
                    {d.addedAs ? (
                      <span className="text-sm text-secondary-400">Added</span>
                    ) : (
                      <Button
                        size="sm"
                        disabled={adding !== null}
                        onClick={() => add(d.uri, label)}
                      >
                        {adding === d.uri ? "Setting up…" : "Add"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          ))}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (manualUri) void add(manualUri, address.trim());
          }}
        >
          <span className="text-sm text-secondary-600">Or by address:</span>
          <TextField
            typeable
            className="!w-64"
            value={address}
            placeholder="192.168.50.140 or ipp://…"
            onChange={(e) => setAddress(e.target.value)}
          />
          <Button variant="secondary" type="submit" disabled={!manualUri || adding !== null}>
            {adding === manualUri ? "Setting up…" : "Add"}
          </Button>
        </form>
        <p className="text-xs text-secondary-400">Setting up a printer can take up to a minute.</p>
        {error && <ErrorBanner message={error} />}
      </div>
    </Card>
  );
}
