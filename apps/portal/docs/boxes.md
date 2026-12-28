---
title: Edge boxes
summary: Small computers in your shop that apps run on and show screens on. Add them with one command each, and keep them up to date.
order: 6.5
pages: /admin/boxes /admin/boxes/:id
access: admin
---

An **edge box** is a small computer in your shop or pit that apps run things on: Network (the shop network's data use and blocking, a shared drive), Shop's printing, Orders' part lookup, Pit's match log downloader, screens on a display, and your team's own apps' services. Most teams don't have one. Pit's match logs need one; every other app works without it.

Switch edge boxes on on **Integrations**; then **Boxes** is in Admin. Only admins see it.

## What a box needs

- A small Linux computer (a Raspberry Pi 4 or 5, an Orange Pi 5, a small PC) with internet access.
- What the services you'll run on it need (below).

## What each service needs

Each service is chosen on its app's own page, or on the box's page. "One box" services run on a single box at a time; the others can run on several.

| Service | App | Boxes | What the box needs |
| --- | --- | --- | --- |
| Network | Network | One | Two wired network ports: one to the internet (a router or a cellular hotspot), one to the shop's network. The box must already be your shop's router, set up by hand first by following [infra/edge](https://github.com/midtownrobotics/Gearbox/tree/public/infra/edge) |
| Shop drive | Network | One | Space for the files (the router setup gives it 10 GB). Anyone on the shop network can reach it, so only use it for files that are fine for anyone there to see |
| Printing | Shop | Several | A printer it can reach. The box installs what printing needs by itself the first time, which takes a few minutes. One box can print to several printers |
| Part lookup | Orders | Several | Only internet access |
| Match log downloader | Pit | Several | Two network connections, wired or wifi: one to the robot's radio and one to the internet (below). A spare box can sit in the cart |

Screens (Pit's **Monitor**, Attendance's **Sign-in QR codes**, the box's status or any web address) need a display plugged in to the box: see "Show a screen on a box's display" below. Your team's own apps can bring services too, with what each needs listed on the box's page.

A box's own page (**Open** on Boxes) shows what it has, and a service it seems to lack something for is marked.

### The match log downloader's robot connection

The robot's radio offers the box an internet route it doesn't have. The box moves that route behind its real internet connection by itself, so uploads keep working when the robot's cable goes in. If it can't, Pit's Logs page says so, and you set the box's robot connection (Ethernet, `eth0`, at an event) to never take it:

- **NetworkManager** (Raspberry Pi OS): `sudo nmcli connection modify "Wired connection 1" ipv4.never-default yes`, then unplug and plug in the cable.
- **netplan** (Ubuntu): under the robot's interface, add `dhcp4-overrides: { use-routes: false }`, then `sudo netplan apply`.

## Add a box

1. On [Integrations](/portal/integrations), switch **Edge boxes** on.
2. On **Boxes**, choose **Add a box** and give it a name.
3. Copy the command it shows and run it on the box. It installs the agent, pairs the box and starts it. Its code works once, for 30 minutes.
4. The page says when the box has connected.

New to this? Setting up a box from scratch, next in these docs, goes from a new Raspberry Pi, Orange Pi or small PC to a paired box step by step.

The box needs Linux on a 64-bit ARM or x86 computer (a Raspberry Pi 4 or 5, an Orange Pi 5, a small PC), with internet access. If the agent is already installed, open **The agent is already installed?** under the command for one that only pairs it.

## Choose what each box runs

A new box runs nothing. Choose what it runs in either place:

- **On the box's page** (**Open** on Boxes): under **Services**, switch on each one it should run, with its options. Only the services of apps your team has on are listed.
- **On each app's own page**, for all its boxes at once: Network (the network and the shop drive) on Network's Admin page, printing on Shop's Printers page, part lookup on Orders' Admin page, the match log downloader on Pit's Admin page. **Open in** (the app's name) beside a service on a box's page goes there.

The box starts or stops it within a minute. A service that runs on one box at a time (Network) asks before moving it from the box it's on.

- A box that seems to lack what a service needs (a second network port or connection) is marked. You can still choose it.
- Some services have options for each box, such as which network ports Network uses or the address the shop drive answers on. Leave one blank to use the box's own setting.
- Network runs on the box that's your shop's router.

<!-- hidden -->
### Your team's own apps' services

An external app your team added on Manage Apps can bring its own services for your boxes. They're listed on a box's page with the app's name. Gearbox doesn't check them, so before one runs for the first time, the page lists what it asks to do on the box (use USB devices, GPIO pins, sound, printers, or the shop network's firewall) and you choose **Approve and run**. It runs as its own user on the box, with only what you approved.

When the app brings a new version that asks for something more, the version you approved keeps running, and the box's page asks you to **Approve** the new one. Removing the app on Manage Apps stops its services on every box.

The app's own pages may also choose which of your boxes run its services, but only an admin can approve what a service asks for. Boxes run these services once their agent supports keeping them apart from the rest of the box; until then, they're listed but don't start.
<!-- /hidden -->

On a box's page, **Re-pair** gives it a new key, and its old key stops working once it's paired again. **Remove** stops a box's key right away.

## Show a screen on a box's display

A box with a monitor or TV plugged in can show a screen on it full screen, such as the box's status or any web address. On the box's page, under **Displays**, each of its display outputs is listed. For each one:

1. Under **Shows**, choose a screen. **A web address** shows any website, or a page on your shop's network.
2. If the display is mounted on its side or upside down, choose its **Rotation**.
3. If it's a touchscreen, choose it under **Touchscreen** so touches go to this display.
4. Choose **Save**. The box shows it within a minute.

The first time, the box installs what it needs to show screens, which takes a few minutes and needs its internet. While it shows a screen, the box's own login prompt moves off that display. Choose **Nothing (the box's console)** to give it back.

Anyone near the display can see what it shows. A web address isn't signed in to Gearbox.

Attendance's **Sign-in QR codes** and Pit's **Monitor** are offered while your team has those apps on. The display signs itself in with a link that works once, as the display itself, not as you, and it can only look: it never has admin access, can't change anything and can't see anyone's account. Its sign-in lasts 30 days, then the box signs it in again by itself. If you choose another screen or remove the box, its sign-in ends first.

It stays signed in only while you, the admin who chose the screen, are an admin of the team. If you stop being one, leave the team or lose your account, the display stops showing its screen and says why, and its box's page shows **Signed out** with your name. Another admin saves the display again to sign it in. The display also says why when the screen's app is switched off.

Under each display, the box says how it's going: **Showing**, **Setting up** (the first time, it installs what it needs, which takes a few minutes), **Waiting** (for someone to sign in to its desktop, say) or **Problem**, with what went wrong, such as nothing plugged in or a service that isn't running. After you save, it says **Sending** until the box has your choice.

On a box with a desktop (a laptop, or a computer that signs someone in to a desktop), the screen opens as a full-screen window while someone is signed in to it, and Alt+Tab still switches away. A window someone closes stays closed until you choose another screen or they sign in again. The desktop decides which display it opens on, so the box's page doesn't offer **Rotation** or **Touchscreen** there: set them in the desktop's own display settings. It uses the box's Chrome, Chromium or Firefox if it can't install Cog. Someone who is already signed in sees it after signing in again.

## Keep boxes up to date

When a newer agent is out, a box on **Boxes** shows **Update available**. Choose **Update** on it, or **Update all**. The box downloads the new version, restarts on it and shows its new version in a minute or two. If the new version doesn't start, the box goes back to the one it had.

The agent itself updates with these buttons. The features it runs (network, the drive, printing, part lookup, the match log downloader) update on their own when a new version is out, and go back to the one before if the new one keeps failing. A box's page shows what it's running and what hardware it has.

A box has to be connected to update. A box set up before updates existed says so: run its install command once more (**Re-pair**, then the command it shows), and it updates from **Boxes** after that.

## Then

- [ ] In Shop, choose the boxes that print and add the shop's printer (Admin, then Printing)
- [ ] In Orders, choose the boxes that look up parts (Admin)
- [ ] For match logs, choose the box in Pit's pit cart (Pit's Admin page; Match logs, in Pit's docs)
- [ ] If a box is your shop's router, switch Network on and choose it on Network's Admin page (Network, later in these docs)
- [ ] Try a part lookup by pasting an Amazon, McMaster-Carr or DigiKey link into Orders' New Request
