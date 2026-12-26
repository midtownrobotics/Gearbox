// SPDX-License-Identifier: AGPL-3.0-only
import {
  Badge,
  Button,
  Card,
  ErrorBanner,
  Field,
  TextField,
  appOn,
  inputClass,
  tones,
} from "@g3/ui";
import { type FormEvent, useEffect, useState } from "react";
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

/** How each display is doing, asked of the box live. */
async function loadLive(boxId: string) {
  const res = await api.boxes[":id"].displays.status.$get({ param: { id: boxId } });
  if (!res.ok) throw new Error(await getErrorMessage(res));
  return res.json();
}

type Live = Awaited<ReturnType<typeof loadLive>>;
type LiveOutput = Live["outputs"][number];

/** How often the page asks the box while a change is on its way, and for how long. */
const WATCH_MS = 3000;
const WATCH_FOR_MS = 3 * 60_000;

const STATE_LABELS: Record<LiveOutput["state"], { label: string; colors: string }> = {
  showing: { label: "Showing", colors: tones.success },
  starting: { label: "Setting up", colors: tones.info },
  waiting: { label: "Waiting", colors: tones.warning },
  problem: { label: "Problem", colors: tones.danger },
};

export function BoxDisplays({ box }: { box: Box }) {
  const { data, error, reload } = useLoad(() => loadDisplays(box.id), [box.id]);
  const [live, setLive] = useState<Live | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  // After a save, the page keeps asking until the box has answered for every display.
  const [watchUntil, setWatchUntil] = useState(0);

  useEffect(() => {
    let canceled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function ask() {
      try {
        const answer = await loadLive(box.id);
        if (canceled) return;
        setLive(answer);
        setLiveError(null);
        const settled =
          data?.displays.every((d) => {
            const o = answer.outputs.find((x) => x.output === d.output);
            return o && o.screen === d.screen && o.state !== "starting";
          }) && answer.outputs.every((o) => data.displays.some((d) => d.output === o.output));
        if (!settled && Date.now() < watchUntil) timer = setTimeout(ask, WATCH_MS);
      } catch (err) {
        if (!canceled) setLiveError(err instanceof Error ? err.message : String(err));
      }
    }
    void ask();
    return () => {
      canceled = true;
      if (timer) clearTimeout(timer);
    };
  }, [box.id, data, watchUntil]);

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
      {liveError && <ErrorBanner message={liveError} />}
      {live && !live.connected && data?.displays.length ? (
        <p className="text-sm text-amber-800 mb-3">
          This box isn't connected, so it can't show your choices yet. It shows them once it
          connects.
        </p>
      ) : null}
      {live?.connected && !live.supported && data?.displays.length ? (
        <p className="text-sm text-amber-800 mb-3">
          This box's agent can't show screens yet. Update it on Boxes.
        </p>
      ) : null}
      {live?.note && live.mode !== "off" && (
        <p className="text-sm text-secondary-500 mb-3">{live.note}</p>
      )}
      {data?.reported && data.outputs.length > 0 && (
        <ul className="divide-y divide-line">
          {data.outputs.map((output) => (
            <DisplayRow
              key={output.output}
              box={box}
              output={output}
              listing={data}
              live={live?.connected && live.supported ? live.outputs : null}
              onChanged={() => {
                setWatchUntil(Date.now() + WATCH_FOR_MS);
                reload();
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
  live,
  onChanged,
}: {
  box: Box;
  output: Listing["outputs"][number];
  listing: Listing;
  /** What the box says about its displays, when it can say (connected, an agent that shows screens). */
  live: LiveOutput[] | null;
  onChanged: () => void;
}) {
  const current = listing.displays.find((d) => d.output === output.output);
  const [screen, setScreen] = useState(current?.screen ?? NOTHING);
  const [url, setUrl] = useState(current?.url ?? "");
  const [rotation, setRotation] = useState(current?.rotation ?? 0);
  const [touchscreen, setTouchscreen] = useState(current?.touchscreen ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    onChanged();
  }

  const change = () => setError(null);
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
                ? `${chosen.summary}${chosen.service ? ` Shows while ${chosen.service} runs on this box.` : ""}${chosen.signsIn ? " Signs itself in, and can only look. It stops if you're no longer an admin." : ""}`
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
          {screen !== NOTHING && !listing.desktop && (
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
          {screen !== NOTHING && !listing.desktop && touchscreens.length > 0 && (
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
        {screen !== NOTHING && listing.desktop && (
          <p className="text-sm text-secondary-500">
            This box has a desktop: the screen opens as a window there. Rotate the display or set up
            its touchscreen in the desktop's own display settings.
          </p>
        )}
        <Button size="sm" type="submit" disabled={busy}>
          Save
        </Button>
        {error && <ErrorBanner message={error} />}
        {current?.signedOut ? (
          <p className="flex flex-wrap items-center gap-2 text-sm text-red-700">
            <Badge colors={tones.danger}>Signed out</Badge>
            <span className="min-w-0">
              {current.signedOut.adminName ?? "The admin who chose its screen"} is no longer an
              admin, so it stopped showing its screen. Save it to sign it in again.
            </span>
          </p>
        ) : (
          <DisplayStatusLine current={current} live={live} output={output.output} />
        )}
      </form>
    </li>
  );
}

/**
 * What the box says about one display: showing, setting up, waiting or a problem, in words. Until
 * the box has the latest choice, it says the choice is on its way.
 */
function DisplayStatusLine({
  current,
  live,
  output,
}: {
  current: Listing["displays"][number] | undefined;
  live: LiveOutput[] | null;
  output: string;
}) {
  if (!live) return null;
  const now = live.find((o) => o.output === output);
  if (!current) {
    return now ? (
      <p className="text-sm text-secondary-500">Going back to the box's console.</p>
    ) : null;
  }
  const arrived = now && now.screen === current.screen && (!current.url || now.url === current.url);
  if (!arrived) {
    return (
      <p className="flex flex-wrap items-center gap-2 text-sm text-secondary-600">
        <Badge colors={tones.info}>Sending</Badge>
        Waiting for the box to answer.
      </p>
    );
  }
  const { label, colors } = STATE_LABELS[now.state];
  return (
    <p
      className={`flex flex-wrap items-center gap-2 text-sm ${now.state === "problem" ? "text-red-700" : "text-secondary-600"}`}
    >
      <Badge colors={colors}>{label}</Badge>
      {now.message && <span className="min-w-0">{now.message}</span>}
    </p>
  );
}
