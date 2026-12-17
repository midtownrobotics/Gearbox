---
title: Switch apps on and off
summary: Choose the apps your team uses, and what happens to an app's data when you switch it off.
order: 2
pages: /admin/apps
access: admin
---

On [Manage Apps](team:portal/admin/apps), each app has a switch. A new team starts with none on; sign-in and the home page are always on.

## Switching an app on

The app appears on everyone's home page and in the menu at once. Some apps start with something to work from: Skill Tree with a default set of trees, Orders with a starter parts catalog. Each app's section, later in these docs, ends with how to set it up.

Every admin who has linked the team's chat gets a message when an app is switched on or off.

## Switching an app off

- The app disappears for everyone straight away. Its addresses say it isn't switched on.
- **Its data is kept for 90 days.** Switch it back on within that time and everything is as it was.
- After 90 days its data is deleted, and that can't be undone.
- Before you switch an app off, the page offers its data as a download (a JSON file). Download it if you might want it later.

Features that need another app hide while that app is off. For example, Inventory's links to the parts catalog need Orders, and Shop's Print buttons need edge boxes, which are switched on in Integrations, not here.

<!-- hidden -->
## External apps

Your team can add apps it builds and runs on its own server. Under **External apps** at the end of Manage Apps, choose **Add an external app** and fill in:

- **Name**, and an optional **Summary** shown with its tile.
- **Web address**: where members open the app. Type the first part, such as `stats`, and the page shows the rest (for team 1648, `stats-external-1648.frcgearbox.com`). It can't be changed later.
- **Server address**: your server's https address. The app's pages come from there, but members only ever see its Gearbox address.
- **Who can open it**: everyone on the team, mentors and admins, or admins only.
- **What it may do**: every app gets the name, email, team and role of a member who opens it. Choose anything more it needs. Members see this list the first time they open it, and can say no. If you later give it more, they're asked again.
- **Channel it may post in**: shown when it may post on your team's chat. It posts only there.

After you add it, the page shows its platform API address, client ID, **client secret** and **gateway secret** once. Copy them to your server straight away: they aren't shown again. If one is lost or leaked, choose **New client secret** or **New gateway secret**. The old one stops working at once, so update your server right after.

Gearbox doesn't check external apps. The first time someone opens one, ID tells them your team runs it, lists what it gets, and asks them to **Allow** it; it also tells them never to enter their Gearbox password there. Members can take that back under **Apps you allowed** on their Account page.

To change an app later, choose **Edit**: everything but its web address can change.

**Remove** takes the app off everyone's home page, members can no longer open it, and what they allowed it is forgotten. Every admin who has linked the team's chat gets a message when an app is added, has a secret replaced or is removed, and each change is in the team's Log.
<!-- /hidden -->
