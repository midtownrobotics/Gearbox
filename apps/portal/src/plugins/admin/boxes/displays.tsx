// SPDX-License-Identifier: AGPL-3.0-only
import {
  Badge,
  Button,
  Card,
  ErrorBanner,
  Field,
  SuccessBanner,
  TextField,
  appOn,
  inputClass,
  tones,
} from "@g3/ui";
import { type FormEvent, useState } from "react";
import type { Box } from "./boxes-page";
import { api, getErrorMessage, useLoad } from "./shared";

// What a box's displays show (docs/roadmap/edge.md, E.12): one screen per display, chosen here.
// Edge's GET/PUT/DELETE /boxes/:id/displays; the box picks it up when it's poked.

/** The display's console: no screen chosen. */
const NOTHING = "";

async function loadDisplays(boxId: string) {
  const res = await api.boxes[":id"].displays.$get({ param: { id: boxId } });
  if (!res.ok) throw new Error(await getErrorMessage(res));
  const listing = await res.json();
  // Only the screens of apps the team has on, like services (an external app's are listed only
  // while it's the team's).
  const apps = [
    ...new Set(
      listing.screens
        .map((s) => s.app as string)
        .filter((a) => a !== "edge" && !a.startsWith("external:")),
    ),
  ];
  const on = new Set(
    (await Promise.all(apps.map(async (app) => ((await appOn(app)) ? app : null)))).filter(
      (app): app is string => app !== null,
    ),
  );
  return {
    ...listing,
    screens: listing.screens.filter(
      (s) => s.app === "edge" || s.app.startsWith("external:") || on.has(s.app),
    ),
  };
}

type Listing = Awaited<ReturnType<typeof loadDisplays>>;

/** The box's displays, live: what it's showing and anything that went wrong. */
async function loadLive(boxId: string) {
  const res = await api.boxes[":id"].services.$get({ param: { id: boxId } });
  if (!res.ok) return null;
  return (await res.json()).displays;
}

export function BoxDisplays({ box }: { box: Box }) {
  const { data, error, reload } = useLoad(() => loadDisplays(box.id), [box.id]);
  const live = useLoad(
    async () => (box.connected ? loadLive(box.id) : null),
    [box.id, box.connected],
  );
  return (
    <Card title="Displays">
      {error && <ErrorBanner message={error} />}
      {!data && !error && <p className="text-sm text-secondary-400">Loading…</p>}
      {data && !data.reported && (
        <p className="text-sm text-secondary-500">
          This box hasn't said what displays it has. Update its agent to show screens on them.
        </p>
      )}
      {data?.reported && data.outputs.length === 0 && (
        <p className="text-sm text-secondary-500">This box has no display outputs.</p>
      )}
      {data?.reported && data.desktop && (
        <p className="text-sm text-secondary-500 mb-3">
          Someone's desktop is running on this box, so its displays show the desktop for now.
        </p>
      )}
      {live.data?.note && <p className="text-sm text-secondary-500 mb-3">{live.data.note}</p>}
      {live.data?.errors.map((e) => (
        <ErrorBanner key={e} message={e} />
      ))}
      {data?.reported && data.outputs.length > 0 && (
        <ul className="divide-y divide-line">
          {data.outputs.map((output) => (
            <DisplayRow
              key={output.output}
              box={box}
              output={output}
              listing={data}
              onChanged={() => {
                reload();
                live.reload();
              }}
            />
          ))}
        </ul>
      )}
      {data?.reported && data.outputs.length > 0 && (
        <p className="text-xs text-secondary-400 mt-3">
          A screen anyone near the display can see. A web address isn't signed in to Gearbox.
        </p>
      )}
    </Card>
  );
}

function DisplayRow({
  box,
  output,
  listing,
  onChanged,
}: {
  box: Box;
  output: Listing["outputs"][number];
  listing: Listing;
  onChanged: () => void;
}) {
  const current = listing.displays.find((d) => d.output === output.output);
  const [screen, setScreen] = useState(current?.screen ?? NOTHING);
  const [url, setUrl] = useState(current?.url ?? "");
  const [rotation, setRotation] = useState(current?.rotation ?? 0);
  const [touchscreen, setTouchscreen] = useState(current?.touchscreen ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const chosen = listing.screens.find((s) => s.id === screen);
  const param = { id: box.id, output: output.output };
  const touchscreens = [
    ...listing.touchscreens,
    ...(current?.touchscreen && !listing.touchscreens.includes(current.touchscreen)
      ? [current.touchscreen]
      : []),
  ];

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    const res =
      screen === NOTHING
        ? await api.boxes[":id"].displays[":output"].$delete({ param })
        : await api.boxes[":id"].displays[":output"].$put({
            param,
            json: {
              screen,
              url: chosen?.needsUrl ? url : null,
              rotation,
              touchscreen: touchscreen || null,
            },
          });
    setBusy(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    setSaved(true);
    onChanged();
  }

  const change = () => setSaved(false);
  return (
    <li className="py-4 first:pt-0 last:pb-0 space-y-3">
      <p className="flex flex-wrap items-center gap-2 font-medium text-secondary-900">
        <span className="min-w-0">{output.monitor ?? output.output}</span>
        {output.monitor && <span className="text-sm text-secondary-500">{output.output}</span>}
        {output.mode && <span className="text-sm text-secondary-400">{output.mode}</span>}
        <Badge colors={output.connected ? tones.success : tones.neutral}>
          {output.connected ? "Connected" : "Nothing plugged in"}
        </Badge>
      </p>
      <form className="space-y-3" onSubmit={(e) => void save(e)}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Shows"
            hint={
              chosen
                ? `${chosen.summary}${chosen.service ? ` Shows while ${chosen.service} runs on this box.` : ""}`
                : "The box's own console."
            }
          >
            <select
              className={`${inputClass} max-w-full`}
              value={screen}
              onChange={(e) => {
                change();
                setScreen(e.target.value);
              }}
            >
              <option value={NOTHING}>Nothing (the box's console)</option>
              {listing.screens.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.app === "edge" ? s.label : `${s.appName}: ${s.label}`}
                </option>
              ))}
            </select>
          </Field>
          {chosen?.needsUrl && (
            <Field label="Web address" hint="A website, or a page on your shop's network.">
              <TextField
                kind="url"
                type="url"
                value={url}
                placeholder="https://"
                maxLength={2000}
                required
                onChange={(e) => {
                  change();
                  setUrl(e.target.value);
                }}
              />
            </Field>
          )}
          {screen !== NOTHING && (
            <Field label="Rotation" hint="For a display mounted on its side or upside down.">
              <select
                className={inputClass}
                value={rotation}
                onChange={(e) => {
                  change();
                  setRotation(Number(e.target.value));
                }}
              >
                {[0, 90, 180, 270].map((r) => (
                  <option key={r} value={r}>
                    {r === 0 ? "None" : `${r}°`}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {screen !== NOTHING && touchscreens.length > 0 && (
            <Field
              label="Touchscreen"
              hint="The touchscreen people use on this display, if it has one."
            >
              <select
                className={`${inputClass} max-w-full`}
                value={touchscreen}
                onChange={(e) => {
                  change();
                  setTouchscreen(e.target.value);
                }}
              >
                <option value="">None</option>
                {touchscreens.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <Button size="sm" type="submit" disabled={busy}>
          Save
        </Button>
        {error && <ErrorBanner message={error} />}
        {saved && <SuccessBanner message="Saved. The box shows it within a minute." />}
      </form>
    </li>
  );
}
