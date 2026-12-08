// SPDX-License-Identifier: AGPL-3.0-only
import {
  EXTERNAL_APP_SCOPES,
  type ExternalAppScope,
  externalAppOriginVia,
  pageTeamId,
} from "@g3/site-config";
import {
  Button,
  Card,
  ChannelPicker,
  ConfirmButton,
  Dialog,
  ErrorBanner,
  Field,
  Loading,
  SuccessBanner,
  TextField,
} from "@g3/ui";
import { type FormEvent, useEffect, useState } from "react";
import { type ExternalApp, type ExternalAppList, platform } from "../../lib/platform";

// A team's external apps (docs/roadmap/connections.md, C.5), on the Apps page: apps the team runs
// on its own server, which members open at <slug>-external-<team> and sign in to with ID. Adding
// one shows its client secret and gateway secret once; either can be replaced.

const OPEN_TO = {
  everyone: "Everyone on the team",
  mentors: "Mentors and admins",
  admins: "Admins only",
} as const;
type OpenTo = keyof typeof OPEN_TO;

const SCOPES = Object.entries(EXTERNAL_APP_SCOPES) as [ExternalAppScope, string][];

type Draft = {
  slug: string;
  name: string;
  summary: string;
  serverUrl: string;
  openTo: OpenTo;
  scopes: ExternalAppScope[];
  chatChannel: string | null;
};

const EMPTY: Draft = {
  slug: "",
  name: "",
  summary: "",
  serverUrl: "",
  openTo: "everyone",
  scopes: [],
  chatChannel: null,
};

/** Secrets to show once: right after the app is added or a secret is replaced. */
type Shown = { app: string; clientId?: string; clientSecret?: string; gatewaySecret?: string };

