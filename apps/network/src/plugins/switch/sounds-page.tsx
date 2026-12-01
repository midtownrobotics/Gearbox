// SPDX-License-Identifier: AGPL-3.0-only
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Button,
  Card,
  ConfirmButton,
  ErrorBanner,
  Loading,
  Page,
  Stat,
  TextField,
  inputClass,
} from "@g3/ui";
import type { SwitchClipSettings } from "@g3/worker-network/switch-types";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuthUser } from "../../shared/auth";
import { formatDateTime } from "../../shared/format";
import { useLoad } from "../../shared/use-load";
import { soundRequest as request } from "./sound-api";
import { SoundReviewQueue } from "./submissions-page";

async function loadState() {
  return request("/state") as Promise<{
    input: "gpio" | "placeholder";
    gpio: string | null;
    audioDevice: string;
    grounded: boolean;
    triggerCount: number;
    lastTriggeredAt: number | null;
    lastSound: string | null;
    lastError: string | null;
    soundSettings: Record<string, SwitchClipSettings>;
    volumePercent: number;
    delaySeconds: number;
    selectedSounds: string[];
    sounds: { name: string; size: number }[];
  }>;
}

function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function DoorSoundsPage() {
  const user = useAuthUser();
  if (!user.isAdmin && !user.isMentor)
    return (
      <Page title="Door Sounds">
        <p className="text-sm text-secondary-600">
          Door Sounds is available to admins and mentors.
        </p>
        <Link className="text-primary-600 underline" to="/sound-requests">
          Suggest a sound for admin approval
        </Link>
      </Page>
    );
  return <ManageDoorSoundsPage />;
}

