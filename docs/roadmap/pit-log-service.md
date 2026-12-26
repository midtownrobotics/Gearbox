# Pit log downloader as an edge service (`pit:logs`)

Done except P.7 and a run on a Pi with a real roboRIO (proposed 17 December 2026; the owners' questions decided, the laptop dropped and P.1 to P.6 built 26 December 2026, below, in #385). Roadmap step L.6 (`docs/roadmap/roadmap.md`, "Pit log downloader"); it builds on Edge's services (`docs/roadmap/edge.md`, E.4 to E.7). Update the status here, and the roadmap's L.6 row, in the same PR as a step.

## Why

The downloader (`devices/pit-log-downloader`, now gone) ran on a laptop someone leaves in the pit: Node 24, a git clone, `pnpm start`, a status page on `127.0.0.1:3000` and its own pairing code from Pit's Logs page. It only worked while that laptop was on, awake, signed in and on both the robot's network and the internet, and it was one more thing to install and keep up to date by hand (`git pull`).

An edge box does it better: a small box (a Pi) in the pit cart, cabled to the robot's radio, with the internet from the venue's wifi or a hotspot. It's paired once from the Boxes page, updated with the rest of the box's services, and doesn't need anyone to start it. Pit is already where logs end up, so the box only needs to do the copying and uploading.

**The laptop downloader goes** (decided 26 December 2026). No team depends on it in the offseason, and keeping two downloaders means two installs, two ways to pair and a shared core for one job. Match logs need an edge box from then on: AGENTS.md's old rule that core apps must not depend on Edge is dropped, and a page shows a feature that needs a box only while Edge is on, or says it needs Edge.

## What changes for a team

- **While Edge is off**, Pit's Logs page says match logs need Edge (an edge box running the downloader): a notice, with no button to switch Edge on. Logs already uploaded still list and download as before.
- **While Edge is on** (`useAppOn("edge")`), admins set the downloader up with the shared `EdgeServices` picker for `pit:logs` on Pit's Admin page (moved off the Logs page while testing #385, so Logs stays about the logs). Choosing a box is the whole setup: no code, no key, no `config.env`.
- Each box running it has its own card on the Logs page (online, robot connected, copying, uploading, waiting, and anything to fix on the box), named after the box; the Monitor's Logs section shows the one heard from last.
- What the laptop's status page did for a log that's too big (the **Trim** dialog) and for one deleted from Gearbox (**Upload again**) is on Pit's Logs page, since nobody opens a page on the box.
- Removing the service from the box (the picker on Pit's Admin page, or the box's page), or removing the box, stops it. There's no **Remove** on a box's card.

## How it fits together

| Part | Box (`pit:logs`) |
| --- | --- |
| Runs on | A service bundle in the edge agent's Bun (`BUN_BE_BUN=1`), started by the supervisor, on its Unix socket |
| Its team | The box's team: `teamOfHost` on the agent's `workerUrl` (`core/config.ts`) |
| Signs in to Pit with | The box's key, through Edge's calls out: `/agent/services/pit:logs/out/*` → Pit's `/api/internal/edge/logs/*` with `X-Team-Id` and `X-Edge-Box-Id` (`forwardOut` in `workers/edge/src/routes/service-calls.ts`) |
| Pit calls it | `edgeService(env, teamId, "pit:logs")` (`@g3/auth`) for its logs, a log's timeline, trim and upload again |
| Status | The laptop's status body, `POST …/out/status` every 10 s, plus the service's `/__status` for the box's page |
| Online | The box's link (Edge knows); the service only needs to know whether Pit answered |
| Robot network | The laptop's check on the box's interfaces: an address in `10.TE.AM.x` |
| Data | `/var/lib/g3-edge/services-data/pit-logs/` (kept across bundle versions; the supervisor's own `services/<name>/` holds bundles) |
| Page | None; Pit's Logs page. Later a screen on the box's display (P.7) |
| Updates | Follows each release, like every bundle |

### The service

`devices/edge-agent/src/services/pit-logs.ts` (`runService("pit-logs", …)`) with a module in `src/modules/pit-logs/`. The copying, naming, gzipping, trimming and upload queue move there from the laptop's `src/index.ts`, `src/gearbox.ts`, `src/wpilog.ts` and `src/status.ts`, minus what only the laptop needed: Express, pairing, the key, `is-online`, the status page and `GET /downloader/team-ui`. Its Pit client calls out through Edge with the box's key (`createWorkerClient` already signs calls).

### Pit

- **A box is a downloader row.** `log_downloaders` is remade with `box_id`, unique per team and box, and the pairing codes table goes (migration `0023`; the laptop's rows go with it). Pit makes the row the first time a box calls, with the box's name from `edgeService(…).boxes()`, and a log keeps the box's name as Edge has it when it's uploaded. Which boxes run it comes from Edge on every list (`GET /downloaders`), so there's no removal hook: a box that leaves the service drops off the page, its row stays (it holds only the box's last status) and goes with the team. Several boxes may run it: each is its own row, and a log two boxes both copy is uploaded once (`POST` answers `exists` for the same event, name and size).
- **`/api/internal/edge/logs/*`** (`workers/pit/src/match-logs.ts`, `src/downloaders.ts`): the laptop's `/downloader/*` handlers (`POST /status`, and `POST /uploads`, `PUT /uploads/:id/parts/:part`, `POST /uploads/:id/complete`), behind a small `requireEdgeBox` that reads `X-Team-Id` and `X-Edge-Box-Id` (only Edge reaches `/internal`, over its service binding) and sets `downloaderId`. Limits, `when full`, storage checks and the team's log are unchanged.
- **Calls in for the Logs page**: `GET /downloaders/:boxId/logs` (what's on the box: waiting, too big, deleted from Pit, with `inPit`) and `GET /downloaders/:boxId/logs/:logId/trim` (the timeline) for anyone signed in, `POST …/trim` and `POST …/upload` for mentors and admins, each passed to the box with `edgeService(env, teamId, "pit:logs").fetch(…, { box })`.
- **Manifest**: `services: [{ name: "logs", label: "Match log downloader", bundle: "pit-logs", boxes: "many", needs: ["two network links"], page: "/logs", options: [{ key: "keepDays", label: "Days to keep a log after upload", env: "EDGE_KEEP_DAYS", default: "14" }] }]`.
- **The trim dialog** moved from the laptop's page into Pit (`apps/pit/src/plugins/logs/trim-dialog.tsx`), with its fetches pointed at the calls in.
- **The gateway** lets a part's body (up to Pit's 10 MiB) past its 2 MB limit on Edge's `/agent/services/pit:logs/out/uploads/:id/parts/:n`, as it did on the laptop's `/downloader/logs/:id/parts/:n` (`workers/gateway/src/body-limit.ts`).

### Edge

- Pit joins `APP_BINDINGS` (`pit: "PIT"`) and Edge's `wrangler.toml` gets a `PIT` service binding (dev, production; staging through `pnpm configure`), and Pit's an `EDGE` one, a cycle like Network's; Pit's manifest was already in `MANIFESTS`. Edge's tests stand in for Pit in `vitest.config.mts`, as for Network.
- `"two network links"` joins `ServiceNeed` (`packages/auth/src/manifest.ts`) and the picker's hardware check: any two links, wifi counting.
- No removal hook: Pit asks Edge which boxes run `pit:logs` each time it lists them.
- `scripts/publish-edge-agent.ts` builds and publishes the `pit-logs` bundle with the others. `SERVICE_API` doesn't change unless the module context does.

## The box's network

The service only reads addresses; it never changes the box's network (the agent's rule: no netplan, nftables or dnsmasq changes).

- **At an event** the robot's radio is cabled to the box's Ethernet (the radio's wifi is off in the pits), and the box's internet is the venue's wifi or a phone's hotspot on the box's wifi. **In the shop**, the box can join the robot's wifi and reach the internet over Ethernet. Either way it needs two links: one to the robot, one to the internet.
- The robot's radio hands out a default route. The setup guide (Portal's Edge boxes doc, "Match log downloader") has the box's robot-side connection set to never take the default route (NetworkManager `ipv4.never-default yes`, or netplan's `dhcp4-overrides: { use-routes: false }`), or uploads stop the moment the robot's cable goes in. The service warns on its status ("The robot's network took the box's internet") when its upload fails while the robot's interface holds the default route.
- On a box that's also the team's network box (`network:router`), the robot's radio is just another LAN client; the service works the same way as long as the box has an address in `10.TE.AM.x`. Not a setup to suggest.

