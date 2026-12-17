---
hidden: true
title: Building an external app
summary: For a team writing its own app: what its server gets from Gearbox, who it's told is signed in, and what it can call.
order: 3
---

An external app is your team's own app, on your own server, that your team's members open from Gearbox like a built-in app. Gearbox gives it an address on the platform, lets only your team's members in and tells it who each one is, and lets it use your team's members, chat and edge boxes, as far as your team's admins allow. Gearbox doesn't host, review or store it.

This is the contract between Gearbox and your app: what your server gets, what it must do, and what it can call. Version 2 (9 December 2026: Gearbox signs members in, replacing OpenID Connect). To start from an example, see [Hello World](https://github.com/midtownrobotics/Gearbox/tree/public/examples/hello-world), a small app in Node and React (the team bar and the signed-in member).

## What you need

- A server reachable at a public **https** address (`https://stats.example.org`), never an IP address or a local network's name. Any language works: your app needs no sign-in of its own.
- A team admin, who adds the app at the end of [Manage Apps](team:portal/admin/apps), under **External apps**, with:
  - **Web address**: the start of its address on Gearbox. `stats` gives `https://stats-external-1648.<platform>` (`stats-external-ftc12345` for an FTC team). Lowercase letters, digits and hyphens.
  - **Server address**: your server's address. Gearbox forwards to it.
  - **Who can open it**: everyone, mentors and admins, or admins only. Nobody else gets through.
  - **What it may do**: the scopes below. Members see them the first time they open it.
  - **Channel it may post in**: where `chat:post` posts, if it may post.
- Three values, shown once when the app is added (an admin can replace either secret later):
  - **Gateway secret**: tells your server a request came through Gearbox, and so that the member it names is real.
  - **Client ID** (`gbx_…`) and **client secret**: for your app's own token (below), for work without a member.

Keep both secrets on your server only: never in a page, a repository or a log.

## Requests from Gearbox

Members open your app at its Gearbox address. Gearbox's gateway forwards each request to your server address, with the same method, path, query and body.

**Only your team's members get through.** Someone who isn't signed in to your app is sent to ID on your team's address first, signing in to Gearbox if they need to. The first time, ID shows what your app gets (their name, email, team and role, and what it may do as them), and they allow it or not; after that it goes straight on. Only your team's active members who may open the app get in, never from a kiosk. Gearbox then keeps a session for them on your app's address (a cookie your server never sees) for 30 days, and checks it on every request: it ends within a minute when they leave the team, can no longer open the app, take back their yes on their Account page, or your app is given more to do (then ID asks again). A request without one never reaches your server: a page gets the redirect, anything else `401` with `{ "code": "sign_in" }`, so a script on your page can reload it.

**It adds these headers:**

| Header | Value |
| --- | --- |
| `X-Gearbox-Gateway` | Your app's gateway secret |
| `X-Gearbox-Team` | Your team's id: `frc1648`, `ftc12345` |
| `X-Gearbox-Member` | Who's signed in, as JSON: `{ "id", "name", "email", "roles" }`. `id` is stable and the one the platform API uses; `roles` is `["admin"]`, `["mentor"]`, both or `[]`; `email` can be null. Characters beyond ASCII are written `\u00eb`, which any JSON parser reads back |
| `X-Gearbox-Token` | A member token for the platform API, acting as them (below). It lasts 15 minutes: use it while answering this request, don't keep it |
| `X-Gearbox-Theme` | `light` or `dark`: the member's choice in Gearbox, so your server can send the page in it. Missing when they haven't chosen: follow the team's `defaultTheme` |
| `X-Forwarded-Host` | The app's Gearbox host: `stats-external-1648.<platform>` |
| `X-Forwarded-Proto` | `https` (`http` only in local dev) |

**Your server must refuse a request without the right `X-Gearbox-Gateway`** (compare it in constant time), and only then trust `X-Gearbox-Member`. Anyone can find your server's address and send any header, and only the gateway knows the secret.

**It never sends:** Gearbox's cookies (any whose name starts with `g3_`, `__Host-g3_` or `__Secure-g3_`), or any `X-Gearbox-*`, `X-User-*`, `X-Team-Id`, `X-Session-Type` or `X-Forwarded-*` header a browser sent.

**On the way back:**
- A `Set-Cookie` with a `Domain` attribute, or a cookie named like Gearbox's, is dropped. Set host-only cookies (no `Domain`), `HttpOnly`, `Secure` and `SameSite=Lax`.
- `Clear-Site-Data` is dropped.
- Redirects are passed to the browser, not followed.

**Limits:** your server has 30 seconds to start answering. Each response can be up to 25 MB, and a bigger one is cut off: serve big files from your own address or storage. Each app gets 600 requests a minute, on top of Gearbox's limits per visitor. WebSockets pass through.

**Paths under `/.well-known/gearbox/`** are the gateway's: your server never gets them.

**Your app's icon** on its tile on the team's home is your `/favicon.ico`. It's the one request that reaches your server without a session, so members see it before they've opened your app: it comes without `X-Gearbox-Member`, `X-Gearbox-Token` or any cookie, and only an image of up to 256 KB is passed on (any `Content-Type` starting `image/`, a PNG at least 64 pixels square looks best). Anything else, and the tile shows your app's initial.

**Another site can't act as your members:** the gateway refuses any request but `GET`, `HEAD` and `OPTIONS`, and any WebSocket, that comes from a page that isn't your app's (another team's app included). So a `GET` must never change anything.

