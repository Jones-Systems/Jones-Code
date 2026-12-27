# Built-in browser

T3 Code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, a localhost link in the default profile can open on this computer over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment). Agents on the remote computer cannot see that tab. Use the computer name below the address bar to open a copy on the other computer or in another profile. The original page stays open. Sign-ins are separate on each computer and in each browser.
- Taking control of an agent’s page keeps its current size. For a resizable page, choose **Fit page to panel** in the computer menu. The option turns off when you release control.
- **Passkeys**: Streamed tabs can't use passkeys from the device you're viewing on. If nothing answers a passkey sign-in or registration you start, it fails after about 30 seconds. Use another sign-in method or your own browser.
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).
- **From the terminal**: On Linux hosts, pages that commands in a thread's terminal open, like sign-in links, can open as tabs here. On the desktop app this follows **Open links in** ([details](./terminal.md#links-that-open-a-browser)).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

New tabs on this computer use your desktop default. Streamed tabs and new agent tabs use the server’s default. An upgrade keeps the server’s previous choice. If no one has chosen a default or you archive it, new agent tabs use Incognito. Changing a desktop default leaves the server’s choice alone.

Clearing or removing a desktop profile keeps separate server copies. To clear a server copy, open a tab in that profile on the server and select **Clear cookies** and **Clear cache** from the tab menu. Older servers that share the desktop profile still delete its data when you clear or remove it.

## Use installed Google Chrome (Mac)

Some sites refuse the small browser that draws streamed tabs. On a Mac, those tabs can use the computer's own Google Chrome instead. It is off by default.

1. Turn on **Settings → Browser → Browser engine → Use installed Google Chrome for browser tabs** for the environment that draws the tab.
2. Open a new tab. Tabs that are already open keep the browser they started with.
3. Select the computer name below the address bar to see the browser and profile.

Chrome runs hidden, with its own profile folders. It never uses your own Chrome's profile, windows, or sign-ins. A browser profile here starts signed out in Chrome, and turning the setting off returns you to the earlier sign-ins. An older desktop can clear both stores for an unchanged imported profile when Jones Code can verify ownership of the Chrome folder. If the folder has no matching ownership marker, the server leaves both stores intact.

A Chrome profile quits after five minutes without tabs. Sites you stay signed in to keep working, but a sign-in that a site ends when the browser closes ends then too.

If Chrome is missing, or the computer is not a Mac, new tabs use the built-in browser and say so when you point at them. Tabs that the desktop app draws itself are not affected.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Managed Chrome profiles

In **Settings → Browser**, choose the Mac that will run your tabs. Under **Browser profiles**, enter a unique name, choose **Managed Chrome**, and select **Create profile**. The server needs an active desktop session on that Mac and Google Chrome installed in Applications.

Close all tabs using the profile before opening setup or archiving it. Select **Open setup window** and use the visible Chrome window on the Mac to sign in. You can also install the official 1Password extension from the Chrome Web Store. This is optional. **Quit Chrome (⌘Q)** on that Mac to resume streaming. Closing the window alone leaves Chrome running. Restarting the server also leaves the profile reserved until setup quits. The detection indicator only tells you whether the extension is installed. Jones Code keeps this profile separate from personal Chrome and never copies its sign-ins.

Choose the profile explicitly from the Browser menu. Managed Chrome always streams from that Mac, even in the desktop app. Up to two idle profiles stay open to preserve temporary sign-ins. They can expire on eviction or server shutdown. You can rename or archive the profile. Archiving hides it without deleting its folder. Jones Code cannot clear a Managed Chrome profile or make it the default. Agents can use one only when explicitly selected or already open in a thread tab. Private sign-in blocks agent access to that tab.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3 Code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, T3 Code also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Find an agent's tab**: Pressing **Browser** in a thread shows the tab its agent keeps in the background, with the page as the agent left it, before it opens a blank one. In a parent thread, the details panel lists each delegated agent that has a browser tab. Click it to float that tab over the chat, or, when the agent runs on another machine, to go to its thread.
- **Take control**: Looking at an agent's tab, or coming back to one, leaves the agent in control. Press the page or **Take control** to take over; the first press in an agent's tab only takes over and does not click the page. Release control when you want the agent to resume. The thread's agent, including one that starts later, continues in the same tab after a fresh look at the page. Anything it had queued before you took control never runs.
- **Private sign-in**. Choose **⋮ → Sign in privately** before typing a password. If an agent requests sign-in, select **Take control** to claim the private stream. Simply opening the panel leaves it unclaimed. Only the viewer session that starts sign-in or takes control can see and operate the private stream. Pop-ups and links opened from the tab are private too. Agents in every thread learn only that the tab is private. They get no picture, text, address, title, console or network details, download or recording.
  - Press **End private sign-in** when you are done. The agent can continue after a fresh look at the page. A lost connection or crashed page leaves the tab private. If you lose access to the original viewer session, anyone with browser operator access can select **Close tab** without seeing its contents. Close any private pop-ups separately. Restarting the server or desktop app closes its tabs.
  - Ending private sign-in shares the current page and each open pop-up, including their addresses and titles, with agents and other viewers. It clears earlier Back and Forward history in those tabs. Leave or close any page that shows a password or code first. Your sign-in stays in the browser profile, and other tabs that use the profile are signed in too.
  - Ending sign-in stops a pending top-level navigation. Chromium may cancel other requests on that page when it stops the navigation. Embedded frames can keep loading and become part of the shared page. If the address changes while you end sign-in, the page stays private so you can check it. If it changes again during your next attempt, the browser clears that page before sharing.
  - Agents never learn of a file that was downloading at any point while the tab was private, even if it finishes later. One that has not begun when you end private sign-in counts as a normal download, so wait for it to begin.
  - It covers T3 Code's browser tools. It is not a barrier against an agent that runs commands on the same computer.
  - If you see **Other viewers may see this page**, the older server blocks agents only. End the handoff and update the server before entering sensitive information.
  - Private sign-in requires a streamed tab and a server that supports exclusive access. Use a Managed Chrome tab or open the Browser on the web. Native desktop tabs and tabs loaded over the preview tunnel cannot be private.
- **Downloads**: A file downloaded in a streamed tab goes when that tab closes or the server restarts. An agent can keep one, up to 50 MB, by saving it to its thread, where it stays until the thread is deleted. Agents save only from their own thread's tabs, and never while you have control. Nothing is saved automatically.
- **Pop-ups**: A pop-up from a tab you can see opens where that tab is. A pop-up from a tab the agent keeps in the background stays there too.
