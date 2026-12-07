# External apps

Goal: a team builds its own app, runs it on its own server, and plugs it into Gearbox so it feels like one of the built-in apps. The app gets an address on the platform, sign-in through ID, the team's members and roles, its Slack or Discord bot, and the services on its edge boxes, without its code being merged into this repo.

Status: **planned** (1 December 2026, revised 4 December 2026 for one address per team); built so far: the reserved address (the gateway answers it "No such app"), C.1a (Origin checks) and C.1b (the host-only session cookie, with the old one still read until `ACCEPT_OLD_SESSION_COOKIE` is set false) C.2 (the registry, with nothing that adds to it yet), C.3 (the gateway forwards to a registered app), C.4 (ID as an OpenID Connect provider) C.5 (admins add apps on Portal; members see them on the home page and in the menu, and can take back an app's access) C.6 (the platform API, without `edge:own` and `edge:boxes`, which come with C.8) and C.7 (the creator kit: `apps/platform/docs/reference/external-apps.md` and `examples/hello-gearbox`); C.8 comes next. Decisions below are from 1 December 2026 unless dated otherwise.

## How it differs from what exists

| | Built-in app | Variant (roadmap Phase 6) | Custom link (Team Appearance) | **External app** |
| --- | --- | --- | --- | --- |
| Code lives | This repo | This repo, merged after review | Anywhere | The team's own repo |
| Runs on | Gearbox's Workers | Gearbox's Workers | Anywhere | **The team's own server** |
| Reviewed by Gearbox | Yes | Yes | No | **No** |
| Address | A path on the team's address, `<number>.<platform>/<app>` | Same, `/<slug>` | Its own | **A host of its own, `<app>-external-<team>.<platform>`, proxied by the gateway** |
| Origin | The team's, shared with every built-in app | The team's | Its own | **Its own, never the team's** |
| Knows who's signed in | Gateway + `@g3/auth` | Same | No | **ID as an OpenID Connect provider** |
| Platform services | Everything in `@g3/auth` | Same | None | **Members and roles, chat, edge box, through scoped tokens** |
| Who can use it | Any team that turns it on | Any team (or its author team) | The team | **Only the team that registered it** (for now) |

An external app is untrusted code. Everything below follows from that: it never sees a Gearbox session, a secret it wasn't given, or another team's data, and it can't act as a member beyond what that member let it.

**It is never a path on the team's address.** Every built-in app shares the team's origin (`1648.<platform>`), and so its `localStorage`, IndexedDB, caches and same-origin calls to every `/<app>/api` with the member's session. A page there can do anything a member can. An external app gets a host of its own so the browser keeps it apart; the gateway's test that `/external/…` is Portal's guards this.

## Decisions

| Question | Decision |
| --- | --- |
| Where it runs | The team's own server only, at a public https address the team gives. Edge boxes don't host it; their services are something the app can call (below). Gearbox hosting external apps is a later question |
| How members reach it | Through the gateway, at `<app>-external-<team>.<platform>` (`stats-external-1648`, `stats-external-ftc12345`; staging `stats-external-1648-dev.g3robotics.com`): the gateway forwards to the team's server with `fetch`, so the app is on the platform, in the app grid and the All Apps drawer. `external` in the address tells members (and our code) it isn't a built-in app. Reserved in `@g3/site-config` (`externalAppLabel`, `externalAppOf`) |
| Why that form (revised 4 December 2026) | Built-in apps moved to paths on one host per team (`1648.<platform>/orders`), so an external app's host is the only one-label host a team has besides its own. A sub-host of the team's (`stats.1648.<platform>`) would need a two-level wildcard certificate (a paid add-on) and could set cookies on the team's own host; team-first (`1648-stats`) is the old one-host-per-app form, which the gateway redirects |
| How it learns who's signed in | ID as an OpenID Connect (OIDC) provider. Each external app is a client with its own id and secret; any language's standard OIDC library works |
| What else it can use | The team's members and roles, sending chat messages through the team's bot, and built-in apps' services on the team's edge boxes (Shop's printing, Orders' part lookup: `docs/roadmap/edge.md`). Never the built-in apps' data (Orders, Inventory, Attendance, Scouting…): an external app keeps its own |
| Who registers one | A team admin, for their own team only. Another team can run the same app only by deploying its own copy and registering that |
| Name in the pages | **External apps**, matching the address (`stats-external-1648`) |
| Domain | The platform's own (`*.<platform>`), for good: no second domain for external apps. C.1a (Origin checks) and C.1b (a host-only session cookie) lands before the first one goes live |
| Session cookie (4 December 2026) | Host-only, `__Host-g3_session`, on the team's address, replacing a cookie for the whole platform domain. An external app's host never receives it and can't set one that shadows it. Replaces the plan's earlier duplicate-cookie check |
| Traffic | 600 requests a minute per app on top of the gateway's per-visitor limits, and a size cap on each response (25 MB to start): a bigger file is served from the app's own address or storage, not through the gateway |
| Tokens | An app token (the app's server alone) can do everything the admin granted the app, the same as a member token, DMs to any member included. Approving a box service's permissions always needs an admin |
| Platform API's address (4 December 2026) | `id.<platform>/api/connect/…`, a host of no team: the token says which team. Not the team's address, so an app's server calls keep working when its team changes program (and host), and they never go through the gateway's session and Origin handling for pages |
| Box services | In the first version: an external app can bring its own services for the team's edge boxes, like a built-in app ("Box services" below) |
| Where its bundles come from | The team's server: the app lists its services, and each bundle's address and SHA-256, at a fixed path on its server; the edge Worker fetches them and passes them to the boxes. Nothing is stored on Gearbox |
| What its services may do | Anything a built-in service may (GPIO, audio, USB, CUPS, `nftables`, …), each permission approved by a team admin. The box is the team's own |
| New versions | Reach the boxes automatically, like built-in bundles; a version that keeps failing is rolled back. A version that asks for a permission not yet approved waits for an admin |
| Choosing its boxes | On the app's own Admin page (served by the app, through the platform API) and on the team's Boxes page (Portal) |

## Design

### Registering an external app

A team admin adds one on Portal's Apps page ("Add an external app"):

- **Name, slug** (its address part: the `<app>` in `<app>-external-1648.<platform>`; lowercase letters, digits and hyphens, starting with a letter, not ending in `-external`, unique within the team), **summary**, optional icon.
- **Server address**: an https URL the gateway forwards to (`https://robot-stats.example.org`).
- **Who can open it**: everyone, mentors and admins, or admins only.
- **What it may use** (scopes, below), each shown to the admin in plain words.

Saving makes an OIDC client in ID and shows its **client secret once**, plus a **gateway secret** the server uses to tell that a request really came through the gateway (below). Both can be rotated; a rotation logs in the team's log (`logTeamChange`). Removing the app deletes the client and revokes every token it holds.

Where it's kept: the registration in the platform's database (`external_apps`, migration `0020`, with `team_id`; `workers/platform/src/external-apps.ts`), next to `team_apps`, its gateway secret encrypted with the platform's `SECRETS_KEY` (the gateway sends the secret itself, so it can't be only a hash; revised 7 December 2026); the OIDC client, its hashed secrets, grants and tokens in G3ID (with `team_id`). Both follow Phase 3's rules: tenancy lint, isolation test, `delete` and `move` hooks. A team that moves (changes program) keeps its apps; their hosts change with it (`stats-external-1648` → `stats-external-ftc1648`), and the old ones redirect like the team's own address. The app's registered redirect URIs move with it; its server needs no change, since the platform API and the issuer aren't on the team's host.

As built (C.5, 7 December 2026): Manage Apps ends with **External apps** (Portal's `apps/portal/src/plugins/admin/external-apps.tsx`, the platform's `/team/external-apps`). No icon yet: the home's tile is the app's initial on a black tile, after the other tiles and outside the team's grid order. Who can open it decides who sees its tile and menu link (`GET /team/apps`'s `external`); the gateway still doesn't check it (C.3), and ID does when they sign in. Changes go in the team's log as settings changes, not a log of their own. A member's list on Portal's Account page is ID's `/oidc/grants`. The `chat:post` channel is picked with `ChannelPicker`. The scopes beyond sign-in are chosen and shown to members now, and do something once C.6 is built.

