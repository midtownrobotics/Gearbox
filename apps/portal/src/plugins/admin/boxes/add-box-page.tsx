// SPDX-License-Identifier: AGPL-3.0-only
import {
  Button,
  Card,
  ErrorBanner,
  Field,
  Page,
  SuccessBanner,
  TextField,
  buttonClass,
} from "@g3/ui";
import { type FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PairingCommands } from "./pairing";
import { api, getErrorMessage } from "./shared";

type Code = { id: number; code: string; expiresAt: number; name: string };
type Progress = "waiting" | "paired" | "connected" | "expired";

const POLL_MS = 3000;

/**
 * Adding a box: name it, run one command on it (it installs the agent and pairs), and this page
 * follows along until the box has connected.
 */
export function AddBoxPage() {
  const [name, setName] = useState("");
  const [code, setCode] = useState<Code | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function makeCode(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    const res = await api.boxes["pairing-codes"].$post({ json: { name: code?.name ?? name } });
    setBusy(false);
    if (!res.ok) return setError(await getErrorMessage(res));
    setCode(await res.json());
  }

  return (
    <Page
      title="Add a box"
      description="Install the agent on a box and pair it with your team."
      actions={
        <Link to="/admin/boxes" className={buttonClass("secondary")}>
          Back to Boxes
        </Link>
      }
    >
      {error && <ErrorBanner message={error} />}
      <Card title="1. Name it">
        {code ? (
          <p className="text-secondary-900">{code.name}</p>
        ) : (
          <form onSubmit={makeCode} className="space-y-4">
            <Field label="Name" hint="What the box is for, like Shop box or Laser.">
              <TextField
                kind="device"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Button type="submit" disabled={busy || !name.trim()}>
              Make a pairing code
            </Button>
          </form>
        )}
      </Card>
      {code && (
        <>
          <Card title="2. Run this on the box">
            <PairingCommands code={code.code} expiresAt={code.expiresAt} />
          </Card>
          <Card title="3. Wait for it to connect">
            <Follow code={code} onNewCode={() => void makeCode()} />
          </Card>
        </>
      )}
    </Page>
  );
}

/** Asks every few seconds whether the code was used, then whether its box has connected. */
function Follow({ code, onNewCode }: { code: Code; onNewCode: () => void }) {
  const [progress, setProgress] = useState<Progress>("waiting");

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    setProgress("waiting");
    async function check() {
      try {
        const res = await api.boxes["pairing-codes"][":id"].$get({
          param: { id: String(code.id) },
        });
        if (res.ok) {
          const status = await res.json();
          if (stopped) return;
          if (!status.used) {
            if (status.now >= status.expiresAt) return setProgress("expired");
          } else if (status.boxId) {
            const boxes = await api.boxes.$get();
            if (boxes.ok) {
              const box = (await boxes.json()).boxes.find((b) => b.id === status.boxId);
              if (stopped) return;
              if (box?.connected) return setProgress("connected");
            }
            setProgress("paired");
          }
        }
      } catch {}
      if (!stopped) timer = setTimeout(check, POLL_MS);
    }
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [code.id]);

  if (progress === "connected") {
    return (
      <div className="space-y-3">
        <SuccessBanner message={`${code.name} is paired and connected.`} />
        <Link to="/admin/boxes" className={buttonClass()}>
          See your boxes
        </Link>
      </div>
    );
  }
  if (progress === "expired") {
    return (
      <div className="space-y-3">
        <p className="text-sm text-secondary-700">The code expired before the box used it.</p>
        <Button onClick={onNewCode}>Make a new code</Button>
      </div>
    );
  }
  return (
    <p className="flex items-center gap-2 text-sm text-secondary-600">
      <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-amber-400" aria-hidden />
      {progress === "paired"
        ? "Paired. Waiting for the agent to start and connect…"
        : "Waiting for the box to use the code…"}
    </p>
  );
}