export function ExternalApps() {
  const [list, setList] = useState<ExternalAppList | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** The app being added (null slug) or changed, in the dialog. */
  const [editing, setEditing] = useState<{ slug: string | null; draft: Draft } | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);

  const load = () =>
    platform<ExternalAppList>("/team/external-apps")
      .then(setList)
      .catch((reason: Error) => setError(reason.message));
  // biome-ignore lint/correctness/useExhaustiveDependencies: loaded once
  useEffect(() => {
    load();
  }, []);

  async function act<T>(run: () => Promise<T>, done: (result: T) => void) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      done(await run());
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  function save(slug: string | null, draft: Draft) {
    type Saved = { app: ExternalApp; clientSecret?: string; gatewaySecret?: string };
    return act(
      () =>
        platform<Saved>(slug === null ? "/team/external-apps" : `/team/external-apps/${slug}`, {
          method: slug === null ? "POST" : "PUT",
          body: draft,
        }),
      (result) => {
        setEditing(null);
        if (result.clientSecret) {
          setShown({
            app: result.app.name,
            clientId: result.app.clientId ?? undefined,
            clientSecret: result.clientSecret,
            gatewaySecret: result.gatewaySecret,
          });
        } else setMessage(`${result.app.name} was saved.`);
      },
    );
  }

  function replace(app: ExternalApp, kind: "client" | "gateway") {
    return act(
      () =>
        platform<{ secret: string }>(`/team/external-apps/${app.slug}/secrets/${kind}`, {
          method: "POST",
        }),
      ({ secret }) =>
        setShown(
          kind === "client"
            ? { app: app.name, clientSecret: secret }
            : { app: app.name, gatewaySecret: secret },
        ),
    );
  }

  function remove(app: ExternalApp) {
    return act(
      () => platform(`/team/external-apps/${app.slug}`, { method: "DELETE" }),
      () => {
        setShown(null);
        setMessage(`${app.name} was removed.`);
      },
    );
  }

  return (
    <section className="mt-10 space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-secondary-900">External apps</h2>
          <p className="text-sm text-secondary-600">
            Apps your team runs on its own server. Members open them from the home page and sign in
            with their Gearbox account.
          </p>
          <p className="mt-2 text-sm font-medium text-amber-800">
            Early beta: every feature here may change, and none of it is documented yet.
          </p>
        </div>
        <Button
          size="sm"
          disabled={busy || list === null || list.apps.length >= list.max}
          onClick={() => setEditing({ slug: null, draft: EMPTY })}
        >
          Add an external app
        </Button>
      </div>
      {error && <ErrorBanner message={error} />}
      {message && <SuccessBanner message={message} />}
      {shown && list && (
        <Secrets shown={shown} issuer={list.issuer} onDone={() => setShown(null)} />
      )}
      {list === null && !error && <Loading />}
      {list?.apps.length === 0 && (
        <p className="text-sm text-secondary-500">Your team hasn't added one yet.</p>
      )}
      <ul className="space-y-3">
        {list?.apps.map((app) => (
          <li key={app.slug}>
            <Card className="space-y-3">
              <div className="min-w-0">
                <h3 className="font-semibold text-secondary-900">{app.name}</h3>
                {app.summary && <p className="text-sm text-secondary-600">{app.summary}</p>}
                {app.switchedOff && (
                  <p className="mt-1 text-sm text-red-700">
                    Gearbox switched this app off: {app.switchedOff.reason}. Members can't open it
                    or sign in to it, and its box services don't run. Only Gearbox can switch it
                    back on.
                  </p>
                )}
                <a
                  href={app.url}
                  className="block truncate text-sm text-primary-700 underline"
                  title={app.url}
                >
                  {app.url}
                </a>
              </div>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                <dt className="text-secondary-500">Server</dt>
                <dd className="truncate text-secondary-800" title={app.serverUrl}>
                  {app.serverUrl}
                </dd>
                <dt className="text-secondary-500">Open to</dt>
                <dd className="text-secondary-800">{OPEN_TO[app.openTo]}</dd>
                <dt className="text-secondary-500">Client ID</dt>
                <dd className="truncate font-mono text-secondary-800">{app.clientId ?? "—"}</dd>
                {app.scopes.length > 0 && (
                  <>
                    <dt className="text-secondary-500">May</dt>
                    <dd className="text-secondary-800">
                      {app.scopes.map((s) => EXTERNAL_APP_SCOPES[s]).join("; ")}
                    </dd>
                  </>
                )}
              </dl>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    setEditing({
                      slug: app.slug,
                      draft: {
                        slug: app.slug,
                        name: app.name,
                        summary: app.summary,
                        serverUrl: app.serverUrl,
                        openTo: app.openTo,
                        scopes: app.scopes,
                        chatChannel: app.chatChannel,
                      },
                    })
                  }
                >
                  Edit
                </Button>
                <ConfirmButton
                  size="sm"
                  label="New client secret"
                  question={`Make a new client secret for ${app.name}? The old one stops working, and members can't sign in to it until its server has the new one.`}
                  confirmLabel="Make a new one"
                  disabled={busy}
                  onConfirm={() => replace(app, "client")}
                />
                <ConfirmButton
                  size="sm"
                  label="New gateway secret"
                  question={`Make a new gateway secret for ${app.name}? The old one stops working at once.`}
                  confirmLabel="Make a new one"
                  disabled={busy}
                  onConfirm={() => replace(app, "gateway")}
                />
                <ConfirmButton
                  size="sm"
                  label="Remove"
                  question={`Remove ${app.name}? Nobody can open it or sign in to it, and what members allowed it is forgotten. This can't be undone.`}
                  disabled={busy}
                  onConfirm={() => remove(app)}
                />
              </div>
            </Card>
          </li>
        ))}
      </ul>
      {editing && (
        <AppForm
          adding={editing.slug === null}
          initial={editing.draft}
          busy={busy}
          error={error}
          onSave={(draft) => save(editing.slug, draft)}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

/** The secrets, shown once with what the app's server needs to sign members in. */
function Secrets({ shown, issuer, onDone }: { shown: Shown; issuer: string; onDone: () => void }) {
  const rows: [string, string | undefined][] = [
    ["Sign-in address (issuer)", issuer],
    ["Client ID", shown.clientId],
    ["Client secret", shown.clientSecret],
    ["Gateway secret", shown.gatewaySecret],
  ];
  return (
    <Card className="space-y-3 border-amber-300 bg-amber-50">
      <p className="text-sm font-semibold text-amber-900">
        Copy {shown.app}'s secrets to its server now. They won't be shown again.
      </p>
      <dl className="space-y-2 text-sm">
        {rows
          .filter((row): row is [string, string] => !!row[1])
          .map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-amber-900">{label}</dt>
              <dd className="flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded bg-surface px-2 py-1 font-mono text-xs text-secondary-900">
                  {value}
                </code>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => navigator.clipboard?.writeText(value)}
                >
                  Copy
                </Button>
              </dd>
            </div>
          ))}
      </dl>
      <Button size="sm" onClick={onDone}>
        I've copied them
      </Button>
    </Card>
  );
}

