// SPDX-License-Identifier: AGPL-3.0-only
import type { AgentRelease } from "./releases";

// The script `curl -fsSL <api>/agent/install/<code> | sudo bash` runs on a blank box
// (routes/install.ts): it downloads the agent through the worker with the same code, checks its
// hash, installs it as a systemd service with its updater, pairs the box and starts it. Only the agent: hardware a
// feature needs (CUPS, a door switch, audio, the shop router's network setup in infra/edge) is
// left to that feature's own setup. Everything it's given is checked to be plain characters
// (code, version, hashes, an https or local address), so nothing in it can break out of its quotes.

/** The systemd unit, as infra/edge's, without the shop router's door switch and dnsmasq. */
const UNIT = `[Unit]
Description=Gearbox edge agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=g3-edge
Group=g3-edge
EnvironmentFile=/etc/g3-edge/agent.env
ExecStart=/opt/g3-edge/current/g3-edge-agent
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
StateDirectory=g3-edge
StateDirectoryMode=0750
ReadWritePaths=-/srv/g3-drive -/srv/g3-sounds
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
WantedBy=multi-user.target`;

/** The root updater the Boxes page's Update button starts, as infra/edge's: keep them the same. */
const UPDATE_PATH = `[Unit]
Description=Watch for the g3-edge agent asking to be updated

[Path]
PathChanged=/var/lib/g3-edge/update/request
Unit=g3-edge-update.service

[Install]
WantedBy=multi-user.target`;

const UPDATE_SERVICE = `[Unit]
Description=Update the g3-edge agent to the latest published version

[Service]
Type=oneshot
EnvironmentFile=/etc/g3-edge/agent.env
ExecStart=/opt/g3-edge/current/g3-edge-agent update
TimeoutStartSec=20min`;

const SAFE = /^[0-9A-Za-z.:/+_-]+$/;

function safe(value: string) {
  if (!SAFE.test(value)) throw new Error(`Not safe in the install script: ${value}`);
  return value;
}

/** A script that only says why it can't install (a bad code, nothing published yet). */
export function refusalScript(message: string) {
  return `#!/usr/bin/env bash
echo ${JSON.stringify(message).replace(/\$/g, "\\$").replace(/`/g, "\\`")} >&2
exit 1
`;
}

export function installScript(input: { apiUrl: string; code: string; release: AgentRelease }) {
  const api = safe(input.apiUrl);
  const code = safe(input.code);
  const version = safe(input.release.version);
  const sums = Object.entries(input.release.builds)
    .map(([arch, build]) => `  [${safe(arch)}]=${safe(build.sha256)}`)
    .join("\n");
  return `#!/usr/bin/env bash
# Installs the Gearbox edge agent on this box and pairs it with your team.
# Made by your team's Edge Boxes page; its pairing code works once.
# Run as root: curl -fsSL ${api}/agent/install/${code} | sudo bash
set -euo pipefail

API=${api}
CODE=${code}
VERSION=${version}
declare -A SHA256=(
${sums}
)
BASE=/opt/g3-edge

say() { printf '\\n==> %s\\n' "$*"; }
note() { printf '    %s\\n' "$*"; }
fail() { printf '\\nCould not install: %s\\n' "$*" >&2; exit 1; }

# Everything runs from here, so a download cut short runs nothing.
main() {
  [[ $EUID -eq 0 ]] || fail "run it as root: curl -fsSL $API/agent/install/$CODE | sudo bash"
  [[ $(uname -s) == Linux ]] || fail "the agent runs on Linux."
  command -v systemctl >/dev/null || fail "this box needs systemd."
  command -v curl >/dev/null || fail "this box needs curl."
  command -v sha256sum >/dev/null || fail "this box needs sha256sum (coreutils)."
  case "$(uname -m)" in
    aarch64 | arm64) ARCH=arm64 ;;
    x86_64 | amd64) ARCH=x64 ;;
    *) fail "there's no agent for $(uname -m) yet (arm64 and x86-64 only)." ;;
  esac
  [[ -n \${SHA256[$ARCH]:-} ]] || fail "there's no $ARCH agent in this release yet."

  say "Downloading the edge agent $VERSION ($ARCH)"
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  curl -fSL --retry 3 --progress-bar -o "$TMP/g3-edge-agent" "$API/agent/download/$CODE/$ARCH" \\
    || fail "the download didn't finish. Check the box's internet connection and run it again."
  echo "\${SHA256[$ARCH]}  $TMP/g3-edge-agent" | sha256sum --check --quiet - \\
    || fail "the download is damaged. Run it again."

  say "Installing"
  if ! id g3-edge &>/dev/null; then
    useradd --system --no-create-home --shell /usr/sbin/nologin g3-edge
  fi
  # Printing manages CUPS (lpadmin); door sounds play through ALSA (audio). Only if the box has them.
  for group in lpadmin audio; do
    if getent group "$group" >/dev/null; then usermod -aG "$group" g3-edge; fi
  done
  install -d -m 755 -o g3-edge -g g3-edge /srv/g3-sounds
  install -d -m 755 "$BASE/versions/$VERSION"
  install -m 755 "$TMP/g3-edge-agent" "$BASE/versions/$VERSION/g3-edge-agent"
  ln -sfn "versions/$VERSION" "$BASE/current.tmp"
  mv -T "$BASE/current.tmp" "$BASE/current"
  install -d -m 755 /etc/g3-edge
  # A box set up as the shop router (infra/edge) keeps its own unit.
  if [[ ! -f /etc/systemd/system/g3-edge-agent.service ]]; then
    cat >/etc/systemd/system/g3-edge-agent.service <<'UNIT'
${UNIT}
UNIT
  fi
  # Updates from the Boxes page: the agent asks in this folder, the root updater does it.
  cat >/etc/systemd/system/g3-edge-update.path <<'UNIT'
${UPDATE_PATH}
UNIT
  cat >/etc/systemd/system/g3-edge-update.service <<'UNIT'
${UPDATE_SERVICE}
UNIT
  install -d -m 755 -o g3-edge -g g3-edge /var/lib/g3-edge /var/lib/g3-edge/update
  sync

  say "Pairing"
  "$BASE/current/g3-edge-agent" pair "$API" "$CODE"
  sync

  say "Starting"
  systemctl daemon-reload
  systemctl enable --quiet g3-edge-agent
  systemctl enable --quiet --now g3-edge-update.path
  # External apps' services run apart from the agent, each as a user of its own.
  "$BASE/current/g3-edge-agent" ext-install >/dev/null || note "Couldn't set up external apps' services."
  systemctl restart g3-edge-agent
  sleep 3
  if systemctl is-active --quiet g3-edge-agent; then
    note "The agent is running. Your Boxes page shows this box once it connects."
  else
    note "The agent didn't start. See: sudo journalctl -u g3-edge-agent -n 50"
  fi
  command -v lpstat >/dev/null || note "No CUPS: install it if this box will print (apt install cups)."
  command -v aplay >/dev/null || note "No aplay: install alsa-utils if this box will play door sounds."
}

main "$@"
`;
}