**Calls from outside Gearbox** (a webhook from another service) can't come through the gateway, since nobody is signed in: give them your server's own address.

**Never ask for a Gearbox password**, or show a page that looks like Gearbox's sign-in. Your app has no sign-in or sign-out of its own: members sign out of it on their Account page, under Apps you allowed.


## The platform API

`https://id.<platform>/api/connect`, called by **your server** with an access token in `Authorization: Bearer <token>`. The token says which team, so the address is the same for every team. Answers are JSON, never cached.

**Two kinds of token:**
- A **member token**, the gateway's `X-Gearbox-Token` on each request, acts as that member. It has every scope the admins gave the app, which the member allowed, and lasts 15 minutes. A token stops working when they leave the team, can no longer open the app, take back their yes, or the app is removed.
- An **app token** acts as your app, for work without a member (a nightly job, a webhook). Get one with `POST https://id.<platform>/api/connect/token`, a form with `grant_type=client_credentials` and optionally `scope`, and your client ID and secret (HTTP Basic, or `client_id` and `client_secret` in the form). It answers `{ access_token, token_type, expires_in, scope }`: an hour, with every scope the admins gave the app, or those you ask for. Ask for a new one when it runs out.

**Scopes:**

| Scope | What it allows |
| --- | --- |
| `members:read` | The team's active members |
| `chat:dm` | Direct messages to members, from your team's Slack or Discord bot |
| `chat:post` | Posts in the channel your team's admins chose |
| `edge:shop:print` | Your team's printers, through Shop's printing on its boxes |
| `edge:orders:lookup` | Part lookup, through Orders' lookup on your team's boxes |
| `edge:own` | Calls to your app's own services on your team's boxes |
| `edge:boxes` | Your app's own services, and choosing which of your team's boxes run them (with a member token, only an admin's) |

**Routes:**

| Route | Scope | Send | Answer |
| --- | --- | --- | --- |
| `GET /me` | any | | `{ app: { id, slug, name }, team, member: { id, name, roles } \| null, scopes }` (`member` is null for an app token) |
| `GET /team` | any | | Your team as its pages show it, for your app's own bar and colors (below) |
| `GET /members` | `members:read` | | `{ members: [{ id, name, roles }] }`, by name |
| `POST /chat/dm` | `chat:dm` | `{ userIds, text }`: 1 to 50 member ids, up to 1,800 characters | `{ sent, reachable }`: members who got it, and members with the team's chat linked |
| `POST /chat/post` | `chat:post` | `{ text }`, up to 1,800 characters | `{ ok: true }` |
| `GET /edge/printers` | `edge:shop:print` | | `{ boxes, printers: [{ name, …, box, boxName }], unavailable }` |
| `POST /edge/print` | `edge:shop:print` | The file as the body (`Content-Type` `application/pdf`, `text/plain`, `image/jpeg` or `image/png`, up to 50 MB). Query: `printer`, `title`, `copies` (1 to 50), `sides`, `color`, `media`, `box` (all optional: without them, the first connected box's default printer) | `{ ok: true, jobId, printer, box, alerts }` |
| `POST /edge/lookup` | `edge:orders:lookup` | `{ url }`: a part's page | The part's name, price and number, as Orders shows them |
| `GET /edge/boxes` | `edge:boxes` | | `{ boxes: [{ id, name, connected }], services: [{ id, name, label, external: { version, running, permissions }, assigned: [{ boxId, options }] }] }` |
| `PUT /edge/boxes/:name` | `edge:boxes` | `{ boxIds, options }`: options by box id, then by option key | `{ ok: true }`, or 409 `needs_approval` until an admin approves what the service asks for |
| `ANY /edge/own/:name/…` | `edge:own` | Anything, up to 10 MB; `?box=` for one box of several | Your service's own answer. `X-Gearbox-Member` tells it who it's for (empty for an app token) |

`GET /team` answers:

```json
{
  "id": "frc1648", "label": "Team 1648", "number": 1648,
  "name": "Gearheads", "shortName": "G3",
  "home": "https://1648.<platform>/",
  "avatar": "https://www.thebluealliance.com/avatar/2026/frc1648.png",
  "font": "Agency FB", "defaultTheme": "system",
  "colors": {
    "light": { "page": "#…", "surface": "#…", "inset": "#…", "line": "#…", "text": "#…", "muted": "#…", "accent": "#…", "fill": "#…", "onFill": "#…" },
    "dark": { "…": "the same keys" }
  },
  "links": [{ "key": "publicSite", "name": "Public site", "url": "https://…" }],
  "apps": [{ "key": "orders", "name": "Orders", "url": "https://1648.<platform>/orders", "external": false }]
}
```

- `colors`: each theme's page, card (`surface`), inset, border (`line`), text and muted text colors, the team's color (`accent`), the fill of buttons in it (`fill`) and the text on that fill (`onFill`). Follow `defaultTheme` (`system`, `light` or `dark`) unless your app lets members choose.
- `avatar` is null unless the team shows its avatar as its logo.
- `links`: the links on the team's home that it shows, its own ones too.
- `apps`: the apps on the team's home, in its order, with your team's other external apps (`external: true`, `key` `external:<web address>`) that the token's member can open. An app token gets only those open to everyone. `apps` is null if Gearbox couldn't say just then; link to `home` instead.

Messages are written in Gearbox's chat format, Discord's Markdown (`**bold**`, `[label](https://…)`). Gearbox puts a small line on top saying they come from an external app. Only your team's members get a DM. A print with a member token is sent as that member, and with an app token as `app-<web address>`.

**Errors** are `{ error, code }`, with `error` a sentence you can show:

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | Something sent is missing or wrong |
| 401 | `invalid_token` | The token is wrong or has run out: use the newest request's, or get a new app token |
| 403 | `insufficient_scope` | The token doesn't have this route's scope |
| 409 | `no_chat`, `no_channel`, `no_box` | Your team hasn't connected Slack or Discord, the admins haven't chosen a channel, or no box runs the service |
| 413, 415 | `too_large`, `invalid_request` | The file is too big, or a kind that can't be printed |
| 429 | `rate_limited` | Too many calls: wait a minute (`Retry-After`) |
| 403 | `admins_only` | Choosing boxes with a member token needs an admin |
| 422, 502 | `not_posted`, `not_printed`, `not_found` | Slack, Discord or the box didn't do it, or the part's page couldn't be read |

**Limits**, for each app: 300 calls a minute, and 30 messages a minute (DMs and posts together).

## The team bar

Gearbox serves its own apps' bar, the very same one, for the top of your pages on your app's own address, so your app looks like the team's other apps and changes with them. It has the menu (the team's home and apps), the wordmark (the team's short name and your app's name, in the team's font), your pages across the bar, "Hello, name!" and the light/dark switch. On a phone your pages move into the menu. The menu ends with a small note that your app is an external app, not endorsed by, hosted by, or affiliated with Gearbox. Your server doesn't host it, and it works with any framework or none:

```html
<script src="/.well-known/gearbox/bar.js" defer></script>

<gearbox-bar app-name="Robot Stats" member="Ada Lovelace">
  <a href="/">Scores</a>
  <a href="/teams">Teams</a>
  <a href="/admin">Admin</a>
  <script type="application/json">{ …your GET /connect/team answer… }</script>
</gearbox-bar>
```

- `app-name`: your app's name, after the team's short name (unless the team turned that off in Appearance).
- The `<a>` links inside are your pages. The bar marks the one the address is under. Mark it yourself with `aria-current="page"` if that guesses wrong, and change the links any time.
- `icon`: your app's icon (an image address, square). The team's logo takes its place when the team shows one.
- `member`: who's signed in (`X-Gearbox-Member`'s `name`), for "Hello, name!".
- `help`: where your own help is, as **Need help?** in the menu.
- The JSON inside is `GET /connect/team` with the member's token (`X-Gearbox-Token`), so the menu lists the apps they can open. In script you can set it instead: `document.querySelector("gearbox-bar").team = answer`. Without it, the bar loads the team's look from `/.well-known/gearbox/team.json` (the same answer, with `apps` null) and has no app list.
- Light and dark: the bar follows the member's choice in Gearbox (the team's default, or the device's, until they choose) and has a button to switch. Switching there switches every Gearbox app too, and the other way round. In script, `bar.setTheme("dark")` does the same. The theme showing is `<html data-theme="light|dark">`, and the page gets a `g3-theme-changed` event whenever it changes. The choice is kept in the member's browser, so your server can't change it, but it reads it in `X-Gearbox-Theme`.

The bar also puts the team's colors for the theme it shows on your page, as CSS variables, so your styles can use them: `--gearbox-page`, `--gearbox-surface`, `--gearbox-inset`, `--gearbox-line`, `--gearbox-text`, `--gearbox-muted`, `--gearbox-accent`, `--gearbox-fill` and `--gearbox-on-fill`. For example `body { background: var(--gearbox-page); color: var(--gearbox-text) }` and `button { background: var(--gearbox-fill); color: var(--gearbox-on-fill) }`. The bar's own styles are all named `g3-…`, and your page's title and icon are left alone.

**Fitting in with the team's apps:**
- Use the team's colors from the variables, never your own brand color: red only for errors and deleting, green for done.
- Cards on `--gearbox-surface` with a `--gearbox-line` border and rounded corners, on a `--gearbox-page` background.
- Say "Sign in" and "Sign out", never "Log in". Keep page text short and about what the member does.
- Your pages must work on a phone without scrolling sideways.

## Box services

Your app can bring its own services for your team's edge boxes: code that runs on a box, such as reading a scale or a sensor. Gearbox doesn't review them, so a team admin approves what each may do before it runs, on the box's page in Portal. A box runs them once its agent is up to date (**Update** on the Boxes page); until then, they're listed but don't start.

**The list.** Your server answers `GET /.well-known/gearbox/services.json` (with the gateway secret, from Gearbox, not through the gateway) with:

```json
{
  "services": [
    {
      "name": "scale",
      "label": "Scale",
      "summary": "Reads the shop's scale.",
      "version": "1.2.0",
      "bundle": "/bundles/scale-1.2.0.js",
      "sha256": "…64 hex digits…",
      "size": 18342,
      "api": 1,
      "boxes": "one",
      "needs": [],
      "permissions": ["usb"],
      "options": [{ "key": "port", "label": "Serial port", "env": "EDGE_SCALE_PORT", "default": "/dev/ttyUSB0" }],
      "screens": [{ "name": "weight", "label": "Scale", "summary": "The weight on the scale, big.", "path": "/screen/weight", "input": "none" }]
    }
  ]
}
```

- `name`: lowercase letters, digits and hyphens. `version`: any version text. Up to 10 services.
- `bundle`: an address on your own server, and its exact `size` (up to 20 MB) and `sha256`. A box downloads it through Gearbox, which checks both and keeps nothing.
- `api`: the box's service API the bundle is built for (`1`).
- `boxes`: `one` (one box at a time) or `many`.
- `needs`: what a box needs, so admins see a box that seems to lack it: `two network ports`, `cups`, `gpio`, `audio`. The service's `screens` aren't offered on such a box.
- `permissions`: what it does on the box: `gpio`, `audio`, `usb`, `serial`, `camera`, `printers`, `network` (the shop network's firewall). An admin approves each.
- `options`: settings for each box, given to the service as environment variables (`EDGE_` and capitals).
- `screens` (optional, up to 5): pages the service serves for a box's displays. `path` is `/screen` or under it, on the service; `input` is `touch` (people use it on a touchscreen) or `none`.

Gearbox reads the list again every few minutes. A new version that asks for nothing new goes to the boxes by itself; one that asks for a new permission waits for an admin, and the version approved before keeps running.

**What a bundle is.** One JavaScript file the box runs with Bun, as a user of its own. It serves HTTP on the Unix socket named in `EDGE_SERVICE_SOCKET`, and answers `GET /__status` with JSON. If `EDGE_SERVICE_API` isn't the API it was built for, it exits with code 3, and the box says to update its agent. It gets its options and nothing else of the box's: not its key, not other services' files. It can keep files in the folder named in `STATE_DIRECTORY`, which is removed with the service. It sends calls out through the socket named in `EDGE_AGENT_SOCKET`, at `/out/<path>`. If it stops, the box starts it again; a new version that keeps stopping goes back to the one before, and that version isn't tried again on that box.

**Calls in.** Your server calls a service with `edge:own`: `/connect/edge/own/<name>/<path>` reaches it on its box.

**Calls out.** A service's calls out go to your app through Gearbox, which forwards it to your server at `/gearbox/edge/<name>/<path>`, with your gateway secret, `X-Gearbox-Team` and `X-Gearbox-Box` (the box's id). Answer within 10 seconds, up to 1 MB. Paths under `/gearbox/` are only for Gearbox: your app's address never forwards them from a browser, so a call there with your gateway secret came from Gearbox.

**Choosing boxes.** Admins choose on the box's page in Portal, or your app's own pages can with `edge:boxes`.

**Screens.** An admin can show one of a service's `screens` on a display plugged into a box that runs it (**Displays** on the box's page). The box shows the page full screen and reaches the service only at `/screen` and below, so put everything the page loads there. The page isn't signed in to Gearbox, and anyone near the display can see it. Only the screens of a version an admin approved are offered, and only on a box that seems to have what the service `needs`.

## Trying it locally

Run Gearbox (`pnpm dev`), with `SECRETS_KEY` in `workers/platform/.dev.vars` (`openssl rand -base64 32`). Then:

1. Sign in as an admin at `http://1648.gearbox.localhost:8796` and add the app, with server address `http://localhost:<port>` (only local dev takes `http` and `localhost`).
2. Run your server with the gateway secret (and the client ID and secret, for an app token), with the platform API at `http://id.gearbox.localhost:8796/api/connect`.
3. Open `http://<web address>-external-1648.gearbox.localhost:8796`. The gateway keeps the team's apps for a minute, so a new app can answer "No such app" until then.

## What your team is responsible for

Your app is your team's: Gearbox doesn't check its code or what it does with what it's given. What it keeps about members, how long and who sees it is up to your team, and members should be told.
