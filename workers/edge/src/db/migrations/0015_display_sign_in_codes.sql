-- A display's sign-in token becomes a one-time code (docs/roadmap/edge.md E.12): good for 15
-- minutes and used up by ID's first sign-in with it. A display that's still signed in keeps it (its
-- address doesn't change); one that isn't gets a new code when its box next asks. Tokens from
-- before this count as spent, so every signed-out display gets a code.
ALTER TABLE edge_box_displays ADD COLUMN sign_in_code_expires_at INTEGER;
ALTER TABLE edge_box_displays ADD COLUMN sign_in_code_used_at INTEGER;
