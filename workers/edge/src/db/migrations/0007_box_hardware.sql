-- What each box has (docs/roadmap/edge.md, E.4): its agent reports it when it starts and every
-- few hours (POST /agent/hardware), as JSON: architecture, board, OS, network ports, GPIO, sound
-- cards, CUPS and USB devices. Shown on the Boxes page; later, services a box can't run are grayed
-- out (E.5).
ALTER TABLE edge_boxes ADD COLUMN hardware TEXT;
ALTER TABLE edge_boxes ADD COLUMN hardware_at INTEGER;
