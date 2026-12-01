---
title: Set up Edge
summary: Add your team's boxes with one command on each. Setting one up as the shop's router is still a hands-on job.
order: 0
pages: /boxes, /boxes/add
---

> A setup kit any team can follow isn't ready yet. Today, building a box means following the hand-applied setup in [infra/edge](https://github.com/midtownrobotics/Gearbox/tree/main/infra/edge) and the [design notes](https://github.com/midtownrobotics/Gearbox/blob/main/docs/edge.md). If you'd like to try, ask on [GitHub](https://github.com/midtownrobotics/Gearbox/issues).

## What a box needs

- A small Linux computer (a Raspberry Pi 4 or 5, an Orange Pi 5, a small PC) with internet access.
- What the services you'll run on it need: two network ports to be the shop's router (Network), a printer it can reach (printing), a door switch and a speaker (door sounds).

## Add a box

1. Switch Edge on, on [Manage Apps](/portal/apps).
2. On Edge's **Boxes** page, choose **Add a box** and give it a name.
3. Copy the command it shows and run it on the box. It installs the agent, pairs the box and starts it. Its code works once, for 30 minutes.
4. The page says when the box has connected.

The box needs Linux on a 64-bit ARM or x86 computer (a Raspberry Pi 4 or 5, an Orange Pi 5, a small PC), with internet access. If the agent is already installed, open **The agent is already installed?** under the command for one that only pairs it.

## Choose what each box runs

A new box runs nothing. Each app that uses boxes chooses them on its own Admin page: Network (the network, the shop drive, door sounds) on Network's, printing on Shop's, part lookup on Orders'. Save, and the box starts it within a minute.

- A box that seems to lack what a service needs (a second network port, a printer, a door switch or a speaker) is marked. You can still choose it.
- Some services have options for each box, such as which network ports Network uses or which speaker plays door sounds. Leave one blank to use the box's own setting.
- Network runs on the box that's your shop's router.

**Re-pair** gives a box a new key, and its old key stops working once it's paired again. **Remove** stops a box's key right away.

## Keep boxes up to date

When a newer agent is out, a box on the Boxes page shows **Update available**. Choose **Update** on it, or **Update all**. The box downloads the new version, restarts on it and shows its new version in a minute or two. If the new version doesn't start, the box goes back to the one it had.

The agent itself updates with these buttons. The features it runs (network, printing, part lookup, the drive, door sounds) update on their own when a new version is out, and go back to the one before if the new one keeps failing. **Details** on a box shows what it's running and what hardware it has.

A box has to be connected to update. A box set up before updates existed says so: run its install command once more (**Re-pair**, then the command it shows), and it updates from the Boxes page after that.

## Then

- [ ] In Shop, choose the boxes that print and add the shop's printer (Admin, then Printing)
- [ ] In Orders, choose the boxes that look up parts (Admin)
- [ ] If a box is your shop's router, switch Network on and choose it there (Network, later in these docs)
- [ ] Try a part lookup by pasting an Amazon, McMaster-Carr or DigiKey link into Orders' New Request
