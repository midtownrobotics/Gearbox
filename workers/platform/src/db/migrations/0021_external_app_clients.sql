-- Each external app's sign-in client in G3ID (docs/roadmap/connections.md, C.5): made when an admin
-- registers the app on Portal's Apps page. Its id isn't secret (the app's server sends it with
-- every sign-in); the client secret is kept only by G3ID, hashed.
ALTER TABLE external_apps ADD COLUMN client_id TEXT;