function AppForm({
  adding,
  initial,
  busy,
  error,
  onSave,
  onClose,
}: {
  adding: boolean;
  initial: Draft;
  busy: boolean;
  error: string;
  onSave: (draft: Draft) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));
  // The rest of the app's web address, after what's typed: "-external-1648.frcgearbox.com".
  const addressEnd = externalAppOriginVia(undefined, pageTeamId, "x").replace(/^https:\/\/x/, "");

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave(draft);
  }

  return (
    <Dialog title={adding ? "Add an external app" : `Edit ${initial.name}`} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        {error && <ErrorBanner message={error} />}
        <Field label="Name">
          <TextField
            kind="title"
            value={draft.name}
            maxLength={40}
            required
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        {adding && (
          <Field
            label="Web address"
            hint="Where members open the app. Lowercase letters, digits and hyphens, starting with a letter. It can't be changed later."
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1">
              <TextField
                kind="addressPart"
                className="min-w-0 flex-1 basis-32"
                value={draft.slug}
                maxLength={30}
                required
                placeholder="stats"
                onChange={(e) => set("slug", e.target.value.toLowerCase())}
              />
              <span className="break-all text-sm text-secondary-600">{addressEnd}</span>
            </div>
          </Field>
        )}
        <Field label="Summary" hint="Optional. Shown with its tile on the home page.">
          <TextField
            kind="note"
            value={draft.summary}
            maxLength={140}
            onChange={(e) => set("summary", e.target.value)}
          />
        </Field>
        <Field
          label="Server address"
          hint="The https address of your team's server. Members never see it."
        >
          <TextField
            kind="url"
            type="url"
            value={draft.serverUrl}
            required
            onChange={(e) => set("serverUrl", e.target.value)}
          />
        </Field>
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium text-secondary-700">Who can open it</legend>
          {(Object.entries(OPEN_TO) as [OpenTo, string][]).map(([value, label]) => (
            <label key={value} className="flex items-center gap-2 text-sm text-secondary-800">
              <input
                type="radio"
                name="open-to"
                checked={draft.openTo === value}
                onChange={() => set("openTo", value)}
              />
              {label}
            </label>
          ))}
        </fieldset>
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium text-secondary-700">What it may do</legend>
          <p className="text-xs text-secondary-500">
            Every app gets the name, team and role of a member who signs in, and their email if it
            asks. Members see this list before they first sign in.
          </p>
          {SCOPES.map(([scope, label]) => (
            <label key={scope} className="flex items-start gap-2 text-sm text-secondary-800">
              <input
                type="checkbox"
                className="mt-1"
                checked={draft.scopes.includes(scope)}
                onChange={(e) =>
                  set(
                    "scopes",
                    e.target.checked
                      ? [...draft.scopes, scope]
                      : draft.scopes.filter((s) => s !== scope),
                  )
                }
              />
              <span className="min-w-0">{label}</span>
            </label>
          ))}
        </fieldset>
        {draft.scopes.includes("chat:post") && (
          <div className="space-y-1">
            <label
              htmlFor="external-app-channel"
              className="text-sm font-medium text-secondary-700"
            >
              Channel it may post in
            </label>
            <ChannelPicker
              id="external-app-channel"
              value={draft.chatChannel}
              clearable={false}
              onChange={(channel) => set("chatChannel", channel)}
            />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            {adding ? "Add it" : "Save"}
          </Button>
          <Button variant="secondary" type="button" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
