-- Printing and part lookup belong to Shop and Orders now (docs/roadmap/edge.md, E.6): their ids
-- follow, so the boxes chosen for them keep running them.
UPDATE edge_service_boxes SET service = 'shop:print' WHERE service = 'edge:print';
UPDATE edge_service_boxes SET service = 'orders:lookup' WHERE service = 'edge:lookup';
