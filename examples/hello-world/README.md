# Hello World

The smallest external app for a Gearbox team, in Node and React. It shows Gearbox's team bar and signs members in by itself, the way a real app does: someone who opens it goes to ID and comes straight back signed in. ID only asks them once, to allow the app.

The contract it follows is [Building an external app](../../apps/platform/docs/reference/external-apps.md).

## Run it against local Gearbox

1. Set up and start Gearbox: `pnpm dev`, with the two local secrets in [Building an external app](../../apps/platform/docs/reference/external-apps.md#trying-it-locally).
2. Sign in as an admin at `http://1648.gearbox.localhost:8796`, then **Admin → Manage Apps → External apps → Add an external app**:
   - Web address: `hello-world` (for another, change `APP_URL` and `CALLBACK_URL` at the top of `server.tsx`; for another team, `TEAM_NUMBER`)
   - Server address: `http://localhost:3002`
3. Here:
   ```bash
   cd examples/hello-world
   npm install
   cp example.env .env   # then fill in the client ID, client secret and gateway secret
   npm start
   ```
4. Open `http://hello-world-external-1648.gearbox.localhost:8796` and **Continue** past Gearbox's notice. The first time, ID asks you to allow the app; after that you're signed in without a click.

## What's where

- `pages.tsx`: the pages, as React components. `Layout` puts Gearbox's team bar (`<gearbox-bar>`) at the top of each one.
- `server.tsx`: the server, which renders them.
  - `startSignIn` sends a visitor to ID, `finishSignIn` takes them back with their tokens, and `accessTokenOf` renews a token that ran out.
  - `teamOf` asks the platform API (`/connect/team`) for the team's name, colors and the member's apps, for the bar.
  - `cameThroughGateway` refuses anything that didn't come through Gearbox's gateway.

`npm start` runs it with [`tsx`](https://tsx.is), so there's no build step; `npm run typecheck` checks the types.

Sessions are kept in memory, so a restart signs everyone in again; a real app keeps them in its database. There's no Sign out: the app signs a member back in the moment they open it.
