# Hello World

The smallest external app for a Gearbox team: one file you can read top to bottom. It shows Gearbox's team bar and signs members in by itself, the way a real app does: someone who opens it goes to ID and comes straight back signed in. ID only asks them once, to allow the app.

For more (the platform API: members, messages, posting as the app), see [`examples/hello-gearbox`](../hello-gearbox). The contract is [Building an external app](../../apps/platform/docs/reference/external-apps.md).

## Run it against local Gearbox

1. Set up and start Gearbox: `pnpm dev`, with the two local secrets in [Building an external app](../../apps/platform/docs/reference/external-apps.md#trying-it-locally).
2. Sign in as an admin at `http://1648.gearbox.localhost:8796`, then **Admin → Manage Apps → External apps → Add an external app**:
   - Web address: `hello`
   - Server address: `http://localhost:3002`
3. Here:
   ```bash
   cd examples/hello-world
   npm install
   cp example.env .env   # then fill in the client ID, client secret and gateway secret
   npm start
   ```
4. Open `http://hello-external-1648.gearbox.localhost:8796` and **Continue** past Gearbox's notice. The first time, ID asks you to allow the app; after that you're signed in without a click.

## What's in `server.mjs`

- **Settings**: from `.env`.
- **Signing in**: `startSignIn` sends a visitor to ID, `finishSignIn` takes them back with their tokens, `accessTokenOf` renews a token that ran out.
- **The team**: `teamOf` asks the platform API (`/connect/team`) for the team's name, colors and the member's apps.
- **Pages**: `showPage` with `teamBar` (`<gearbox-bar>`), and `homePage`.
- **The server**: refuses anything that didn't come through Gearbox's gateway (`cameThroughGateway`).

Sessions are kept in memory, so a restart signs everyone in again; a real app keeps them in its database. There's no Sign out: the app signs a member back in the moment they open it.
