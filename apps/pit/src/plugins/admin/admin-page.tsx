// SPDX-License-Identifier: AGPL-3.0-only
import {
  Button,
  Card,
  EdgeServices,
  ErrorBanner,
  Field,
  Loading,
  Page,
  type SafeTextKind,
  SuccessBanner,
  TextField,
  Toggle,
  useAppOn,
} from "@g3/ui";
import { useEffect, useState } from "react";
import { api } from "../../shared/api";
import { getErrorMessage } from "../../shared/api-error";
import { useAuth } from "../../shared/use-auth";

type Section = "event" | "monitor";

export function AdminPage() {
  const { user, loading: authLoading } = useAuth();

  const [eventKey, setEventKey] = useState("");
  const [nexusEventKey, setNexusEventKey] = useState("");
  const [iframeUrl, setIframeUrl] = useState("");
  const [teamNumber, setTeamNumber] = useState("");
  const [loading, setLoading] = useState(true);
  // Each card saves its own settings, like the box picker under them.
  const [saving, setSaving] = useState<Section | null>(null);
  const [banner, setBanner] = useState<{ section: Section; message: string } | null>(null);
  const [saved, setSaved] = useState<Section | null>(null);
  // The past event the Monitor can show instead, offered only in dev and staging.
  const [snapshot, setSnapshot] = useState<{
    available: boolean;
    on: boolean;
    name: string | null;
  } | null>(null);
  const [switching, setSwitching] = useState(false);

  const isAdmin = user?.isAdmin === true;
  // The team's edge boxes that run the Match log downloader, while it has Edge on.
  const edgeOn = useAppOn("edge");

  useEffect(() => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    api.admin.settings
      .$get()
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) {
          setEventKey(data.eventKey);
          setNexusEventKey(data.nexusEventKey);
          setIframeUrl(data.iframeUrl ?? "");
          setTeamNumber(data.teamNumber);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
    api.admin["event-snapshot"]
      .$get()
      .then((res) => (res.ok ? res.json() : null))
      .then(setSnapshot)
      .catch(() => {});
  }, [isAdmin]);

  async function handleSnapshot(on: boolean) {
    setSwitching(true);
    const res = await api.admin["event-snapshot"].$put({ json: { on } });
    setSwitching(false);
    if (!res.ok) {
      setBanner({ section: "monitor", message: await getErrorMessage(res as unknown as Response) });
      return;
    }
    setBanner(null);
    setSnapshot((prev) => (prev ? { ...prev, on } : prev));
  }

  async function handleSave(section: Section) {
    setSaving(section);
    setSaved(null);
    const res = await api.admin.settings.$patch({
      json:
        section === "event"
          ? { eventKey: eventKey.trim(), nexusEventKey: nexusEventKey.trim() }
          : { iframeUrl: iframeUrl.trim() },
    });
    setSaving(null);
    if (!res.ok) {
      setBanner({ section, message: await getErrorMessage(res as unknown as Response) });
      return;
    }
    setBanner(null);
    setSaved(section);
  }

  /** A card's Save, with what came of it. */
  const saveRow = (section: Section) => (
    <div className="space-y-3">
      {banner?.section === section && <ErrorBanner message={banner.message} />}
      {saved === section && <SuccessBanner message="Saved." />}
      <Button size="sm" onClick={() => void handleSave(section)} disabled={saving !== null}>
        {saving === section ? "Saving…" : "Save"}
      </Button>
    </div>
  );

  if (authLoading || loading) {
    return (
      <Page title="Admin" width="narrow">
        <Loading />
      </Page>
    );
  }

  if (!isAdmin) {
    return (
      <Page title="Admin" width="narrow">
        <p className="text-sm text-secondary-500">Only admins can change Pit's settings.</p>
      </Page>
    );
  }

  /** A setting's text box: typing in one takes the "Saved" away. */
  const setting = (
    value: string,
    onChange: (value: string) => void,
    placeholder: string,
    kind: SafeTextKind,
  ) => (
    <TextField
      kind={kind}
      placeholder={placeholder}
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
        setSaved(null);
      }}
      className="font-mono"
    />
  );

  return (
    <Page title="Admin" width="narrow">
      <Card title="Event" className="space-y-4">
        <p className="text-sm text-secondary-500">
          Team {teamNumber}. Nexus and TBA event keys can differ, especially in the offseason.
        </p>
        <Field label="TBA Event Key" hint="Year + event code. Used for rankings and matches.">
          {setting(eventKey, setEventKey, "e.g. 2026gacmp", "event")}
        </Field>
        <Field label="Nexus Event Key" hint="Leave blank to turn off Nexus data.">
          {setting(nexusEventKey, setNexusEventKey, "e.g. 2026gacmp", "event")}
        </Field>
        {saveRow("event")}
      </Card>

      <Card title="Monitor" className="space-y-4">
        <p className="text-sm text-secondary-500">Embed a feed or dashboard on the monitor page.</p>
        <Field
          label="Custom Monitor Feed URL (Optional)"
          hint="A page that allows embedding. Leave blank for none."
        >
          {setting(iframeUrl, setIframeUrl, "e.g. https://example.com/monitor", "url")}
        </Field>
        {snapshot?.available && (
          <Toggle
            label="Use event snapshot"
            description={`The Monitor shows ${snapshot.name}, halfway through qualifications, instead of your event. Switching it on starts its countdowns again. Not offered on the public site.`}
            checked={snapshot.on}
            disabled={switching}
            onChange={handleSnapshot}
          />
        )}
        {saveRow("monitor")}
      </Card>

      {edgeOn && <EdgeServices app="pit" />}
    </Page>
  );
}
