# Test external app

For starting an app of your own, see `examples/hello-world` (or `examples/hello-gearbox`) and `apps/platform/docs/reference/external-apps.md`. This one is for trying Gearbox's side: every endpoint, by hand.

A small app for trying a team's external apps locally (`docs/roadmap/connections.md`): Gearbox's dev gateway forwards to it, and members sign in to it through ID's OpenID Connect. One file, no dependencies, Node 22 or later.

Its page shows what the gateway sent (the gateway secret checked, the team, the address, that no Gearbox cookie got through), who's signed in, the ID token's claims (its signature checked against ID's keys) and whether the access token still works.

## Run it

1. **Local secrets** (once): ID needs `OIDC_SIGNING_KEYS` in `workers/g3id/.dev.vars` (`pnpm --filter @g3/worker-g3id oidc:key`), and the platform needs `SECRETS_KEY` in `workers/platform/.dev.vars` (`openssl rand -base64 32`). Restart `pnpm dev` after adding them.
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
5. Open `http://stats-external-1648.gearbox.localhost:8796/` (or its tile on the home page). The gateway shows its notice first; **Continue**. The gateway remembers the team's apps for a minute, so a new app can say "No such app" until then.
6. **Sign in with Gearbox**: ID asks you to allow the app, then sends you back signed in.

Settings (environment): `PORT` (3000), `ISSUER` (`http://id.gearbox.localhost:8796/api/oidc`), `SCOPE` (`openid profile email`; add Gearbox scopes the admin chose, like `members:read`), `LOCALHOST` (where `*.localhost` names are, `127.0.0.1`).

## API

The **API** page (linked from the app's page) has a form for each endpoint: ID's token endpoint (an app token, refreshing yours), userinfo, and the platform API (`/connect/me`, the team, members, DMs, a post in the app's channel, printers, printing, part lookup). **Run** shows the answer right under the endpoint (status, time, what was sent, and the JSON with a Copy button). The search box (press `/`) filters endpoints by name, path or scope. Every page has Gearbox's team bar (`/.well-known/gearbox/bar.js`, from the gateway), given the member's `/connect/team` answer once you're signed in. Calls go as you (your sign-in's token) or as the app (run **App token** first). **Sign in asking for every scope** gets a member token with the scopes the admin gave the app.

## Things to try

- **Don't allow** on ID's page: back at the app with `access_denied`.
- **Sign in again**: straight back, without being asked.
- **Account page → Apps you allowed → Remove**, then **Ask ID again (userinfo)**: the token no longer works, and the next sign-in asks again.
- Set the app to **Admins only** and sign in as a member who isn't: ID refuses.
- **New client secret**: sign-in fails until you restart the app with the new one. **New gateway secret**: the page says the secret doesn't match.
- **Remove** the app: its address says "No such app" (within a minute).
- Open `http://localhost:3000` directly: the page says it didn't come through the gateway.
