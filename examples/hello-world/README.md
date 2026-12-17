# Hello World

The smallest external app for a Gearbox team, in Node and React. It shows Gearbox's team bar and greets the signed-in member. It has no sign-in of its own: Gearbox's gateway lets only the team's members through, and tells the app who each one is.

The contract it follows is [Building an external app](../../apps/platform/docs/reference/external-apps.md).

## Run it against local Gearbox

1. Set up and start Gearbox: `pnpm dev`, with the local secret in [Building an external app](../../apps/platform/docs/reference/external-apps.md#trying-it-locally).
2. Sign in as an admin at `http://1648.gearbox.localhost:8796`, then **Admin → Manage Apps → External apps → Add an external app**:
   - Web address: `hello-world`
   - Server address: `http://localhost:3002`
3. Here:
   ```bash
   cd examples/hello-world
   npm install
   cp example.env .env   # then fill in the gateway secret
   npm start
   ```
4. Open `http://hello-world-external-1648.gearbox.localhost:8796`. The first time, ID asks you to allow the app; after that it opens straight away.

## What's where

- `pages.tsx`: the pages, as React components. `Layout` puts Gearbox's team bar (`<gearbox-bar>`) at the top of each one.
- `server.tsx`: the server, which renders them.
  - `cameThroughGateway` refuses anything that didn't come through Gearbox's gateway.
  - `memberOf` reads who's signed in from the gateway's `X-Gearbox-Member` header.
  - `teamOf` asks the platform API (`/connect/team`) for the team's name, colors and the member's apps, for the bar, with the member's token from `X-Gearbox-Token`.

`npm start` runs it with [`tsx`](https://tsx.is), so there's no build step; `npm run typecheck` checks the types.
