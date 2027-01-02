# Built-in browser

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, a localhost link in the default profile can open on this computer over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment). Agents on the remote computer cannot see that tab. Use the computer name below the address bar to open a copy on the other computer or in another profile. The original page stays open. Sign-ins are separate on each computer and in each browser.
- Taking control of an agent’s page keeps its current size. For a resizable page, choose **Fit page to panel** in the computer menu. The option turns off when you release control.
- **Passkeys**: Streamed tabs can't use passkeys from the device you're viewing on. If nothing answers a passkey sign-in or registration you start, it fails after about 30 seconds. Use another sign-in method or [forward remote ports](./remote-access.md#browser-on-a-remote-environment) to use your own browser.
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](#default-browser-on-macos).
- **From the terminal**: On Linux hosts, pages that commands in a thread's terminal open, like sign-in links, can open as tabs here. On the desktop app this follows **Open links in** ([details](./terminal.md#links-that-open-a-browser)).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](#import-browser-sessions)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Use installed Google Chrome (Mac)

Some sites refuse the small browser that draws streamed tabs. On a Mac, those tabs can use the computer's own Google Chrome instead. It is off by default.

1. Turn on **Settings → Browser → Browser engine → Use installed Google Chrome for browser tabs** for the environment that draws the tab.
2. Open a new tab. Tabs that are already open keep the browser they started with.
3. Select the computer name below the address bar to see the browser and profile.

Chrome runs hidden, with its own profile folders. It never uses your own Chrome's profile, windows, or sign-ins. A browser profile here starts signed out in Chrome, and turning the setting off returns you to the earlier sign-ins. Clearing a profile clears it in both.

A Chrome profile quits after five minutes without tabs. Sites you stay signed in to keep working, but a sign-in that a site ends when the browser closes ends then too.

If Chrome is missing, or the computer is not a Mac, new tabs use the built-in browser and say so when you point at them. Tabs that the desktop app draws itself are not affected.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

**Settings → Browser → Agent browser access** applies to the next agent session for the environment or project. Turning it off leaves explicit [Claude in Chrome](./providers-claude.md#claude-in-chrome) settings intact. Choose **Take control** before interacting with an agent's tab, then release it to resume.

- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Find an agent's tab**: Pressing **Browser** in a thread shows the tab its agent keeps in the background, with the page as the agent left it, before it opens a blank one. In a parent thread, the details panel lists each delegated agent that has a browser tab. Click it to float that tab over the chat, or, when the agent runs on another machine, to go to its thread.
- **Take control**: Looking at an agent's tab, or coming back to one, leaves the agent in control. Press the page or **Take control** to take over; the first press in an agent's tab only takes over and does not click the page. Release control when you want the agent to resume. The thread's agent, including one that starts later, continues in the same tab after a fresh look at the page. Anything it had queued before you took control never runs.
- **Private sign-in**. Choose **⋮ → Sign in privately** before typing a password. If an agent requests sign-in, select **Take control** to claim the private stream. Simply opening the panel leaves it unclaimed. Only the viewer session that starts sign-in or takes control can see and operate the private stream. Pop-ups and links opened from the tab are private too. Agents in every thread learn only that the tab is private. They get no picture, text, address, title, console or network details, download or recording.
  - Press **End private sign-in** when you are done. If an agent asked for the sign-in, it continues by itself: its thread gets a message that the sign-in ended, or that its tab closed, with nothing from the page. The agent then takes a fresh look. A thread you stopped holds the message until you continue it. A server restart sends no message, so tell the agent yourself. A sign-in you started yourself wakes no agent. A lost connection or crashed page leaves the tab private. If you lose access to the original viewer session, anyone with browser operator access can select **Close tab** without seeing its contents. Close any private pop-ups separately. Restarting the server or desktop app closes its tabs.
  - Ending private sign-in shares the current page and each open pop-up, including their addresses and titles, with agents and other viewers. It clears earlier Back and Forward history in those tabs. Leave or close any page that shows a password or code first. Your sign-in stays in the browser profile, and other tabs that use the profile are signed in too.
  - Ending sign-in stops a pending top-level navigation. Chromium may cancel other requests on that page when it stops the navigation. Embedded frames can keep loading and become part of the shared page. If the address changes while you end sign-in, the page stays private so you can check it. If it changes again during your next attempt, the browser clears that page before sharing.
  - Agents never learn of a file that was downloading at any point while the tab was private, even if it finishes later. One that has not begun when you end private sign-in counts as a normal download, so wait for it to begin.
  - Private sign-in covers Jones Code’s browser tools. An agent that runs commands on the same computer may still have access.
  - If you see **Other viewers may see this page**, the older server blocks agents only. End the handoff and update the server before entering sensitive information.
  - Private sign-in requires a streamed tab and a server that supports exclusive access. Native desktop tabs and tabs loaded over the preview tunnel cannot be private. To start one yourself, open the Browser on the web.
  - If an agent requests sign-in from a native or tunneled tab, a new streamed tab opens at the same address, private from the start, in place of that tab. The sign-in stays in the streamed browser’s profile of the same name, and the agent continues in the new tab. Your original tab stays as it was and is not signed in. The address is opened without its query string and fragment, which can hold submitted form data or one-time codes. If the server cannot open the page, for example because only your computer reaches it, nothing opens and the agent is told why.
- **Downloads**: A file downloaded in a streamed tab goes when that tab closes or the server restarts. An agent can keep one, up to 50 MB, by saving it to its thread, where it stays until the thread is deleted. Agents save only from their own thread's tabs, and never while you have control. Nothing is saved automatically.
- **Pop-ups**: A pop-up from a tab you can see opens where that tab is. A pop-up from a tab the agent keeps in the background stays there too.

## Import browser sessions

Close the source browser. In desktop **Settings → Browser → Browser profiles → Add profile**, choose **Import from** and approve any keyring prompt. This copies cookies once. Some sites require another sign-in. Check agent access before importing signed-in sessions.

- **macOS (Safari)**: Requires temporary **Full Disk Access** (grant in System Settings, quit and reopen Jones Code if macOS requires it, then reopen the import wizard). You can revoke Full Disk Access afterward.
- **Windows**: Supports Firefox, Zen, and Helium profiles using standard encryption. Other Chromium browsers use app-bound encryption and cannot be imported.
- Partitioned cookies are skipped on all platforms. Administrators can disable cookie import via [managed policy](./managed-policy.md#other-capabilities).

## Default browser on macOS

Select Jones Code in **System Settings → Desktop & Dock → Default web browser**. Switch back there too. Links open in the active browser panel or a new no-project thread.
