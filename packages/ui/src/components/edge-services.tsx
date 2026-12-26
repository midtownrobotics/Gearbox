// SPDX-License-Identifier: AGPL-3.0-only
import { type AppName, apiPath, appUrl } from "@g3/site-config";
import { useEffect, useState } from "react";
import { redirectToSignIn } from "../sign-in";
import { Badge, tones } from "./badge";
import { Button } from "./button";
import { Card } from "./card";
import { Field } from "./field";
import { ErrorBanner, Loading, SuccessBanner } from "./messages";
import { TextField } from "./text-field";

// Choosing which of the team's edge boxes run an app's services (docs/roadmap/edge.md, E.5), for an
// app's Admin page: `<EdgeServices app="shop" />`. It lists the app's services (from its manifest),
// the team's boxes, what each box seems to lack for a service, and the service's options on each
// chosen box, from Edge's API through the gateway (/api/~edge/services; admins only). Saving tells
// the boxes, which start or stop the service within seconds.

type Need = "two network ports" | "two network links" | "cups" | "gpio" | "audio";

type Service = {
  id: string;
  label: string;
  summary: string;
  boxes: "one" | "many";
  needs: Need[];
  options: { key: string; label: string; help: string | null; default: string }[];
  assigned: { boxId: string; options: Record<string, string> }[];
  missing: Record<string, Need[] | null>;
};

type Listing = { boxes: { id: string; name: string; connected: boolean }[]; services: Service[] };

const NEED_LABELS: Record<Need, string> = {
  "two network ports": "two wired network ports",
  "two network links": "two network connections (wired or wifi)",
  cups: "printing (CUPS)",
  gpio: "GPIO",
  audio: "a sound output",
};

async function load(app: AppName): Promise<Listing> {
  const res = await fetch(`${apiPath("edge")}/services?app=${app}`, { credentials: "include" });
  if (res.status === 401) redirectToSignIn();
  // Only admins choose boxes: on a page mentors can open too, it shows nothing for them.
  if (res.status === 403) return { boxes: [], services: [] };
  const body = (await res.json().catch(() => ({}))) as Listing & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Couldn't load the services (HTTP ${res.status}).`);
  return body;
}

export function EdgeServices({ app }: { app: AppName }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    load(app).then(setListing, (err: Error) => setError(err.message));
  }, [app]);

  if (error) return <ErrorBanner message={error} />;
  if (!listing) return <Loading />;
  if (listing.services.length === 0) return null;
  if (listing.boxes.length === 0) {
    return (
      <Card title="Edge boxes">
        <p className="text-sm text-secondary-600">
          Your team has no edge boxes yet.{" "}
          <a className="text-primary-700 underline" href={`${appUrl("portal")}/admin/boxes/add`}>
            Add one on your home's Boxes page
          </a>
          , then choose it here.
        </p>
      </Card>
    );
  }
  return (
    <div className="space-y-5">
      {listing.services.map((service) => (
        <ServiceCard key={service.id} service={service} boxes={listing.boxes} />
      ))}
    </div>
  );
}

function ServiceCard({ service, boxes }: { service: Service; boxes: Listing["boxes"] }) {
  const initial = Object.fromEntries(service.assigned.map((a) => [a.boxId, a.options]));
  const [chosen, setChosen] = useState<Record<string, Record<string, string>>>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const one = service.boxes === "one";

  function toggle(boxId: string) {
    setSaved(false);
    setChosen((current) => {
      if (one) return current[boxId] ? {} : { [boxId]: current[boxId] ?? {} };
      const next = { ...current };
      if (next[boxId]) delete next[boxId];
      else next[boxId] = {};
      return next;
    });
  }

  function setOption(boxId: string, key: string, value: string) {
    setSaved(false);
    setChosen((current) => ({ ...current, [boxId]: { ...current[boxId], [key]: value } }));
  }

  async function save() {
    setBusy(true);
    setError(null);
    const res = await fetch(`${apiPath("edge")}/services/${encodeURIComponent(service.id)}`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boxIds: Object.keys(chosen), options: chosen }),
    });
    setBusy(false);
    if (res.status === 401) return redirectToSignIn();
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return setError(body.error ?? `Couldn't save (HTTP ${res.status}).`);
    }
    setSaved(true);
  }

  const inputName = `edge-service-${service.id}`;
  return (
    <Card title={service.label}>
      <div className="space-y-4">
        <p className="text-sm text-secondary-600">{service.summary}</p>
        {error && <ErrorBanner message={error} />}
        {saved && (
          <SuccessBanner
            message={
              Object.keys(chosen).length
                ? "Saved. The box starts it within a minute."
                : "Saved. It's off on every box."
            }
          />
        )}
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-secondary-800 mb-1">
            {one ? "Runs on" : "Runs on (any number of boxes)"}
          </legend>
          {one && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name={inputName}
                checked={Object.keys(chosen).length === 0}
                onChange={() => {
                  setSaved(false);
                  setChosen({});
                }}
              />
              No box
            </label>
          )}
          {boxes.map((box) => {
            const missing = service.missing[box.id];
            const selected = Boolean(chosen[box.id]);
            return (
              <div key={box.id} className="space-y-2">
                <label className="flex flex-wrap items-center gap-2 text-sm">
                  <input
                    type={one ? "radio" : "checkbox"}
                    name={inputName}
                    checked={selected}
                    onChange={() => toggle(box.id)}
                  />
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${box.connected ? "bg-emerald-500" : "bg-secondary-300"}`}
                    aria-hidden
                  />
                  <span className="min-w-0 text-secondary-900">{box.name}</span>
                  {missing && missing.length > 0 && (
                    <Badge colors={tones.warning}>
                      May not have {missing.map((n) => NEED_LABELS[n]).join(", ")}
                    </Badge>
                  )}
                  {missing === null && service.needs.length > 0 && (
                    <span className="text-xs text-secondary-400">Hasn't said what it has</span>
                  )}
                </label>
                {selected && service.options.length > 0 && (
                  <div className="ml-6 grid gap-3 sm:grid-cols-2">
                    {service.options.map((option) => (
                      <Field
                        key={option.key}
                        label={option.label}
                        hint={option.help ?? `Blank: ${option.default}`}
                      >
                        <TextField
                          kind="boxSetting"
                          value={chosen[box.id]?.[option.key] ?? ""}
                          placeholder={option.default}
                          maxLength={200}
                          onChange={(e) => setOption(box.id, option.key, e.target.value)}
                        />
                      </Field>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </fieldset>
        <Button size="sm" onClick={() => void save()} disabled={busy}>
          Save
        </Button>
      </div>
    </Card>
  );
}
