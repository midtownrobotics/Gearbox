---
title: Set up a box from scratch
summary: Step by step, from a new Raspberry Pi, Orange Pi or small PC to a box on your team's Boxes page. No Linux experience needed.
order: 6.6
pages: /admin/boxes/add
access: admin
---

This guide starts with a new Raspberry Pi, Orange Pi 5 or small PC and ends with it on [Boxes](/portal/boxes), ready to run services. It takes about 30 minutes, most of it waiting. If you already have a computer running Linux, skip to [Pair it with your team](#pair-it-with-your-team).

## What you need

- **The box**, one of:
  - a **Raspberry Pi 4 or 5** with 4 GB of memory or more, its official power supply and a **microSD card** of 32 GB or more;
  - an **Orange Pi 5**, a USB-C power supply (5V, 4A) and a **microSD card** of 32 GB or more;
  - a **small PC** (a mini PC or an old laptop) with an Intel or AMD processor, and a **USB stick** of 8 GB or more. Everything on its drive is erased.
- **Your own computer** (Windows, Mac or Linux), with a card reader for a Pi.
- **Internet for the box**: an Ethernet cable to your router, or your wifi's name and password. An Orange Pi needs the cable the first time.
- The services you'll run may need more, such as a printer or a second network connection: see "What each service needs" in [Edge boxes](/portal/boxes#what-each-service-needs).

## 1. Install the system

Follow the part for your box, then go on to step 2.

### Raspberry Pi

1. On your computer, download and install **Raspberry Pi Imager** from [raspberrypi.com/software](https://www.raspberrypi.com/software/), then open it.
2. Put the microSD card in your computer.
3. For the device, choose your Raspberry Pi model.
4. For the operating system, choose **Other general-purpose OS**, then **Ubuntu**, then **Ubuntu Server 24.04 LTS (64-bit)**. (Raspberry Pi OS Lite (64-bit), under **Raspberry Pi OS (other)**, works the same way.)
5. For the storage, choose the microSD card. Check it's the card and not another drive: everything on it is erased.
6. When it asks about customizing the settings, choose to edit them and fill in:
   - **Hostname**: a short name for the box, like `shopbox`.
   - **Username and password**: you'll need them to sign in to the box. Write them down.
   - **Wireless LAN**: your wifi's name and password, and your country. Leave it off if the box will use an Ethernet cable.
   - **SSH** (under **Services** or **Remote access**): turn it on, with password authentication.
7. Save, and write the card. It takes a few minutes. Then take the card out and put it in the Pi.
8. Plug in the Ethernet cable if it uses one, then the power. There's no power button: it starts by itself. Wait about 5 minutes: the first start sets things up and may restart once.

### Orange Pi 5

1. Download **Armbian** for the Orange Pi 5 from [armbian.com/orangepi-5](https://www.armbian.com/orangepi-5/): the **Ubuntu 24.04** one marked **Minimal** or **Server**, not a desktop.
2. Download and install [balenaEtcher](https://etcher.balena.io/) on your computer, and put the microSD card in.
3. In balenaEtcher, choose **Flash from file** and the file you downloaded, then the microSD card (check it's the card: everything on it is erased), then **Flash**.
4. Put the card in the Orange Pi, plug in the Ethernet cable, then the power. Wait about 3 minutes.
5. Find the box's IP address in your router's list of connected devices (it's called `orangepi5`), like `192.168.1.42`.
6. On your computer, open a terminal (**PowerShell** on Windows: Start menu, search "PowerShell"; **Terminal** on a Mac or on Linux) and type `ssh root@` with the IP address, like `ssh root@192.168.1.42`. Type `yes` if it asks, and the password `1234`.
7. It asks you to choose a new password for `root`, then to make your own account: a username and password. Write them down. Answer its other questions with the suggested choice (press Enter).
8. To use wifi instead of the cable later, type `sudo nmtui`, choose **Activate a connection**, then your wifi.

From now on, sign in with your own username, not `root`: `ssh alex@192.168.1.42` for the username `alex`.

### A small PC

1. Download **Ubuntu Server** (the 24.04 LTS version) from [ubuntu.com/download/server](https://ubuntu.com/download/server).
2. Download and install [balenaEtcher](https://etcher.balena.io/) on your computer, and put the USB stick in.
3. In balenaEtcher, choose **Flash from file** and the file you downloaded, then the USB stick (check it's the stick: everything on it is erased), then **Flash**.
4. Plug the stick, a monitor, a keyboard and the Ethernet cable in to the PC, and start it from the stick: as it turns on, press the key for its boot menu (often F12, F10 or Esc) and choose the USB stick.
5. Follow the installer, choosing the suggested option where you're unsure:
   - **Network**: it finds the cable by itself. For wifi, choose it here.
   - **Storage**: use the entire disk. This erases the PC's drive.
   - **Profile**: your name, a short name for the box (like `shopbox`), and a username and password. Write them down.
   - **SSH**: choose **Install OpenSSH server**.
   - Leave the extra software unticked.
6. When it says it's done, choose **Reboot now** and take the stick out. The monitor and keyboard can come off once it has started.

## 2. Connect to it from your computer

You type commands on the box from your own computer, over the network. Your computer has to be on the same network as the box.

1. Open a terminal: **PowerShell** on Windows (Start menu, search "PowerShell"), **Terminal** on a Mac or on Linux.
2. Type this, with your username in place of `alex` and the box's name in place of `shopbox`, then press Enter:

   ```
   ssh alex@shopbox.local
   ```

   - **The username** is the one you chose in step 1: in Imager's settings on a Raspberry Pi, the account you made on an Orange Pi, or under **Profile** in a PC's installer.
   - **The box's name** is the hostname you chose in Imager on a Raspberry Pi, or the server's name under **Profile** on a PC.
   - **If the name doesn't work, or on an Orange Pi**, use the box's IP address in place of `shopbox.local`, like `ssh alex@192.168.1.42`. Find it in your router's list of connected devices, by the box's name. Or plug a monitor and keyboard in to the box, sign in there, and type `hostname -I`: the first number is its IP address.

3. The first time, it asks if you want to keep connecting: type `yes` and press Enter.
4. Type the box's password and press Enter. Nothing shows while you type: that's normal.

You're connected when the line ends with something like `alex@shopbox:~$`. Commands you type now run on the box.

## 3. Update it

Type this and press Enter, then the box's password if it asks:

```
sudo apt update && sudo apt full-upgrade -y
```

It can take 10 minutes or more. When it's done, type `sudo reboot`, wait a minute, and connect again as in step 2.

## Pair it with your team

1. In Gearbox, open **Boxes** from Admin and choose **Add a box**. (If there's no Boxes, switch **Edge boxes** on on [Integrations](/portal/integrations) first.)
2. Give it a name, like Shop box, and choose **Make a pairing code**.
3. Under **Run this on the box**, choose **Copy**.
4. In your terminal, paste the command: right-click on Windows, Cmd+V on a Mac, Ctrl+Shift+V on Linux. Press Enter, and type the box's password if it asks.
5. Wait. It downloads the agent, installs it and starts it. Add a box says when the box has connected.

The command works once, for 30 minutes. If it runs out, choose **Make a pairing code** again for a new one.

Then choose what the box runs: see "Choose what each box runs" in [Edge boxes](/portal/boxes#choose-what-each-box-runs). For printing, also type `sudo apt install cups` on the box.

Type `exit` to close the connection. The box keeps running, and starts the agent by itself whenever it's turned on.

## If something goes wrong

- **"Permission denied" when connecting**: the username or password is wrong. They're the ones you chose in step 1.
- **"Connection refused"**: SSH isn't on. On a Raspberry Pi, write the card again with SSH turned on; on a small PC, type `sudo apt install openssh-server` at the box's own keyboard.
- **The pairing command says the box needs something** (like `curl`): type `sudo apt install` and its name, like `sudo apt install curl`, then run the command again.
- **"There's no agent for armv7l"**: the card has a 32-bit system. Write it again with a 64-bit one.
- **The PC starts its old system instead of the USB stick**: try its other boot menu keys, or turn on booting from USB in its BIOS settings.
- **The box never connects**: check it has internet by typing `ping -c 3 frcgearbox.com`. Answers mean it does.
