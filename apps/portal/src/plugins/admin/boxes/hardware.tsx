// SPDX-License-Identifier: AGPL-3.0-only
import { Badge, ErrorBanner, tones } from "@g3/ui";
import { api, getErrorMessage } from "./shared";
import { formatBytes, formatDateTime } from "./shared";
import { useLoad } from "./shared";

type Hardware = {
  arch?: string;
  model?: string | null;
  os?: string | null;
  kernel?: string | null;
  cpus?: number;
  memoryBytes?: number;
  network?: { name: string; mac: string | null; up: boolean; wireless: boolean }[];
  gpioChips?: number;
  audio?: string[];
  cups?: boolean;
  usb?: string[];
};

/** One line about the box: its board, its kind of processor and its OS. */
export function hardwareSummary(hardware: Hardware | null) {
  if (!hardware) return null;
  const arch = hardware.arch === "arm64" ? "ARM" : hardware.arch === "x64" ? "x86" : hardware.arch;
  return [hardware.model, arch, hardware.os].filter(Boolean).join(" · ") || null;
}

/** What the box said it has. */
export function HardwareList({ hardware, at }: { hardware: Hardware | null; at: number | null }) {
  if (!hardware) {
    return <p className="text-sm text-secondary-500">The box hasn't said what it has yet.</p>;
  }
  const ports = hardware.network ?? [];
  const rows: [string, string][] = [
    ["Board", hardware.model ?? "Unknown"],
    [
      "System",
      [hardware.os, hardware.kernel && `kernel ${hardware.kernel}`].filter(Boolean).join(", ") ||
        "Unknown",
    ],
    [
      "Processor",
      `${hardware.arch ?? "?"}${hardware.cpus ? `, ${hardware.cpus} cores` : ""}${hardware.memoryBytes ? `, ${formatBytes(hardware.memoryBytes)} memory` : ""}`,
    ],
    [
      "Network ports",
      ports.length
        ? ports
            .map((p) => `${p.name}${p.wireless ? " (Wi-Fi)" : ""}${p.up ? "" : " (down)"}`)
            .join(", ")
        : "None found",
    ],
    ["Printing (CUPS)", hardware.cups ? "Installed" : "Not installed"],
    ["GPIO", hardware.gpioChips ? `${hardware.gpioChips} chips` : "None"],
    ["Sound", hardware.audio?.length ? hardware.audio.join(", ") : "None"],
    ["USB", hardware.usb?.length ? hardware.usb.join(", ") : "Nothing plugged in"],
  ];
  return (
    <div>
      <dl className="grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-1 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-secondary-500">{label}</dt>
            <dd className="min-w-0 text-secondary-900">{value}</dd>
          </div>
        ))}
      </dl>
      {at && <p className="text-xs text-secondary-400 mt-2">As of {formatDateTime(at)}</p>}
    </div>
  );
}

/** The services running on the box, asked live. */
export function ServiceList({ boxId, connected }: { boxId: string; connected: boolean }) {
  const { data, error } = useLoad(async () => {
    if (!connected) return null;
    const res = await api.boxes[":id"].services.$get({ param: { id: boxId } });
    if (!res.ok) throw new Error(await getErrorMessage(res));
    return res.json();
  }, [boxId, connected]);
  if (!connected) return <p className="text-sm text-secondary-500">Connect the box to see them.</p>;
  if (error) return <ErrorBanner message={error} />;
  if (!data) return <p className="text-sm text-secondary-400">Checking…</p>;
  if (data.builtIn) {
    return (
      <p className="text-sm text-secondary-500">
        This box's agent has every feature built in. Update it to run them as services.
      </p>
    );
  }
  if (data.services.length === 0) {
    return (
      <p className="text-sm text-secondary-500">
        None. Apps that use boxes (Network, Shop, Orders) choose them on their Admin pages.
      </p>
    );
  }
  return (
    <ul className="space-y-1.5">
      {data.services.map((s) => (
        <li key={s.name} className="text-sm">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-secondary-900 min-w-0" title={s.name}>
              {s.label ?? s.name}
            </span>
            {s.appName && <span className="text-secondary-500">{s.appName}</span>}
            {s.version && <span className="text-secondary-400">{s.version}</span>}
            <Badge colors={s.running ? tones.success : tones.danger}>
              {s.running ? "Running" : "Stopped"}
            </Badge>
            {s.restarts > 0 && (
              <span className="text-xs text-secondary-400">restarted {s.restarts}×</span>
            )}
          </span>
          {s.error && <span className="block text-xs text-red-700">{s.error}</span>}
        </li>
      ))}
    </ul>
  );
}
