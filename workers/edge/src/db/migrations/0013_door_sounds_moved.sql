-- Door sounds moved out of Gearbox into G3's own external app (G3 Extras), which runs them as its
-- own box service: Network no longer has `network:door-sounds`, so no box runs it.
DELETE FROM edge_service_boxes WHERE service = 'network:door-sounds';
