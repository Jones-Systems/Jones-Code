# Sidebar profiles

A profile limits the thread sidebar to one part of your work, such as Work or Personal. The circles
above the environment pills switch between profiles. **All** shows Unassigned threads first, then
Workstreams grouped in profile order. Click anywhere on a profile heading to expand or collapse
its Workstreams. This device remembers which headings you close.

When a profile is closed, its heading shows if threads in its Workstreams need you or have
finished. The profile circle also counts loose threads in that profile. Opening a thread in a
closed group opens the group. Search can find threads in closed groups, and status filters open
groups with matching Workstreams while you filter.

## Create and edit a profile

1. Select **+** beside the circles.
2. Enter a name. Select the preview beside the name to choose a Lucide icon or emoji. You can also
   choose a color or keep **Automatic**.
3. Select **Create**. The sidebar switches to the new profile.

Double-click a circle or right-click it and choose **Edit profile…**. Select **Use first letter** in
the picker to remove an icon. Use **Save** to apply your edits together.

Drag a circle left or right to reorder your profiles. **All** always stays first. To move a profile
with the keyboard, focus its circle, press **Shift+F10**, then choose **Move left** or **Move right**.

Right-click a circle to delete the profile.
Deleting a profile keeps its Workstreams and threads. Its Workstreams use the fallback profile,
and its loose threads appear in **All**.

## Put work in a profile

- Right-click a Workstream and choose **Move to profile**. Its threads follow it.
- Right-click a thread that has no Workstream and choose **Move to profile**. You can select several
  threads first.
- A new Workstream uses the selected profile. From **All**, the **New Workstream** form starts on
  the fallback profile. You can choose another profile in the form.
- A new thread starts in the selected profile. Change it to the right of the Workstream picker before
  you send. The Workstream picker shows the profile's Workstreams under the Workstream button.
  Browse other profiles on the left or type to search across profiles. Choosing a Workstream switches
  the new thread to that Workstream's profile. A Workstream created from the draft picker joins the
  profile shown in the picker.
  If you switch profiles while the new thread is still empty, it follows you.

A thread with a Workstream uses the Workstream's profile. When profiles exist, a Workstream without
a saved assignment to a live profile uses **Other**, or the last profile in your order if there is
no **Other**. Loose threads without a profile appear only in **All**. To move a Workstream to another
profile, use **Move to profile**. Dragging changes the order within its profile.

## Switch profiles

Select a circle. In the macOS desktop app, you can also swipe left or right with two fingers over the
sidebar. The lists move with your fingers. Let go after a short swipe to stay where you are. Swipe
farther to move one profile, wrapping back to **All** after the last one. With Reduce Motion on, the
list changes without sliding. Swiping over a conversation still goes back or forward.

Each profile, including **All**, remembers where you scrolled in this window. Switch back by clicking
or swiping to pick up where you left off. Opening a thread takes priority so you can see its row.
Closing the window clears these scroll positions.

Click the title above a conversation to reveal it in the sidebar. If you have a profile selected,
the sidebar switches to the thread's profile, or to **All** for an unassigned thread. If you're
already in **All**, it stays selected.

A dot on a circle means a thread in that profile needs you or has finished. Point to the circle for the
counts. Search, the command palette, the Dispatcher and attention cards always cover every profile.

Profiles are saved on your environments, so your connected web and desktop clients share them. Each
client remembers its own selected profile. If an environment does not support profiles yet, update it
to use them there. Saving an icon requires a connected, writable environment that supports icons.
Renaming or recoloring a profile on an older environment keeps its saved icon. The mobile app does
not show profiles.

## Open a profile beside your chat

In Focus Mode, drag a profile's circle onto a gutter to open a panel for that
profile. The panel lists the profile's loose threads and Workstreams next to a live chat. Selecting a
thread there changes only the panel. Your main chat and the sidebar's selected profile stay put.

- Drop a profile on an open panel to replace what it shows, or use the profile button at the top.
- Drag the circle along its row to reorder profiles. Releasing it away from the row and the gutters
  changes nothing.
- A thread opens in one place at a time. If the main chat or the other gutter shows it, pick another
  thread in the panel.

## Manage profiles from the CLI or an agent

Use `t3 profile` on a running server. Add `--json` for scripts. Each command targets one
environment. Pass `--environment-id <id>` to use a linked environment.

```sh
t3 profile list --json
t3 profile create Work --id work --icon bot
t3 profile rename work Office
t3 profile recolor work '#2266AA'
t3 profile icon work 'emoji:🌳'
t3 profile icon work none
t3 profile reorder work 1
t3 profile assign work --workstream billing --thread notes --thread followup
t3 profile unassign --workstream billing --thread notes
t3 profile delete work
```

Use a stable ID and repeat the same settings to retry creation. Deleted IDs stay reserved.
Positions start at 1. Use `recolor work none` to return to Automatic. Repeat `--workstream`
and `--thread` for up to 500 members in one command. If a thread belongs to a Workstream,
move that Workstream instead. A missing or grouped thread rejects the whole batch.

Agents use `t3_profiles_list`, `t3_profile_create`, `t3_profile_update` and
`t3_profile_members_set`. Pass `environmentId` to target a linked server. For updates and
membership changes, pass the target's latest `sequence` from the list as `expectedSequence`.
For an icon, pass `{"kind":"lucide","name":"bot"}` or `{"kind":"emoji","emoji":"🌳"}` as `icon`.
Use `icon: null` to return to the first letter.
Use `profileId: null` to clear the saved assignment. A Workstream with its saved assignment cleared
uses the fallback profile when profiles exist. The CLI reads the sequence for you unless you supply
`--expected-sequence`. If the sequence changed, list again and review the new state before
retrying.

A write updates connected clients on the target environment immediately. When a web or desktop
client connects to multiple environments, it copies the newest profiles and Workstream
memberships to the other writable environments. Until then, those environments may differ.
A loose thread's membership stays on the environment that owns the thread.