function ManageDoorSoundsPage() {
  const user = useAuthUser();
  const state = useLoad(loadState, []);
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function act(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key);
    setActionError(null);
    setMessage(null);
    try {
      await action();
      setMessage(success);
      state.reload();
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function upload() {
    if (!file) return;
    const uploaded = await act(
      "upload",
      () =>
        request(`/sounds?name=${encodeURIComponent(file.name)}`, {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: file,
        }),
      `Uploaded ${file.name}.`,
    );
    if (!uploaded) return;
    setFile(null);
    if (fileInput.current) fileInput.current.value = "";
  }

  if (state.error) {
    return (
      <Page title="Door Sounds">
        <ErrorBanner message={state.error} />
      </Page>
    );
  }
  if (!state.data) {
    return (
      <Page title="Door Sounds">
        <Loading />
      </Page>
    );
  }

  const data = state.data;
  return (
    <Page
      title="Door Sounds"
      actions={
        user.isAdmin && (
          <Button
            variant="secondary"
            disabled={busy !== null}
            onClick={() =>
              void act("stop", () => request("/stop", { method: "POST" }), "Stopped the sound.")
            }
          >
            Stop sound
          </Button>
        )
      }
    >
      {actionError && <ErrorBanner message={actionError} />}
      {message && (
        <p className="break-words rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
          {message}
        </p>
      )}

      {user.isAdmin && <SoundReviewQueue onApproved={state.reload} />}
      <PlaybackSettings
        key={JSON.stringify([
          data.delaySeconds,
          data.selectedSounds,
          data.sounds,
          data.soundSettings,
          data.volumePercent,
        ])}
        initial={data}
        busy={busy !== null}
        rename={(name, newName, settings) =>
          act(
            "rename",
            async () => {
              await request("/settings", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(settings),
              });
              await request(`/sounds/${encodeURIComponent(name)}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: newName }),
              });
            },
            `Renamed ${name} to ${newName}.`,
          )
        }
        save={(settings) =>
          act(
            "settings",
            () =>
              request("/settings", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(settings),
              }),
            "Saved settings. Playback starts on the next door opening.",
          )
        }
      />
      <details className="mx-auto w-full max-w-3xl rounded-xl border border-secondary-200 bg-surface px-4 py-2">
        <summary className="cursor-pointer py-1 text-sm font-medium text-secondary-600">
          Door status
        </summary>
        <Card title="Door switch">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-secondary-500">
              Selected clips play in order with their own delays and volumes. Closing the door cuts
              off the clip or cancels the delay.
            </p>
            <Button variant="secondary" onClick={state.reload}>
              Refresh status
            </Button>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Stat label="Door" value={data.grounded ? "Closed" : "Open"} />
            <Stat label="Openings" value={data.triggerCount} />
            <Stat
              label="Last opened"
              value={data.lastTriggeredAt ? formatDateTime(data.lastTriggeredAt) : "Never"}
            />
          </div>
          <dl className="mt-5 grid gap-4 border-t border-secondary-100 pt-4 sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-xs font-bold uppercase tracking-widest text-secondary-400">
                Input
              </dt>
              <dd className="mt-1 break-words text-sm text-secondary-900">
                {data.input === "gpio" ? (data.gpio ?? "GPIO") : "Mock input"}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs font-bold uppercase tracking-widest text-secondary-400">
                Audio output
              </dt>
              <dd className="mt-1 break-all font-mono text-sm text-secondary-900">
                {data.audioDevice}
              </dd>
            </div>
            {data.lastSound && (
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs font-bold uppercase tracking-widest text-secondary-400">
                  Last sound
                </dt>
                <dd className="mt-1 break-all text-sm text-secondary-900">
                  {data.lastSound.split(/[\\/]/).pop()}
                </dd>
              </div>
            )}
          </dl>
          {data.lastError && (
            <div className="mt-4 break-words">
              <ErrorBanner message={data.lastError} />
            </div>
          )}
        </Card>
      </details>
      {user.isAdmin && (
        <details className="mx-auto w-full max-w-3xl rounded-xl border border-secondary-200 bg-surface px-4 py-2">
          <summary className="cursor-pointer py-1 text-sm font-medium text-secondary-600">
            Upload and manage sound files
          </summary>
          <div className="mt-2 space-y-3">
            <Card title="Upload a sound" className="mx-auto w-full max-w-3xl">
              <p className="mb-2 text-xs text-secondary-500">
                Upload a WAV file up to 10 MB. Select it in playback settings to include it.
              </p>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <input
                  ref={fileInput}
                  type="file"
                  accept=".wav,audio/wav,audio/x-wav"
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                  className={`${inputClass} min-w-0 flex-1`}
                />
                <Button disabled={!file || busy !== null} onClick={() => void upload()}>
                  {busy === "upload" ? "Uploading…" : "Upload sound"}
                </Button>
              </div>
            </Card>

            <Card title="Sounds on the Orange Pi" className="mx-auto w-full max-w-3xl">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-secondary-500">
                  One sound plays at a time: a test or door opening replaces the one playing.
                </p>
                <Button
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(
                      "stop",
                      () => request("/stop", { method: "POST" }),
                      "Stopped the sound.",
                    )
                  }
                >
                  {busy === "stop" ? "Stopping…" : "Stop sound"}
                </Button>
              </div>
              {data.sounds.length === 0 ? (
                <p className="text-sm text-secondary-500">No uploaded sounds yet.</p>
              ) : (
                <div className="divide-y divide-secondary-100">
                  {data.sounds.map((sound) => (
                    <div
                      key={sound.name}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="break-all font-medium text-secondary-900">{sound.name}</p>
                        <p className="text-xs text-secondary-500">{bytes(sound.size)}</p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            void act(
                              `test-${sound.name}`,
                              () =>
                                request(`/sounds/${encodeURIComponent(sound.name)}/test`, {
                                  method: "POST",
                                }),
                              `Playing ${sound.name} on the box.`,
                            )
                          }
                        >
                          {busy === `test-${sound.name}` ? "Playing…" : "Test on Orange Pi"}
                        </Button>
                        <ConfirmButton
                          label={busy === `delete-${sound.name}` ? "Deleting…" : "Delete"}
                          confirmLabel="Delete"
                          question={`Delete ${sound.name} from the box?`}
                          disabled={busy !== null}
                          onConfirm={() =>
                            void act(
                              `delete-${sound.name}`,
                              () =>
                                request(`/sounds/${encodeURIComponent(sound.name)}`, {
                                  method: "DELETE",
                                }),
                              `Deleted ${sound.name}.`,
                            )
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </details>
      )}
    </Page>
  );
}

type PlaybackSettingsValue = {
  selectedSounds: string[];
  soundSettings: Record<string, SwitchClipSettings>;
};
type ClipDraft = {
  delaySeconds: string;
  volumePercent: string;
};

function PlaybackSettings({
  initial,
  busy,
  save,
  rename,
}: {
  initial: PlaybackSettingsValue & SwitchClipSettings & { sounds: { name: string }[] };
  busy: boolean;
  save(settings: PlaybackSettingsValue): Promise<boolean>;
  rename(name: string, newName: string, settings: PlaybackSettingsValue): Promise<boolean>;
}) {
  const [selected, setSelected] = useState(initial.selectedSounds);
  const [clips, setClips] = useState<Record<string, ClipDraft>>(() =>
    Object.fromEntries(
      initial.sounds.map(({ name }) => {
        const clip = initial.soundSettings[name] ?? initial;
        return [
          name,
          {
            delaySeconds: String(clip.delaySeconds),
            volumePercent: String(clip.volumePercent),
          },
        ];
      }),
    ),
  );
  const names = [
    ...selected,
    ...initial.sounds.map((sound) => sound.name).filter((name) => !selected.includes(name)),
  ];
  function update(name: string, patch: Partial<ClipDraft>) {
    setClips((current) => ({ ...current, [name]: { ...current[name], ...patch } }));
  }
  function values(): PlaybackSettingsValue {
    return {
      selectedSounds: selected,
      soundSettings: Object.fromEntries(
        Object.entries(clips).map(([name, clip]) => [
          name,
          {
            delaySeconds: Number(clip.delaySeconds),
            volumePercent: Number(clip.volumePercent),
          },
        ]),
      ),
    };
  }
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <Card title="Playback settings" className="mx-auto w-full max-w-3xl">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save(values());
        }}
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[({ transform }) => ({ ...transform, x: 0 })]}
          onDragEnd={({ active, over }) => {
            if (busy || !over || active.id === over.id) return;
            setSelected((current) => {
              const from = current.indexOf(String(active.id));
              const to = current.indexOf(String(over.id));
              return from < 0 || to < 0 ? current : arrayMove(current, from, to);
            });
          }}
        >
          <SortableContext items={selected} strategy={verticalListSortingStrategy}>
            <div className="mb-4 space-y-4">
              {names.map((name) => {
                const index = selected.indexOf(name);
                const clip = clips[name];
                if (!clip) return null;
                return (
                  <SortableClip key={name} name={name} disabled={busy || index < 0}>
                    {(handle) => (
                      <fieldset disabled={busy} aria-label={name} className="min-w-0">
                        <div className="flex items-center gap-3 rounded-t-lg border-b border-secondary-200 bg-secondary-50 px-3 py-2">
                          {index >= 0 && handle}
                          <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-sm font-medium">
                            <input
                              type="checkbox"
                              className="h-4 w-4 shrink-0"
                              checked={index >= 0}
                              onChange={(event) =>
                                setSelected(
                                  event.target.checked
                                    ? [...selected, name]
                                    : selected.filter((sound) => sound !== name),
                                )
                              }
                            />
                            <span className="truncate">{name}</span>
                          </label>
                          {index >= 0 && (
                            <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-xs font-semibold tabular-nums text-secondary-500">
                              {index + 1}
                            </span>
                          )}
                        </div>
                        <ClipRename
                          name={name}
                          busy={busy}
                          rename={(newName) => rename(name, newName, values())}
                        />
                        {index >= 0 && (
                          <div className="space-y-1 px-4 py-3">
                            <CompactSlider
                              label="Pause before this clip"
                              unit="s"
                              value={clip.delaySeconds}
                              max={10}
                              limit={3600}
                              step={0.1}
                              onChange={(value) => update(name, { delaySeconds: value })}
                            />
                            <CompactSlider
                              label="Clip volume"
                              unit="%"
                              value={clip.volumePercent}
                              max={100}
                              step={0.1}
                              onChange={(value) => update(name, { volumePercent: value })}
                            />
                          </div>
                        )}
                      </fieldset>
                    )}
                  </SortableClip>
                );
              })}
            </div>
          </SortableContext>
        </DndContext>
        <details className="mb-2 text-xs text-secondary-500">
          <summary className="cursor-pointer py-1">How playback works</summary>
          <p className="py-1">
            Each clip waits its pause before playing, including repeats. One selected clip repeats
            alone. No selections means silence. Each clip always uses its own volume. Tests use the
            saved clip volume immediately. 0% is silent; 100% keeps the original level. Volume
            control requires uncompressed PCM or floating-point WAVs; recordings can differ in
            loudness. Saving stops playback until the next opening. Drag with a finger or mouse;
            keyboard users can focus the grip, press Space, use arrow keys, then press Space to drop
            or Escape to cancel.
          </p>
        </details>
        <Button type="submit" disabled={busy} className="w-full sm:w-auto">
          Save playback settings
        </Button>
      </form>
    </Card>
  );
}

function CompactSlider({
  label,
  unit,
  value,
  max,
  limit = max,
  step,
  onChange,
}: {
  label: string;
  unit: string;
  value: string;
  max: number;
  limit?: number;
  step: number;
  onChange(value: string): void;
}) {
  return (
    <div className="flex min-h-10 min-w-0 items-center gap-2 text-sm text-secondary-700">
      <div className="w-28 shrink-0 text-xs font-medium leading-snug sm:w-40">{label}</div>
      <input
        aria-label={label}
        className="h-10 min-w-0 flex-1 cursor-pointer accent-primary-600 disabled:cursor-default disabled:opacity-35"
        type="range"
        min="0"
        max={Math.max(max, Number(value) || 0)}
        step={step}
        value={value || "0"}
        onChange={(event) => onChange(event.target.value)}
      />
      <label className="flex w-16 shrink-0 items-center justify-end gap-1 tabular-nums">
        <input
          aria-label={`${label} exact value`}
          className="h-8 w-12 rounded border border-secondary-200 bg-secondary-50 px-1 text-right text-sm tabular-nums outline-none focus:ring-2 focus:ring-primary-500 disabled:bg-transparent [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          type="number"
          inputMode="decimal"
          min="0"
          max={limit}
          step={step}
          required
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <span className="w-3 text-secondary-400">{unit}</span>
      </label>
    </div>
  );
}

function SortableClip({
  name,
  disabled,
  children,
}: {
  name: string;
  disabled: boolean;
  children(handle: ReactNode): ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: name, disabled });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`min-w-0 rounded-lg border bg-surface ${isDragging ? "relative z-10 border-primary-400 shadow-lg ring-1 ring-primary-200" : "border-secondary-300 shadow-sm"}`}
    >
      {children(
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          disabled={disabled}
          aria-label={`Reorder ${name}`}
          title="Drag to reorder, or press Space and use arrow keys"
          className="flex h-12 w-11 shrink-0 touch-none items-center justify-center rounded-lg border border-secondary-300 bg-surface text-secondary-500 shadow-sm hover:bg-secondary-100 hover:text-secondary-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500 active:cursor-grabbing disabled:opacity-30 cursor-grab"
        >
          <svg viewBox="0 0 10 16" width="16" height="24" fill="currentColor" aria-hidden="true">
            {[3, 8, 13].map((y) => (
              <g key={y}>
                <circle cx="2.5" cy={y} r="1.5" />
                <circle cx="7.5" cy={y} r="1.5" />
              </g>
            ))}
          </svg>
        </button>,
      )}
    </div>
  );
}

function ClipRename({
  name,
  busy,
  rename,
}: { name: string; busy: boolean; rename(newName: string): Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name.replace(/\.wav$/i, ""));
  async function submit() {
    const trimmed = draft.trim();
    const newName = /\.wav$/i.test(trimmed) ? trimmed : `${trimmed}.wav`;
    if (await rename(newName)) setEditing(false);
  }
  return (
    <div className="px-3 pt-1">
      {editing ? (
        <div className="flex flex-wrap items-center gap-2 py-1">
          <label className="min-w-0 flex-1 text-xs text-secondary-500">
            Clip name
            <TextField
              className="mt-1 w-full"
              aria-label={`New name for ${name}`}
              value={draft}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (event.currentTarget.form?.reportValidity()) void submit();
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setEditing(false);
                }
              }}
            />
          </label>
          <Button
            type="button"
            disabled={busy || !draft.trim()}
            onClick={(event) => {
              if (event.currentTarget.form?.reportValidity()) void submit();
            }}
          >
            Save name
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => setEditing(false)}
          >
            Cancel
          </Button>
          <p className="w-full text-xs text-secondary-500">
            The .wav extension is kept automatically.
          </p>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy}
          aria-label={`Rename ${name}`}
          className="rounded px-1 py-1 text-xs font-medium text-primary-600 hover:bg-secondary-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500 disabled:opacity-50"
          onClick={() => {
            setDraft(name.replace(/\.wav$/i, ""));
            setEditing(true);
          }}
        >
          Rename clip
        </button>
      )}
    </div>
  );
}
