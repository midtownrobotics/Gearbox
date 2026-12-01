---
title: Edge
summary: Optional boxes in your shop that run its network, printing, part lookup, a shared drive and more.
order: 18
preview: Edge isn't ready for other teams yet. You're welcome to try it, but it may not work with your setup, and we can't promise help or fixes.
---

Edge is for teams with an **edge box**: a small computer in the shop (an Orange Pi 5 today) that sits between the shop's devices and its internet connection. Most teams don't have one, and every other app works without it.

With a box connected, your team gets:

- **Network:** data used by each device and site, against a monthly cap, with blocklists and exceptions
- **Printing:** Shop's drawings and files print on the shop's printers (set up in Shop)
- **Part lookup:** Orders fills in a part's details from links it can't read by itself, such as Amazon, McMaster-Carr and DigiKey (REV and Shopify stores work without a box)
- **Drive:** a shared drive on the shop network for big files
- **Door sounds:** a sound when the shop door opens

## Who does what

Network and site data, blocking and the boxes are for admins: site data is members' browsing, so only admins see it.

## Pages

| Page | What it's for |
| --- | --- |
| Overview, Clients, Sites | Data used: in total, by device and by site, for any range of days |
| Controls | Admins: blocklists, exceptions and DNS hardening |
| Drive | A link to the shop drive |
| Door Sounds | Admins: the sounds the door plays |
| Suggest a sound | Members: send a sound for the door, for an admin to approve |
| Services | Admins: choose which boxes run each service, and their options |
| Boxes | Admins: add boxes, update them, and check each one's connection, services and hardware |
