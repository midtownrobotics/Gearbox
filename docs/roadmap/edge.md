# Edge: boxes and the services apps run on them

The plan of record for Edge, split from `docs/roadmap/roadmap.md` (which keeps a summary and links here). Update a step's status here, and the roadmap's Progress table and "What landed", in the same PR as the step.

Edge was going to be G3's single-team app, because each box was reached through a Cloudflare Tunnel set up by hand on G3's account. That changed on 6 October 2026: the box now opens one WebSocket out to the edge Worker, held by a Durable Object ([#151](https://github.com/midtownrobotics/Gearbox/pull/151)). Nothing on the box listens on the internet, and nothing on Cloudflare is made per box.

On 30 November 2026 the plan changed again (see "What this changed in the plan"). Edge had one box per team, and one agent with every feature built in (network, blocking, printing, part lookup, shop drive, door sounds), shown on Edge's own pages. G3 runs three boxes (the shop box, the laser and the router), so that didn't fit, and features couldn't be worked on apart. Now:

- **A box starts blank.** It runs only the Edge agent, a supervisor: its link, pairing, updates, a report of its hardware, and the services it's told to run. A team pairs as many boxes as it likes.
- **The Edge app only manages boxes**, for admins: download the agent, pair, rename and revoke boxes, and see each one's status, hardware and services.
- **Services belong to apps.** An app lists its services in its manifest. On the app's own Admin page an admin chooses which boxes run each one, and the box downloads and runs it. A team can put everything on one box, a box per service, or anything between. Custom apps (Phase 6) will bring their own services the same way.
- **One access point.** An app's worker never picks a box. It calls its service, and the edge Worker sends the call to the boxes running it: a list is asked of every box and merged, and a call about one thing (a printer, a laser) goes to the box that has it. A service can use hardware on several boxes and still look like one to the app.

It stays optional. Core apps must keep working without it, and most teams will never run a box.

## Where it stands (1 December 2026)

E.0 to E.4 are done: a team adds as many boxes as it likes from Edge's admin-only **Boxes** page, each with one command on the box, and updates them from there. The agent is a supervisor: each feature (network, print, lookup, drive, door sounds) is a service it downloads and runs as its own process. Apps don't choose boxes for their services yet (E.5), so one box per team, the **main box**, runs them all; the other boxes connect, report their hardware and update, but run none.

| | How it works now | Where |
| --- | --- | --- |
| Adding a box | Boxes → **Add a box**: name it, run `curl -fsSL <api>/agent/install/<code> \| sudo bash` on it. The worker answers a script with the team's address and the code in it; the script downloads the agent through the worker with the same code, checks its SHA-256, installs it (`/opt/g3-edge`, the `g3-edge-agent` service and its updater), then `g3-edge-agent pair` trades the code for the box's own key. The page waits until the box connects | `apps/edge/src/plugins/box/add-box-page.tsx`, `workers/edge/src/routes/install.ts`, `src/lib/install-script.ts` |
| Pairing codes | Eight characters, used once, for 30 minutes, only on the team's own address, stored hashed. With a box's id it re-pairs that box (new key, same box). An agent that's already installed pairs with `g3-edge-agent pair <api-url> <code>` | `workers/edge/src/routes/pair.ts`, `devices/edge-agent/src/core/pair.ts` |
| Agent builds | Every deploy builds the agent for arm64 and x86-64 and uploads it to the private `g3-edge-releases` bucket with `agent/latest.json` (version, SHA-256), when that version isn't there yet. `--env local` puts it in the dev server's bucket | `scripts/publish-edge-agent.ts` |
| Updating | **Update** (or **Update all**) when a box is behind `latestVersion`. The agent, unprivileged, only writes a request file; `g3-edge-update.path` starts `g3-edge-agent update` as root, which downloads the latest build with the box's key, checks it, switches `current` to it, restarts and waits for its `/health`, and goes back to the old version if it doesn't come. The page follows its progress | `devices/edge-agent/src/core/update.ts`, `infra/edge/etc/systemd/system/g3-edge-update.*` |
| Services | The supervisor asks `GET /agent/services` which services the box runs, downloads each bundle with the box's key, checks it and runs it with the agent's own binary (`BUN_BE_BUN=1`: no Bun on the box) on a Unix socket; the agent's API passes `/<service>/*` to it. A service that stops is restarted; a new bundle that keeps failing goes back to the one before, and that version isn't tried again. Bundles follow each release by themselves (a few hundred KB); the list is kept for a reboot offline. `SERVICE_API` is the supervisor ↔ service contract | `devices/edge-agent/src/core/supervisor.ts`, `src/core/service.ts`, `src/services/` |
| Hardware | Each box reports its board, OS, processor, memory, network ports, GPIO, sound cards, CUPS and USB devices at start and every 6 hours; the Boxes page shows it, with the services running | `devices/edge-agent/src/core/hardware.ts`, `POST /agent/hardware` |
| The main box | The team's first box, or the one an admin chooses: it runs every service, and other boxes none (`GET /agent/services`). `agentFetch` goes to it, and other boxes' network uploads get 409, so two boxes' data never mix. Making another box the main one moves the services within seconds. Goes away with E.5 | `workers/edge/src/middleware/auth.ts`, `src/lib/agent.ts`, `src/routes/install.ts` |

## How it fits together

| Part | What it is | Where |
| --- | --- | --- |
| Box | A paired device: its id, name, team, hashed key, agent version, last seen, public address (built in E.3), and its hardware report (E.4). One `AgentLink` Durable Object per box (`box:<id>`) | `workers/edge` (`edge_boxes`), `devices/edge-agent/src/core` |
| Service | One app's code that runs on a box, named `<app>:<name>` (`shop:print`, `orders:lookup`, `network:router`). Declared in the app's manifest: what hardware it needs (`requires`: `cups`, `gpio`, `audio`, `lan+wan`, …), its OS permissions (`nftables`, `lpadmin`, …), its options, and whether it runs on one box or many | `services` in `AppManifest` (`@g3/auth`) |
| Bundle | A service's built code for one release: a JavaScript bundle (`bun build --target=bun`) with a small manifest (service id, version, agent API version, permissions, SHA-256). Small enough for a metered hotspot, unlike a compiled binary per service (the agent is about 80 MB). Published beside the agent's builds and downloaded through the edge Worker the same way | `scripts/publish-edge-agent.ts`, R2 |
| Assignment | Which boxes run which service, with its options. Set on the owning app's Admin page (a shared part, `EdgeServices` in `@g3/ui`, that lists the team's boxes and grays out ones without the hardware); kept by the edge Worker, which tells each box its list over the link | `workers/edge`, `packages/ui` |
| Supervisor | The agent on the box, kept up to date by its root updater (E.3). Downloads, checks and starts each assigned bundle as its own process with only the permissions it declared (a systemd unit per service: own user, its groups and capabilities), restarts it if it dies, stops what's no longer assigned. A crash in one service doesn't take down the others | `devices/edge-agent` |
| Resources | What a running service has (printers, a laser, a door switch, the network's WAN). Each service reports them; the edge Worker keeps which box each is on | `workers/edge` |
| Calls in | App worker → `edgeService(env, teamId, "shop:print")` from `@g3/auth` → edge Worker (fan out to every box for a list, or to the box with that resource) → box link → supervisor → the service's local socket | `@g3/auth`, `workers/edge` |
| Calls out | A service sending data up (Network's usage) → supervisor → link → edge Worker → the owning app's `/internal/edge/<service>/…` with the team and box. Apps never see box keys | `workers/edge`, each app |

Local traffic stays local: a service that serves the LAN (the shop drive) listens on the box's LAN address and never sends files over the link.

## Where today's features go

| Today (agent module, Edge pages) | Service | App |
| --- | --- | --- |
| Printing | `shop:print` | Shop (its printer admin moves from Edge to Shop's Admin) |
| Part lookup | `orders:lookup` | Orders |
| Network usage, sites, who's online, blocking | `network:monitor` (usage, sites, presence), `network:filter` (blocking) | **Network**, a new app with Edge's network pages and data |
| Shop drive, door sounds | `network:drive`, `network:door-sounds` | Network for now; they get an app of their own later |
| The router box, the laser | Later services (not built yet) | Network, Shop |

## Steps

| Step | Change | Where | Status |
| --- | --- | --- | --- |
| E.0 | The box connects out over a WebSocket held by a Durable Object, in place of the Cloudflare Tunnel | `workers/edge/src/lib/agent-link.ts`, `devices/edge-agent/src/core/link.ts` | Done ([#151](https://github.com/midtownrobotics/Gearbox/pull/151)) |
| E.1 | Team-scoped data: a team column on Edge's 11 tables; `edge_status` and `net_settings` one row per team; the daily rollup per team | `workers/edge` | Done (migration `0005`). Days, cycles and "today" exceptions use the box's own time zone. Isolation test |
| E.2 | One link per team, each box its own key (stored hashed), connecting on its team's address; `agentFetch` takes the team | `workers/edge`, `workers/gateway` | Done. Keys made on the Edge Box page. Orders' part lookup and Shop's printing call Edge as the member. E.3 makes the link per box |
| E.3 | **Many boxes per team: added, paired and updated from the Boxes page.** `edge_boxes` gets one row per box; the link, the key and `agentFetch` are per box. An admin makes a pairing code in Edge, and one command on a blank box installs the agent and trades the code for the box's key; re-pair and remove. Each box updates from the page. G3's box becomes its first, main box. The Edge app's Boxes page is admin-only; its feature pages stay where they are until their step moves them | `workers/edge`, `apps/edge`, `devices/edge-agent`, `scripts/publish-edge-agent.ts` | Done (migration `0006`; see "Where it stands"). The agent's own updates, planned for E.4 (was E.7), came here. Left for later: updating automatically (a time the team picks), and the hardware report |
| E.4 | **The supervisor and bundles.** The agent runs services as separate processes from bundles; today's modules are rebuilt as bundles (same code, the service interface instead of `EdgeModule`). Deploys publish each bundle with its manifest beside the agent's builds; the supervisor downloads through the worker, checks the hash, and rolls back to the last good version if it won't start, as E.3's updater does for the agent. The hardware report (network ports, GPIO, audio, CUPS, USB) is sent on connect and shown on the Boxes page | `devices/edge-agent`, `workers/edge`, `scripts/publish-edge-agent.ts` | Done (migration `0007`; see "Where it stands"). The five built-in features are services (`src/services/<name>.ts`, about 370 KB together against the agent's 80 MB); the main box runs them all, other boxes none, until E.5. Simplified for now, to revisit with E.10: services run as the agent's user with its permissions, share `agent.db`, call the worker themselves with the box's key, and share the agent's version |
| E.5 | **Services in manifests, chosen on each app's Admin page.** `services` in `AppManifest`; `EdgeServices` in `@g3/ui`; assignments in the edge Worker, pushed to boxes; `edgeService()` in `@g3/auth` with fan-out and routing by resource. Options that were in code (the door switch's pin, the audio device) become a service's options | `@g3/auth`, `packages/ui`, `workers/edge` | Not started (was E.3) |
| E.6 | **Shop and Orders take their services.** `shop:print` and `orders:lookup`, with printer admin moving to Shop's Admin. Shop's print buttons and Orders' lookup ask whether any box runs the service, instead of whether Edge is on | `workers/shop`, `workers/orders`, `apps/shop` | Not started |
| E.7 | **The Network app.** A new app (worker, D1 database, pages, manifest, docs, isolation, move and delete hooks) gets Edge's network pages and tables (usage, sites, clients, blocking, the data cap), with `network:monitor`, `network:filter`, `network:drive` and `network:door-sounds`. Its data is copied from Edge's database once | new `workers/network`, `apps/network`; `workers/edge` | Not started |
| E.8 | Privacy and terms: Network records each device's traffic and the sites it visits, per-student browsing data. The privacy policy and terms must say so before any other team turns it on: who sees it (the team's admins only), how long it's kept (hourly rows 30 days, daily rows a year), that the team must tell its members. Site tracking may need its own switch, off by default | `docs/legal/` | Needs a decision (was E.6) |
| E.9 | A setup kit another team can follow: the agent for Linux on arm64 and x86-64 (Raspberry Pi, Orange Pi, a small PC; Debian, Ubuntu, Armbian), installed and paired from the Edge app, and a guide to what each service needs | `infra/edge/`, `apps/edge`, `docs/` | Partly done in E.3: the arm64 and x86-64 builds and the one-command install. Left: trying it on each board and OS, and the guide to each service's hardware (with E.5) |
| E.10 | Custom services: a team's own build of a bundle, or a custom app's (Phase 6), reports itself as custom and isn't auto-updated. Running code that isn't the platform's on a team's box needs its own permission design (what a service may ask for, and the admin agreeing to it) before it's allowed. The link protocol and agent API are versioned, so a box that's too old says "update needed" | `devices/edge-agent`, `workers/edge`, `@g3/auth` | Not started (was E.9) |

| Topic | What it means |
| --- | --- |
| Classification | Edge is an optional app in the library, for admins only. The services are the apps' |
| Hardware | Any number of boxes per team, each running any set of services |
| Naming | On-box names such as `g3-edge-agent` and `inet g3` stay: members never see them, like the other internal names |
| Core apps | Orders' part lookup and Shop's printing use a box when one runs their service. Without one, a team enters part details by hand and has no print button |
| Order | E.5 to E.7 in order; E.8 before any team but G3 turns Network on; E.9 before Edge is listed in the library; E.10 with Phase 6 |
| Updates and builds | The agent and (E.4) bundles go to R2 in a private bucket (`g3-edge-releases`, staging's `g3-edge-releases-staging`) and reach boxes only through the edge Worker: the first download with a pairing code, updates with the box's key. No public download address or new domain (confirmed 30 November 2026). A public download would be a hosting decision for the owners |
| Versions | A box is offered an update when the published agent's version is newer than its own. The agent's version changes only in a release (Changesets), so staging deploys don't offer one. Updating the agent downloads all of it (about 80 MB a box), which matters on a metered hotspot; services follow each release by themselves for a few hundred KB, so the agent needs updating only when the supervisor changes or `SERVICE_API` goes up. A service and the agent share the version number for now |
| Boxes set up before E.3 | They have no updater. Running the install command once more (Re-pair) adds it, keeping a shop router's own `g3-edge-agent.service`; G3's router box is upgraded once with `infra/edge/install-agent.sh` (`docs/deploy.md`) |
| Hosting | Each box adds one hibernating Durable Object on the existing plan. The Network app adds one Worker and one D1 database, like Inventory did, and no new Cloudflare product. The boxes, their internet and their setup are the team's own |
