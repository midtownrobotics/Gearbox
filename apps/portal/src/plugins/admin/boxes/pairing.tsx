// SPDX-License-Identifier: AGPL-3.0-only
import { appUrl } from "@g3/site-config";
import { Button } from "@g3/ui";
import { useState } from "react";
import { formatDateTime } from "./shared";

/** This team's Edge API, as the box reaches it (Edge's own address: boxes always connect there). */
const apiUrl = () => `${appUrl("edge")}/api`;

/** Installs the agent on a blank box and pairs it: one command, run on the box. */
export const installCommand = (code: string) =>
  `curl -fsSL ${apiUrl()}/agent/install/${code} | sudo bash`;

/** Pairs a box that already has the agent. */
export const pairCommand = (code: string) =>
  `sudo /opt/g3-edge/current/g3-edge-agent pair ${apiUrl()} ${code} && sudo systemctl restart g3-edge-agent`;

/** A command to copy, with a Copy button. */
export function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-start gap-2">
      <code className="block min-w-0 flex-1 break-all rounded-lg bg-inset p-3 text-sm">{text}</code>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          });
        }}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/** The two ways to use a pairing code on a box, and until when it works. */
export function PairingCommands({ code, expiresAt }: { code: string; expiresAt: number }) {
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-sm text-secondary-700">
          On the box, signed in with a user that can use <code>sudo</code>, run:
        </p>
        <Command text={installCommand(code)} />
        <p className="text-xs text-secondary-500">
          It installs the agent, pairs the box and starts it. The box needs Linux on a 64-bit ARM or
          x86 computer, and internet access.
        </p>
      </div>
      <details className="text-sm text-secondary-700">
        <summary className="cursor-pointer text-secondary-600">
          The agent is already installed?
        </summary>
        <div className="mt-2 space-y-2">
          <p>Pair it and restart it instead:</p>
          <Command text={pairCommand(code)} />
        </div>
      </details>
      <p className="text-xs text-secondary-500">
        Code <span className="font-mono">{code}</span> works once, until {formatDateTime(expiresAt)}
        .
      </p>
    </div>
  );
}