### The gateway in front of it

For `<app>-external-<team>`, the gateway looks up the team's external apps (cached with the team snapshot it already keeps, 4.6) and forwards the request to the server address. It never routes such a host to a built-in worker, whatever the path. On the way:

- **Strips every Gearbox cookie** from the request (`g3_session` and `__Host-g3_session` included, `g3_theme`): once C.1b is done, the browser doesn't send the session here at all, and this is the backstop.
- **Strips the `X-Team-Id` / `X-User-*` headers** a client sent, and sets its own: the team, the host, and `X-Gearbox-Gateway: <gateway secret>`. No user headers: the app learns the user from OIDC, so a request sent straight to its server can't claim to be anyone.
- **Filters `Set-Cookie`** on the response: a cookie with a `Domain` attribute is dropped, so the app can only set host-only cookies on its own address and can't plant one on the platform's domain (a `g3_theme`). It still can from page script (`document.cookie`); the host-only session cookie (C.1b) is what makes that harmless for sign-in.
- **Refuses** a server address that is an IP literal, a private or local name, or any platform host (no loops), and follows no redirects to one.
- **Shows a notice first:** the first time a member opens an external app's page, the gateway answers with its own page instead: "<app name> is an app <team> made and runs itself. Gearbox doesn't check it. Never enter your Gearbox password here." with **Continue** and **Back to <team>'s home**, and a link to report it (the platform's reports). Continue sets a host-only `__Host-` cookie on that app's address (an app on another address, or another team's, can't set it for this one) and the notice comes back after 30 days. API calls never get it.
- The usual rate limits (`workers/gateway/RATE_LIMITS.md`) and body limits apply, plus a **per-app limit of 600 requests a minute**, a request time limit and a **25 MB cap on each response** (checked from `Content-Length`, and counted while streaming when there's none: past the cap the response is cut off). A down server gets a Gearbox error page saying the team's app isn't answering.

Paths under `/.well-known/gearbox/` on an external app's host are kept by the gateway (the app can't answer them): the notice's Continue is one.

