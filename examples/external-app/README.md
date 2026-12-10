# Test external app

For starting an app of your own, see `examples/hello-world` and `apps/platform/docs/reference/external-apps.md`. This one is for trying Gearbox's side: every endpoint, by hand.

A small app for trying a team's external apps locally (`docs/roadmap/connections.md`): Gearbox's dev gateway signs members in and forwards to it. One file, no dependencies, Node 22 or later.

Its page shows what the gateway sent: the gateway secret checked, the team, the member (`X-Gearbox-Member`), their token (`X-Gearbox-Token`), the address, and that no Gearbox cookie got through.

## Run it

1. **Local secret** (once): the platform needs `SECRETS_KEY` in `workers/platform/.dev.vars` (`openssl rand -base64 32`). Restart `pnpm dev` after adding it.
2. `pnpm dev`, and sign in as an admin at `http://1648.gearbox.localhost:8796`.
3. **Admin → Manage Apps → External apps → Add an external app**:
   - Web address: `stats`
   - Server address: `http://localhost:3000`
   - anything for the rest
4. Start the app, with the client ID, client secret and gateway secret it showed:
   ```bash
   CLIENT_ID=gbx_… CLIENT_SECRET=… GATEWAY_SECRET=… node examples/external-app/server.mjs
   ```
   Or start it with none (`node examples/external-app/server.mjs`) and paste them into the form on its page; it saves them in `.secrets.json` beside it (kept out of git) for the next start.
5. Open `http://stats-external-1648.gearbox.localhost:8796/` (or its tile on the home page). The first time, ID asks you to allow the app, then sends you back signed in. The gateway remembers the team's apps for a minute, so a new app can say "No such app" until then.

Settings (environment): `PORT` (3000), `ID_API` (`http://id.gearbox.localhost:8796/api`; also **ID's API** on the setup form, saved with the secrets, for trying it on staging: `https://id-dev.g3robotics.com/api`), `LOCALHOST` (where `*.localhost` names are, `127.0.0.1`). The environment wins over what's saved.

## API

The **API** page (linked from the app's page) has a form for each endpoint: the app's own token (`/connect/token`) and the platform API (`/connect/me`, the team, members, DMs, a post in the app's channel, printers, printing, part lookup, and the app's own box service). **Run** shows the answer right under the endpoint (status, time, what was sent, and the JSON with a Copy button). The search box (press `/`) filters endpoints by name, path or scope. Every page has Gearbox's team bar (`/.well-known/gearbox/bar.js`, from the gateway), given the member's `/connect/team` answer. Calls go as you (the gateway's `X-Gearbox-Token`, with every scope the admin gave the app) or as the app (run **App token** first).

## Box service

The app brings one service for the team's edge boxes, **Hello** (`services/hello.mjs`: one plain JavaScript file the box runs with Bun, no build step). The server lists it at `/.well-known/gearbox/services.json` and serves the file at `/bundles/hello-<version>.js`, both only with the gateway secret; the version carries the file's hash, so an edit reaches the boxes the next time Gearbox reads the list (at most every 5 minutes). It asks for no permissions, so choosing its boxes needs no approval.

- **Choose its boxes**: on the team's **Boxes** page, a box's page lists it; or on the API page, **The app's services and the team's boxes** for the box ids, then **Choose the boxes that run Hello** (`edge:boxes`; as you, only an admin). Each box can have its own greeting (`EDGE_HELLO_GREETING`).
- **Calls in**: **Say hello to the service** (`edge:own`) reaches it on its box.
- **Its screen**: the service serves a page for the box's displays at `/screen` (its greeting, the box's name and a clock), listed in `services.json` as **Hello screen**. On a box's page that runs Hello, under **Displays**, choose **Hello screen** (after the app's name) for a display.
- **Calls out**: the service tells the app when it starts, and **Ask the service to report** makes it send a report. Gearbox forwards them to `/gearbox/edge/hello/…` here; the home page lists the last ten. The server takes them only with the gateway secret and `X-Gearbox-Box`; the gateway never forwards a browser's request under `/gearbox/`, so they can only come from Gearbox.

A box runs it only with its sandbox installed, so on a real box: the mock agent in local dev doesn't. To try the file on its own:

```bash
EDGE_SERVICE_API=1 EDGE_SERVICE_SOCKET=/tmp/hello.sock bun examples/external-app/services/hello.mjs
curl --unix-socket /tmp/hello.sock "http://box/hello?name=Ada"
curl --unix-socket /tmp/hello.sock "http://box/screen"
```

## Things to try

- **Don't allow** on ID's page: back at the team's home, and the app gets nothing.
- **Account page → Apps you allowed → Remove**, then reload the app: you're signed out of it, and ID asks again.
- Give the app another scope on Manage Apps, then reload it a minute later: ID asks you again, with the new item.
- Set the app to **Admins only** and open it as a member who isn't: ID refuses, within a minute for a session already open.
- Open it in a private window: the gateway sends you to sign in first; the app's server never sees the visit.
- **New client secret**: **App token** fails until you paste the new one. **New gateway secret**: the page says the secret doesn't match, and shows nobody signed in.
- **Remove** the app: its address says "No such app" (within a minute).
- Open `http://localhost:3000` directly: the page says it didn't come through the gateway.
