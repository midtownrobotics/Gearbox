---
title: Match logs
summary: An edge box copies the robot's AdvantageKit logs off the roboRIO after each match, and keeps them in Pit.
order: 4
pages: /logs /logs/advantagescope
---

The **Match log downloader** runs on one of your team's edge boxes, in the pit cart. When the box is on the robot's network, it copies the robot's AdvantageKit match logs off the roboRIO, names them by match, and uploads them to Pit. Nobody has to start it.

Match logs need edge boxes: while your team has them off, [Logs](team:pit/logs) says so. A team admin turns them on on the home's **Integrations** page, then adds a box on **Boxes**.

## Set it up

1. The box needs two network connections: one to the robot and one to the internet. At an event, cable the robot's radio to the box's Ethernet and put the box on the venue's wifi or a phone's hotspot. In the shop, the box can join the robot's wifi and reach the internet over Ethernet.
2. Set the box's robot connection so it never becomes the box's internet route (the home's Edge boxes guide shows how). Otherwise uploads stop when the robot's cable goes in.
3. A team admin chooses the box under **Match log downloader** on Pit's [Admin](team:pit/admin) page. A spare box can run it too. Logs stay on a box for 14 days after they upload; change that beside the box there.

Each box shows on Logs with what it's doing: online, robot connected, copying, uploading, and anything to fix on the box. To stop a box, choose it again under **Match log downloader** on Admin, or remove it on the box's page.

## The logs

Logs lists every log by event, for anyone signed in to download. Admins delete them.

- Each team keeps at most 20 logs. On Logs, choose what happens when you're full: **Don't save new ones** (the default), or **Delete the oldest logs**. With cleanup on, logs over six months old go first, followed by the oldest remaining logs if needed to reach 18 stored logs. Recent logs can also be removed. The team-wide **Keep files and stop uploads at the cap** choice on the home's **Admin → Storage** page overrides this: logs stay on the box and automatic deletion stops.
- Each box's card on Logs lists the logs on it that need you. A log over 40 MB (compressed) waits on the box until it's trimmed: mentors and admins choose **Trim**, which suggests from just before the robot was first enabled to just after it was last disabled. The file on the box is never cut.
- When Pit already has a different copy of a log (same match, another size), the box keeps its copy and doesn't upload it. To replace Pit's copy, delete it on Logs, then choose **Upload again** beside it on the box's card. **Upload again** also sends a log you deleted from Pit, while it's still on the box.
- **Export and delete all** downloads everything as one zip, then offers to delete them.

## AdvantageScope

**Open AdvantageScope** on Logs, or **Open in AdvantageScope** beside a log, opens Mechanical Advantage's AdvantageScope in Pit, with your team's match logs to choose from at the top. Its layout is saved for the whole team. It can't connect to the robot live: use the Driver Station's AdvantageScope for that.

- **Save all to this device** keeps AdvantageScope and every log on this computer or tablet, so they open without a connection at an event. Logs you've opened are kept too, marked **On this device**.
- **AdvantageScope assets** lists the fields and robot models your team uploaded in AdvantageScope (**File** › **Upload Asset**). Mentors and admins upload and remove them, up to 100 MB and 10 assets in all. When those caps would be exceeded, assets over six months old go first, then the oldest remaining assets if needed, aiming for 90 MB and 9 assets. Recent assets can also be removed. Each asset is removed as a group, ordered by its most recent saved file. With team-wide automatic deletion off, existing assets stay and new uploads stop at the allowance.

This is in beta.

Up to three logs can upload at once. If a log upload takes more than 30 minutes, the box starts it again. Your completed logs stay available.

Download files you want to keep before reaching the cap. Admins receive grouped cleanup summaries with the amount removed and the files' upload dates and age.
