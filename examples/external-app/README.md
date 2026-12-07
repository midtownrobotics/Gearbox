# Test external app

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
   Or start it with none (`node examples/external-app/server.mjs`) and paste them into the form on its page; they're kept until it stops.
5. Open `http://stats-external-1648.gearbox.localhost:8796/` (or its tile on the home page). The gateway shows its notice first; **Continue**. The gateway remembers the team's apps for a minute, so a new app can say "No such app" until then.
6. **Sign in with Gearbox**: ID asks you to allow the app, then sends you back signed in.

Settings (environment): `PORT` (3000), `ISSUER` (`http://id.gearbox.localhost:8796/api/oidc`), `SCOPE` (`openid profile email`; add Gearbox scopes the admin chose, like `members:read`), `LOCALHOST` (where `*.localhost` names are, `127.0.0.1`).

## Tests

The **Tests** page (linked from the app's page) has a button for each check, and **Run all**:

- **ID: OpenID Connect**: discovery, the keys, userinfo, and the refusals (a wrong secret, a made-up or reused code, a redirect elsewhere, no PKCE, an unknown app).
- **Platform API** (`/api/connect`): an app token, `/me`, `/members`, refreshing your token, a DM to yourself, a post in the app's channel, printers, printing and part lookup. Each passes either way the admin set the app up: with the scope it should work (or say there's no chat or box), without it it should be refused. Run all skips the ones that send a message or print. For a member token with the app's scopes, sign in with the first browser test, or set `SCOPE`.
- **Gateway**: what reaches the app when a client fakes Gearbox's headers and cookies.
- **In the browser**: cookies the app sets, a redirect, `Clear-Site-Data`, a too-big and a too-slow answer, and a call from the app's page to the team's API with your cookies.

## Things to try

- **Don't allow** on ID's page: back at the app with `access_denied`.
- **Sign in again**: straight back, without being asked.
- **Account page → Apps you allowed → Remove**, then **Ask ID again (userinfo)**: the token no longer works, and the next sign-in asks again.
- Set the app to **Admins only** and sign in as a member who isn't: ID refuses.
- **New client secret**: sign-in fails until you restart the app with the new one. **New gateway secret**: the page says the secret doesn't match.
- **Remove** the app: its address says "No such app" (within a minute).
- Open `http://localhost:3000` directly: the page says it didn't come through the gateway.