As built (C.3, 7 December 2026): the team and host headers are `X-Gearbox-Team` and `X-Forwarded-Host`. **Who can open it isn't checked by the gateway**: no session reaches an external app's host, so the gateway doesn't know who's asking; ID checks it when the app signs a member in (C.4), and an app's pages that need no sign-in are open to anyone with the address. The notice has no report link yet: it comes with the operators' Switch off (C.9). A `Clear-Site-Data` header from the app is dropped too, since its `cookies` would clear every Gearbox address's cookies. A WebSocket upgrade passes through.

### Keeping it away from the built-in apps

An external app's pages share the platform's domain with every built-in app, so they are **same-site**: `SameSite=Lax` cookies don't stop a request from them. One origin per team makes the line simple to draw: a built-in API takes calls only from its own team's origin and the platform's own hosts. C.1a and C.1b, before the first external app goes live:

- **Origin checks** (C.1a, done). `isAllowedOrigin` / `corsOrigin` in `@g3/site-config` (`originOwner`) take only the request's own team's address and the platform's hosts (`<platform>`, `www.`, `admin.`, `docs.`, `id.`); the gateway and every worker's `withApiPrefix()` refuse any other Origin, so a worker refuses an external app's page even if a request reached it some other way. `checkIsolation` calls every route from an external app's origin.
- **A host-only session cookie** (C.1b, done). `g3_session` was set for the whole platform domain, so the browser sent it to every external app's host, and a page there could add a second `g3_session` with a narrower path, which browsers send first, signing a visiting member (of any team) into an account it controls. It's now `__Host-g3_session` on the address that set it (`Secure`, `Path=/`, no `Domain`): browsers send it only there, and no other host can set a cookie by that name. That also keeps each team's sessions apart in the browser, not just at the gateway. The name and how it's read are `@g3/site-config`'s `session-cookie.ts` (`sessionIdsIn`); G3ID sets and clears it only through `lib/cookie.ts` (`setSessionCookie`, `clearSessionCookies`, `sessionIdOf`, which finds the session that's actually signed in).
  - Sign-in callbacks on `id.<platform>` finish through the handoff (`finishSignIn`, `workers/g3id/src/lib/handoff.ts`) unless they're going to the callback's own address.
  - The operators' console (`admin.<platform>`) has its own host-only session: its Sign in goes to G3ID's `/auth/console` on the operator's team address (signing them in there first), which hands the session to the console's `/api/auth/handoff`; the platform passes that to G3ID's `/auth/handoff/console`, which answers only on the console's host. A provider's callback with the console as its return address hands over there directly. The platform's sign-up already ended in a handoff.
  - Changing over: while `ACCEPT_OLD_SESSION_COOKIE` (`session-cookie.ts`) is true, the old `g3_session` is still read over https, and the gateway answers a team's `/api` request that carries only the old one with the new cookie (same session) and clears the old one for the domain (`withHostOnlySession`). Every new sign-in sets the new one and clears the old. **Set it false once the old cookies have run out (7 days after C.1b is released) and before the first external app goes live**: until then a page on any host of the domain could still set a `g3_session` that a member with no current session would be signed in by. Operators sign in to the console again once.
  - Local dev: over http a `__Host-` cookie would need `Secure`, so it's a plain host-only `g3_session` there (on `1648.gearbox.localhost`, or `localhost` on an app's own port), always read in dev.
  - The landing page's count of signed-in visitors is gone: `<platform>` never gets the cookie, so `workers/platform/src/visits.ts` counts visits only (the privacy policy says so).
  - A team that moves (`frc` → `ftc`) changes host, so its members sign in once more on the new one (decided 6 December 2026: a move happens once per team, and the moved address's redirect carries no session).

What one domain still leaves, and how it's limited:
- **Look-alike pages:** an app could pretend to be Gearbox's sign-in on a `frcgearbox.com` address and send the link to other teams' members. The notice (above) says to never enter a Gearbox password there, and an operator can switch the app off (below).
- **The domain's reputation:** phishing or malware on one team's app could get `frcgearbox.com` flagged by Safe Browsing or school filters, which would hit every team. The same switch takes it down fast; reports from the notice's link reach operators.

### Operators can switch one off

The operators' console (`admin.<platform>`, the team's page) has **Switch off** for each of a team's external apps, for an app that's reported or abusive. The gateway then answers its address with a short page saying Gearbox switched it off; its OIDC client stops signing anyone in, its tokens are revoked and its box services drop off the team's boxes. The team's admins are told on chat, with the reason; the action goes in `operator_actions` like any other. Only an operator can switch it back on. It takes effect within the minute the gateway keeps its team snapshot.

