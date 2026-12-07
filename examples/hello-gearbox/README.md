# Hello Gearbox

A small external app for a Gearbox team, to start yours from. It signs members in with ID (OpenID Connect, through [`openid-client`](https://github.com/panva/openid-client)), lists their team's members, sends them a DM as themselves and posts in the team's channel as the app. It checks each request came through Gearbox's gateway, and refuses forms from other pages.

The contract it follows (headers, sign-in, the platform API, limits) is [Building an external app](../../apps/platform/docs/reference/external-apps.md) (on the docs site under Reference).

## Run it against local Gearbox

1. Set up and start Gearbox: `pnpm dev`, with the two local secrets in [Building an external app](../../apps/platform/docs/reference/external-apps.md#trying-it-locally).
2. Sign in as an admin at `http://1648.gearbox.localhost:8796`, then **Admin → Manage Apps → External apps → Add an external app**:
   - Web address: `hello`
   - Server address: `http://localhost:3001`
   - What it may do: **See your team's members…**, **Send messages to your team's members…** and **Post in a channel…**, with a channel
3. Here:
   ```bash
   cd examples/hello-gearbox
   npm install
   cp example.env .env   # then fill in the client ID, client secret and gateway secret
   npm start
   ```
4. Open `http://hello-external-1648.gearbox.localhost:8796`, **Continue** past Gearbox's notice, and **Sign in with Gearbox**.

For a real server: an https address, `APP_URL` its Gearbox address (`https://hello-external-1648.<platform>`), `ISSUER` `https://id.<platform>/api/oidc`, and sessions kept somewhere that survives a restart.

## What's where

All in `server.mjs`:

- `fromGateway`: refuses requests without the gateway secret.
- `login` and `callback`: sign-in, with PKCE, state and a nonce.
- `memberToken`: the member's access token, refreshed when it runs out.
- `appAccessToken`: the app's own token (client credentials).
- `platform`: calls to the platform API.
- `fromOwnPage`: refuses a form sent from another site's page.