## Power cuts and storage

- A pit box is unplugged without warning (`workers/edge/AGENTS.md`, "Power cuts"). The `.part`-then-rename copy already survives one; `logs.json` must too: written to a temporary file, `fsync`ed and renamed (the laptop writes it in place). A log whose upload was cut off is started again (`POST` answers `exists` once it's whole on Pit).
- An SD card is small. The service keeps a log on the box until Pit has it, then for 14 days (`EDGE_KEEP_DAYS`), and stops copying, saying so on its status, when the data folder's disk is under 1 GB free. A log Pit refused (too big, Pit full) is kept until it's trimmed or uploaded.

## What P.1 found (26 December 2026)

Tried on x86 with the agent's Bun (1.4.2), plain and as the compiled agent (`BUN_BE_BUN=1`), against a mock roboRIO (an `ssh2` SFTP server, user `admin` with no password, serving sample `.wpilog`s, that can stop answering mid-copy without closing the socket). Not yet on a Pi or a real roboRIO.

- **`ssh2` works under Bun.** It uses its pure-JS crypto (no add-on is built). `getFile` copied a 31.5 MB log in about half a second, byte for byte.
- **Bundling**: `ssh2` tries optional add-ons and carries on without them. Its native ones stay external (`--external '*.node'`, required by path). `cpu-features` must not: left as an external import, Bun tries to download it when the bundle starts, and on a box (`ProtectSystem=strict`) that fails with `EROFS` and the service exits, which only showed on a real install (found while testing #385). It's a stub in the bundle (`tsconfig.json`'s `paths`), and publishing refuses a bundle that imports a package. The bundle is about 0.38 MB minified (107 KB gzipped); the others are 45 to 190 KB.
- **A copy on a link that goes quiet never finishes on its own**, in Bun or Node: ssh2's keepalive notices after about 20 s, but `getFile`'s promise never settles, and `dispose()` (a polite close) doesn't end it either. Under Bun the connection doesn't even report `close` after the keepalive timeout. The laptop downloader has the same hang. So the service races `getFile` against its watchdog's own rejection (no progress for a while), then `destroy()`s the connection and deletes the `.part`: tried, the copy fails at once, no file is left open, and a new connection copies it whole.
- **Not a stream copy:** `sftp.createReadStream` asks for one chunk at a time and was about 100 times slower (62 s for the same log with 1 ms per read), and its promise hangs the same way.
- Built-in services run under the supervisor without the external apps' sandbox, so nothing stops the service reaching the roboRIO on port 22.

## Steps

| Step | Change | Where | Status |
| --- | --- | --- | --- |
| P.1 | **Check first**: `node-ssh`/`ssh2` (pure JS, native add-ons off) under the agent's Bun on arm64, copying a 30 MB `.wpilog` from a roboRIO with the keepalive and watchdog; and the bundle's size with `ssh2` in it. If it doesn't work, the plan needs another SFTP client before anything below | `devices/edge-agent` (a throwaway service) | Done on x86 against a mock roboRIO (26 December 2026; "What P.1 found"). Left: a Pi copying from a real roboRIO |
| P.2 | **The service**: the `pit-logs` bundle (`src/services/pit-logs.ts`, `src/modules/pit-logs/`) with the laptop's copying and upload code moved in, `logs.json` written safely, its data folder, the disk check and the keep days, published with the other bundles; local dev runs it from source against a mock roboRIO (an SFTP server with sample logs, like P.1's), and its tests use the mock for a copy cut off midway | `devices/edge-agent`, `scripts/publish-edge-agent.ts` | Done (#385) |
| P.3 | **Pit takes boxes**: `box_id` on `log_downloaders` (migration), `/api/internal/edge/logs/*` and `requireEdgeBox`, the removed hook, the manifest's `services`; Edge's `PIT` binding, `APP_BINDINGS`, `SERVICES`; `"two network links"` in `ServiceNeed` and the picker. Tests on both sides; Pit's isolation, delete and move tests cover the new column | `workers/pit`, `workers/edge`, `packages/auth`, `apps/portal` (the picker) | Done (#385); no removal hook (Pit asks Edge) |
| P.4 | **Pit's Logs page**: while Edge is off, a notice that match logs need Edge (no button); while it's on, `EdgeServices` for `pit:logs`, each box on the downloader card and the Monitor, a box's waiting logs with Trim and Upload again through the calls in; the trim dialog moved into Pit | `apps/pit`, `workers/pit` | Done (#385) |
| P.5 | **The laptop goes**: `devices/pit-log-downloader` deleted; Pit's pairing (`POST /downloaders/pair`, the code), its key routes (`/downloader/*`, `requireDownloader`, `DELETE /downloader/me`) and the laptop setup steps (`apps/pit/src/plugins/logs/setup-steps.tsx`); a migration dropping the key and pairing columns and the codes table (and any laptop rows); `.github/workflows/pit-log-downloader.yml`, the status page build in `release.yml`, its line in `scripts/release-version.ts`, its entries in `biome.json`, `.gitattributes` and `scripts/license-lint.ts`, and its changeset package | `devices/pit-log-downloader`, `workers/pit`, `apps/pit`, `.github/workflows`, `scripts` | Done (#385) |
| P.6 | **Docs**: Pit's Logs doc (setting up a box, and that logs need Edge), Portal's Edge boxes doc (what `pit:logs` needs, the robot-side connection's route), `workers/pit/AGENTS.md`, `workers/edge/AGENTS.md`, the root AGENTS.md's table (no downloader row), `docs/roadmap/edge.md`'s table | `apps/pit/docs`, `apps/portal/docs`, AGENTS files | Done (#385) |
| P.7 | Later: the box's status as a **screen** (E.12): `pit:logs` offers a `/screen` with what the laptop's page showed, for a box with a small display in the cart. Pit's Monitor is already a screen (`pit:monitor`, signed in as the display), so a cart box with a display can show that today | `devices/edge-agent`, `workers/pit` (manifest `screens`) | Not started |

P.1 to P.6 went in as one PR (#385), a commit each: minor for the agent (a new bundle; `SERVICE_API` didn't move), major for Pit (a paired laptop stops working, and a migration drops its rows), minor for Edge, a patch for Portal (the need's label).

## Not changing

- What Pit keeps, where (R2 under `pit/teams/<team>/logs/`), its limits and who can see or delete logs: the same data from another computer. The privacy policy's Pit row now says edge boxes instead of paired computers (and no longer who paired one). Edge already keeps the box's own report.
- Hosting: one more service binding on an existing worker, no new Cloudflare product.

## Decided (26 December 2026)

1. **Many boxes** (`boxes: "many"`): a spare box can sit in the cart. Each box is its own downloader row on the Logs page and the Monitor, and Pit keeps one copy of a log.
2. **`"two network links"`** joins `ServiceNeed` (any two links, wifi counting, so a Pi with one Ethernet port and wifi qualifies), with the picker's hardware check (P.3).
3. **Logs stay on the box 14 days after upload**, an option (`EDGE_KEEP_DAYS`); a log Pit refused stays until it's trimmed or uploaded.
4. **"Match log downloader"** is the service's name on Pit's pages.
5. **The laptop downloader goes** (P.5), and with it AGENTS.md's rule that core apps must not depend on Edge. While Edge is off, Pit's Logs page only says logs need it, with no button.