### Sign-in: ID as an OpenID Connect provider

- **Authorization code flow with PKCE**, confidential clients (the client secret stays on the team's server). Scopes: `openid`, `profile`, `email`, plus Gearbox scopes below.
- **One issuer for the platform**, `https://id.<platform>` (where sign-in providers already call back), with discovery at `/.well-known/openid-configuration` and keys at `/jwks`; its token, userinfo and JWKS endpoints are there too. Not one issuer per team: a team that changes program (`frc` → `ftc`) changes address, and its apps' sign-in must keep working.
- **The authorize endpoint sends the browser to the team's address**, `<number>.<platform>/id/authorize`, the only place the member's session cookie is sent: it uses whichever sign-in methods the team allows, refuses anyone not an active member of the client's team, and returns the code to the app.
- **ID token claims**: `sub` (the G3ID user id, stable), `name`, `email` (with `email`), `team` (`frc1648`), `roles` (`admin`, `mentor`, or none), `session_type`. A kiosk PIN session never gets a token for an external app.
- **Redirect URIs** must be on the app's own Gearbox address (`https://<app>-external-<team>.<platform>/...`), so a stolen client id can't send codes elsewhere.
- **Consent**: the first time a member opens the app, ID shows what it will get (name, email, role, what it may do as them). The admin who registered it chose the scopes; a member can decline. Members can see and revoke apps on Portal's Account page.
- **Signing keys** are a G3ID secret (rotated with an overlap: two keys in `/jwks`).
- **Sign-out**: the app clears its own cookie. RP-initiated logout (`end_session_endpoint`) can come later.

As built (C.4, 7 December 2026; `workers/g3id/src/lib/oidc.ts`, `src/routes/oidc.ts`, migration `0027`): the issuer is `https://id.<platform>/api/oidc` (discovery at `/api/oidc/.well-known/openid-configuration`, then `/jwks`, `/authorize`, `/token`, `/userinfo`; through the dev gateway, `id.gearbox.localhost:8796`). `/authorize` checks the request (the client, a redirect URI on the app's own address, `response_type=code`, `openid`, PKCE S256) and sends the browser to ID's `/authorize` page on the client's team's address (`apps/g3id/src/plugins/oidc`), which signs the member in first if needed, asks `GET /api/oidc/consent` and answers `POST` (JSON only) with Allow or Don't allow; once agreed (`oidc_grants`), later sign-ins go straight back. The page refuses to work in a frame (`_headers` and a check in the page). Scopes are cut to `openid`, `profile`, `email` and those the admin chose (`EXTERNAL_APP_SCOPES` in `@g3/site-config`). Codes last a minute and are used once; access tokens an hour, opaque and stored hashed (`oidc_tokens`, with `team_id`, ready for C.6); a token stops working when its member is no longer active or open to the app. Clients are made, re-secreted and deleted by the platform at `/internal/teams/:id/oidc-clients` (`gbx_…` id, secret shown once, kept hashed); C.5 calls them. They move and are deleted with the team, and with a deleted member go their grants, codes and tokens. Signing keys: the secret `OIDC_SIGNING_KEYS` (`docs/deploy.md`); without it, sign-in for apps answers "off". Refresh tokens and client credentials came with C.6 (below).

### Box services

An external app can run its own code on the team's edge boxes, the way Shop runs `shop:print` (`docs/roadmap/edge.md`). The difference is that nobody at Gearbox has reviewed that code, so the team's admins approve what it may do, and Gearbox never stores it.

- **Naming:** `external:<slug>:<name>` (`external:stats:scale`), so it can't collide with a built-in app's services or another external app's.
- **The app's service list** is at `<server>/.well-known/gearbox/services.json` on its own server (fetched by the edge Worker with the gateway secret): for each service, its name, version, bundle address (on the same server) and SHA-256, the agent API version it was built for, what hardware it needs (`requires`), its OS permissions and its options, in the shape of a built-in manifest's `services`. The edge Worker reads it when a box asks for its list (`GET /agent/services`), at most every few minutes per app.
- **Bundles:** a box downloads a bundle through the edge Worker, as it does a built-in one; the Worker fetches it from the team's server, checks its size and SHA-256 while streaming, and passes it on. Nothing is kept on Gearbox. While the team's server is down, a box keeps running the bundle it has (the supervisor already keeps its list for a reboot offline) and can't take a new one.
- **Permissions:** an admin approves each OS permission a service asks for, when choosing its boxes, with a warning in plain words for the ones that reach the whole box (`nftables`: it can change the shop's network). The supervisor runs it like a built-in service: its own process, its own user, only the approved permissions. A new version asking for one that isn't approved yet isn't sent to the boxes until an admin approves it.
- **Updates** are automatic: a new version in the service list goes to the boxes running it; the supervisor rolls back one that keeps failing, as it does for built-in bundles.
- **Choosing boxes:** on the team's **Boxes** page (each box lists the external apps' services it runs, beside the built-in ones), and on the app's own Admin page: the platform API's `edge:boxes` lets an admin's member token list the team's boxes (name, status, hardware) and set which of them run *that app's* services and with which options, never another app's. The app draws its own page; `EdgeServices` from `@g3/ui` is the reference.
- **Calls in:** the app's server calls its own services through the platform API (`edge:own`), which goes through the edge Worker's service routing like `edgeService()`: the app names its service, never a box.
- **Calls out:** a service sending to its app (readings from a sensor) calls Edge at `/agent/services/<service>/out/…` like a built-in one; Edge checks the box runs it and forwards the call to the app's server at `<server>/gearbox/edge/<name>/…`, with the team, the box and the gateway secret. The team's server never sees box keys.
- **Removing the app** stops its services on every box (they drop out of each box's list) and forgets its approvals.

### Platform API for external apps

A small public API at `https://id.<platform>/api/connect/…`, called by the team's server with an access token, which names the team. The gateway passes it to G3ID like the sign-in callbacks it already routes there, with no session and no Origin check (it takes no cookies):

| Scope | What it allows | Built on |
| --- | --- | --- |
| `members:read` | The team's active members: id, name, role | `teamMembers` |
| `chat:dm` | DM members by user id, through the team's Slack or Discord bot | `sendMemberDM` |
| `chat:post` | Post to a channel the admin picked when registering | `sendTeamMessage` |
| `edge:shop:print` | List printers and send a print job, through Shop's `shop:print` service on whichever boxes run it | `edgeService()` (`@g3/auth`), Edge's `/internal/teams/:id/services/:service/call/*` |
| `edge:orders:lookup` | Look up a part through Orders' `orders:lookup` service | same |
| `edge:own` | Call the app's own box services (above) | same, with `external:<slug>:*` services |
| `edge:boxes` | List the team's boxes and choose which run the app's own services (with a member token, only an admin's) | Edge's box and assignment routes, limited to the app's services |

- **Two kinds of token.** A *member token* (from the OIDC sign-in) acts as that member: edge printing is then submitted as them, as Shop's is, and `edge:boxes` with it needs an admin. An *app token* (client credentials) acts as the app itself, for background jobs, and carries every scope the admin granted the app: it can DM any member, post to its channel, print, and choose boxes for its own services. Approving a service's OS permissions is never done with a token: an admin does it on the Boxes page or the app's page in Portal.
- Tokens are short-lived (an hour), opaque, stored hashed in G3ID with their team, and checked on every call; refresh tokens for member tokens only. A team that moves keeps its tokens valid (they're moved with its other G3ID rows).
- Every call is limited per app (a DM flood is the obvious abuse), and messages carry the app's name, so members can tell who sent them.
- Edge calls go through the edge Worker's service routing, like a built-in app's (`edgeService`): the app names a service, never a box. A scope is per service, and only for services the team has put on a box. Network's `network:router` (who's online, sites, usage) is never offered: that's per-student browsing data (`docs/roadmap/edge.md`).
- A team without chat or without a box gets a clear "isn't connected" answer, as built-in apps do.

As built (C.6, 7 December 2026; `workers/g3id/src/routes/connect.ts`, migration `0028`): the token endpoint also takes `refresh_token` (member tokens only: 30 days, each used once and replaced) and `client_credentials` (an app token, `oidc_tokens` with no member, carrying every scope the admin chose or those of them asked for). Routes: `GET /me` (the app, team, member or null, scopes), `GET /members` (`members:read`: id, name, roles of active members), `POST /chat/dm` (`chat:dm`: `{ userIds, text }`, up to 50 members and 1,800 characters, only the team's own; answers `sent` and `reachable`), `POST /chat/post` (`chat:post`: `{ text }`, only in the channel the admin chose, which the platform passes to the client), `GET /edge/printers` and `POST /edge/print` (`edge:shop:print`: the file is the body, PDF, text, JPEG or PNG up to 50 MB, with `printer`, `title`, `copies`, `sides`, `color`, `media` and `box` in the query; sent as the member, or as `app-<slug>` for an app token) and `POST /edge/lookup` (`edge:orders:lookup`: `{ url }`). Messages start with the app's name in bold. Limits per app, by client id: 300 calls and 30 messages a minute (`CONNECT_LIMITER`, `CONNECT_MESSAGE_LIMITER` in G3ID's `wrangler.toml`). Answers are `{ error, code }`: `invalid_token` (401), `insufficient_scope` (403), `no_chat`, `no_channel`, `no_box` (409), `rate_limited` (429). ID calls Edge's service routes itself (its own `EDGE` binding), so the gateway and `packages/auth` needed nothing new. A token stops working when its app is removed or its member can no longer open the app, and a member's refresh tokens go when they take their yes back.

## Steps

| Step | Change | Where | Status |
| --- | --- | --- | --- |
| — | Address reserved: `<app>-external-<team>` parsed in `@g3/site-config`, answered "No such app" by the gateway, never a built-in app's path, and refused as an Origin by the gateway | `packages/site-config`, `workers/gateway` | Done (one address per team) |
| C.1a | **Origin checks first**: `isAllowedOrigin` / `corsOrigin` take only the team's own origin (`teamOriginVia`) and the platform's hosts, with an isolation test case calling from an external app's origin. Small, and protects members from external apps' pages even if a request reaches a worker some other way. Every worker's `withApiPrefix()` refuses the same Origins as the gateway (403) | `packages/site-config`, `workers/gateway`, `@g3/testing/isolation` | Done |
| C.1b | **Host-only session cookie** (`ACCEPT_OLD_SESSION_COOKIE` still true: set false 7 days after release): `__Host-g3_session` on the team's address (sign-in callbacks and the console through the handoff, the old cookie switched over, dev checked, staging and `admin.g3robotics.com` alike), plus what it breaks ("A host-only session cookie" above). Its own PR, checked on staging, since it touches sign-in for every team. Updates the roadmap's notes on the cookie in the same PR | `workers/g3id`, `packages/auth`, `workers/gateway`, `workers/platform`, `packages/testing` | Done |
| C.2 | Registry: `external_apps` in the platform (slug, name, summary, server address, who can open it, scopes, the `chat:post` channel, the gateway secret encrypted with the platform's `SECRETS_KEY`), at most 10 per team. The address checks (`slugProblem`, and `externalServerUrl` in `@g3/site-config`: https on a public name, never an IP address, a local network's name or a platform host; `http://localhost` in local dev). `GET /internal/teams/:id/external-apps` gives the gateway each app's server and secret (service binding only; not in the public `GET /teams/:id`). Deleted with the team (`ON DELETE CASCADE`), moved with it (`MOVE_PLATFORM_ROWS`). No export: the platform has no team export to add it to, and the registration is shown on the app's Portal page (C.5). No routes for admins yet (C.5) | `workers/platform` | Done |
| C.3 | Gateway forwarding (`workers/gateway/src/external.ts`): the team's app by slug (the platform's `/internal/teams/:id/external-apps`, kept a minute), Gearbox's cookies (`g3_*`, `__Host-g3_*`) and identity headers stripped, `X-Gearbox-Gateway` (the secret), `X-Gearbox-Team`, `X-Forwarded-Host` and `-Proto` set, `Set-Cookie` with a `Domain` or a Gearbox name dropped and `Clear-Site-Data` dropped (its `cookies` would clear every Gearbox address's), the server address checked again (`externalServerUrl`), redirects passed back to the browser, the first-visit notice (`/.well-known/gearbox/continue` sets `__Host-g3_external_notice` for 30 days), 600 requests a minute per app (`EXTERNAL_APP_LIMITER`), 30 seconds to start answering, 25 MB per response, an error page for a server that's down (or Cloudflare's 520 to 530 for it), a moving team's apps closed and a moved team's sent to its new id's address | `workers/gateway` | Done |
| C.4 | ID as an OIDC provider: discovery, JWKS, token and userinfo on `id.<platform>`, authorize (with consent) on the team's `/id`; clients per team; kiosk sessions refused | `workers/g3id`, `apps/g3id`, `workers/gateway` | Done |
| C.5 | Portal: "Add an external app" on the Apps page, secrets shown once and rotated, tiles in the grid and All Apps drawer, Account page's list of apps a member allowed | `apps/portal`, `workers/platform`, `packages/ui` | Done |
| C.6 | Platform API at `id.<platform>/api/connect`: tokens, scopes, `members:read`, `chat:*`, `edge:*`, per-app limits | `workers/g3id`, `workers/gateway`, `workers/edge`, `packages/auth` | Done (`edge:own` and `edge:boxes` with C.8) |
| C.7 | Creator kit: a written contract, a small example app (Node or Bun with an OIDC library) and how to run it against the dev gateway (`<app>-external-<team>.gearbox.localhost:8796`) | `docs/`, `examples/` | Done: `apps/platform/docs/reference/external-apps.md` (the contract, version 1), `examples/hello-gearbox` (Node, `openid-client`); `examples/external-app` runs each endpoint by hand |
| C.8 | Box services: `external:<slug>:<name>` services from the app's `services.json`, bundles fetched through the edge Worker with size and hash checks, permission approval (and new permissions waiting for it), the Boxes page listing them, `edge:own`, `edge:boxes` and calls out to the app's server | `workers/edge`, `devices/edge-agent`, `apps/portal`, `workers/g3id` | Not started |
| C.9 | Operators' **Switch off** for an external app: console action, gateway page, OIDC client and tokens stopped, box services dropped, admins told, `operator_actions` | `workers/platform`, `apps/platform/src/console`, `workers/gateway`, `workers/g3id`, `workers/edge` | Not started |
| C.10 | Admin docs (Portal's docs: connecting an app), the public demo blocks registering one (`DEMO_BLOCKED`), terms and privacy | `apps/portal/docs`, `packages/demo`, `docs/legal/` | Not started |

## Terms and privacy

An external app sends the team's member data (names, emails, roles) to a server Gearbox doesn't run, and its box services can run anything an admin approves on the team's boxes, including reading the shop's network traffic. The terms must say the team is responsible for its external apps, what they do with that data and what their box services do, and the privacy policy must say member data reaches a team's own apps at the team's direction, with the member's consent on first sign-in. Needs a decision before C.5 is released, since it's the first step that lets a team register an app (C.4 built the sign-in, which nothing could use until then). It isn't decided yet: update `docs/legal/` before the release that carries C.5. C.1b's cookie change collects nothing new.

## Not planned

- **A path on the team's address**: an external app never shares the team's origin (above).
- **Writing or reading built-in apps' data** (Orders, Inventory, Attendance, Scouting…): an external app keeps its own data.
- **Running the app itself on an edge box**: an external app always runs on the team's own server. Its box services are the only code it puts on a box.
- **Sharing with other teams**: an external app is its own team's. Another team that wants it deploys its own copy and registers it. Later, Gearbox may host chosen apps that any team can install; that would be its own plan, next to Phase 6's variants.

## Open questions

None. Settled on 1 December 2026: one domain (the platform's), slug clashes (by `-external-` in the address), traffic (600 a minute, 25 MB), token scopes, box services, the name, sharing, built-in data and hosting on a box. Settled on 4 December 2026, for one address per team: the address stays `<app>-external-<team>`, the session cookie becomes host-only (replacing the duplicate-cookie check), and the platform API is on `id.<platform>` (see "Decisions").
