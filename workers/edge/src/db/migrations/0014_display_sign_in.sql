-- A screen that needs someone signed in (an app's page with `session: "display"`: Attendance's QR
-- codes, Pit's Monitor) opens ID's /auth/display with this token, which ID asks Edge about. A new
-- one each time the display is saved; null for a screen that signs nothing in.
ALTER TABLE edge_box_displays ADD COLUMN sign_in_token TEXT;
