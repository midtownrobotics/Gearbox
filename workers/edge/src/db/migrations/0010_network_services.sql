-- Network, the shop drive and door sounds belong to the Network app now (docs/roadmap/edge.md,
-- E.7): their ids follow, so the boxes chosen for them keep running them. Their data stays in the
-- net_* tables here until Network has copied every team's (its src/lib/import.ts).
UPDATE edge_service_boxes SET service = 'network:router' WHERE service = 'edge:network';
UPDATE edge_service_boxes SET service = 'network:drive' WHERE service = 'edge:drive';
UPDATE edge_service_boxes SET service = 'network:door-sounds' WHERE service = 'edge:switch';
