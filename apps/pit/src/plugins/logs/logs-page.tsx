// SPDX-License-Identifier: AGPL-3.0-only
import {
  Badge,
  Button,
  Card,
  EdgeServices,
  ErrorBanner,
  Loading,
  Page,
  buttonClass,
  tones,
  useAppOn,
} from "@g3/ui";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { DownloaderStatusRows } from "../../shared/downloader-status";
import { advantageScopePage } from "../../shared/getters/advantagescope";
import {
  type BoxLog,
  type LogDownloader,
  fetchBoxLogs,
  fetchDownloaders,
  uploadAgain,
} from "../../shared/getters/downloaders";
import { MatchLogs } from "./match-logs";
import { ScopeAssets } from "./scope-assets";
import { TrimDialog } from "./trim-dialog";

// Logs: the robot's match logs, which the team's edge boxes running the Match log downloader
// copy off the robot and upload (docs/roadmap/pit-log-service.md). Admins choose the boxes here
// (Edge's picker); each box's card says what it's doing and lists the logs on it, to trim one
// that's too big or upload one again. A team with Edge off is told it needs it.

/** How often it asks again what the boxes are doing (they tell Pit every 10 s). */
const STATUS_POLL_MS = 10_000;
/** How often it reads a box's logs again. */
const BOX_LOGS_POLL_MS = 30_000;

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Whether a log needs someone: too big, a copy Pit didn't take, or deleted from Pit. */
const needsLook = (log: BoxLog) =>
  log.needsTrim || log.alreadySaved || (log.uploaded && !log.inPit) || log.uploading;

function LogState({ log }: { log: BoxLog }) {
  if (log.uploading) return <Badge colors={tones.info}>Uploading</Badge>;
  if (log.needsTrim) return <Badge colors={tones.warning}>Too big: trim it</Badge>;
  if (log.alreadySaved) return <Badge colors={tones.warning}>Pit has another copy</Badge>;
  if (log.uploaded && log.inPit) return <Badge colors={tones.success}>In Pit</Badge>;
  if (log.uploaded) return <Badge>Deleted from Pit</Badge>;
  return <Badge>Waiting to upload</Badge>;
}

function BoxLogs({ downloader, canManage }: { downloader: LogDownloader; canManage: boolean }) {
  const [logs, setLogs] = useState<BoxLog[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [trimming, setTrimming] = useState<BoxLog | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { boxId, connected } = downloader;

  const load = useCallback(async () => {
    try {
      setLogs((await fetchBoxLogs(boxId)).logs);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't reach the box.");
    }
  }, [boxId]);

  useEffect(() => {
    if (!connected) return;
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, BOX_LOGS_POLL_MS);
    return () => clearInterval(timer);
  }, [connected, load]);

  if (!connected) {
    return (
      <p className="text-sm text-secondary-600">
        The box is offline. Its logs show here when it's back.
      </p>
    );
  }
  if (error && !logs) return <ErrorBanner message={error} />;
  if (!logs) return <Loading />;
  if (logs.length === 0) return <p className="text-sm text-secondary-600">No logs on the box.</p>;

  const shown = all ? logs : logs.filter(needsLook);
  return (
    <div className="space-y-2">
      {error && <ErrorBanner message={error} />}
      {shown.length === 0 ? (
        <p className="text-sm text-secondary-600">Every log on the box is in Pit.</p>
      ) : (
        <ul className="divide-y divide-secondary-200">
          {shown.map((log) => (
            <li key={log.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-secondary-900">
                  {log.name} <span className="font-normal text-secondary-500">· {log.event}</span>
                </p>
                <p className="text-xs text-secondary-500">
                  {mb(log.sizeBytes)}
                  {log.trimmed && log.uploadSize !== null && `, trimmed to ${mb(log.uploadSize)}`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <LogState log={log} />
                {canManage && !log.uploading && (
                  <Button size="sm" variant="secondary" onClick={() => setTrimming(log)}>
                    Trim
                  </Button>
                )}
                {canManage &&
                  !log.uploading &&
                  (log.alreadySaved || (log.uploaded && !log.inPit)) && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy === log.id}
                      onClick={async () => {
                        setBusy(log.id);
                        try {
                          await uploadAgain(boxId, log.id);
                          await load();
                        } catch (err) {
                          setError(err instanceof Error ? err.message : "Couldn't reach the box.");
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      Upload again
                    </Button>
                  )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Button size="sm" variant="secondary" onClick={() => setAll(!all)}>
        {all ? "Show only logs to look at" : `Show all ${logs.length} logs on the box`}
      </Button>
      {trimming && (
        <TrimDialog
          boxId={boxId}
          log={trimming}
          onClose={() => setTrimming(null)}
          onSaved={() => {
            setTrimming(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function Downloaders() {
  const [data, setData] = useState<{ downloaders: LogDownloader[]; canManage: boolean } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchDownloaders());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  if (failed && !data) {
    return (
      <ErrorBanner message="Couldn't load the log downloaders. Check your connection and try again." />
    );
  }
  if (!data) return <Loading />;
  if (data.downloaders.length === 0) {
    return (
      <Card title="Log downloader">
        <p className="text-sm text-secondary-600">
          Match logs come from an edge box in the pit, which copies them off the robot when it joins
          the robot's network. A team admin chooses the box on this page.
        </p>
      </Card>
    );
  }
  return (
    <>
      {data.downloaders.map((d) => (
        <Card key={d.boxId} title={d.name}>
          <div className="space-y-4">
            <DownloaderStatusRows downloader={d} />
            <BoxLogs downloader={d} canManage={data.canManage} />
          </div>
        </Card>
      ))}
    </>
  );
}

export function LogsPage() {
  const edgeOn = useAppOn("edge");
  return (
    <Page
      title="Logs"
      description="The robot's match logs."
      width="narrow"
      actions={
        <Link className={buttonClass("primary", "sm")} to={advantageScopePage()}>
          Open AdvantageScope
        </Link>
      }
    >
      <p className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
        Logs is in beta and isn't fully set up yet: things may change, and logs here may not be
        kept.
      </p>
      {edgeOn === false ? (
        <Card title="Match logs need an edge box">
          <p className="text-sm text-secondary-600">
            An edge box in the pit copies match logs off the robot and uploads them here. Your team
            needs edge boxes turned on first: a team admin turns them on on Integrations.
          </p>
        </Card>
      ) : (
        <>
          {edgeOn && <EdgeServices app="pit" />}
          <Downloaders />
        </>
      )}
      <MatchLogs />
      <ScopeAssets />
    </Page>
  );
}
