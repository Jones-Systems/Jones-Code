# Sidebar profiles

A profile limits the thread sidebar to one part of your work, such as Work or Personal. The circles
above the environment pills switch between profiles. **All** shows everything.

## Create and edit a profile

1. Select **+** beside the circles.
2. Enter a name. Choose a color, or keep **Automatic**.
3. Select **Create**. The sidebar switches to the new profile.

Double-click a circle to change its name or color. Right-click it to edit, move or delete the profile.
Deleting a profile keeps its Workstreams and threads, which then appear only in **All**.

## Put work in a profile

- Right-click a Workstream and choose **Move to profile**. Its threads follow it.
- Right-click a thread that has no Workstream and choose **Move to profile**. You can select several
  threads first.
- A new Workstream joins the selected profile. To put it in another profile, or in none, use the profile
  picker in the **New Workstream** form.
- A new thread starts in the selected profile. Change it beside the Workstream picker before you send.
  If you switch profiles while the new thread is still empty, it follows you.

A thread with a Workstream always uses the Workstream's profile. Threads and Workstreams without a
profile appear only in **All**.

## Switch profiles

Select a circle. In the macOS desktop app, you can also swipe left or right with two fingers over the
sidebar. Swiping past the last profile returns to **All**. The same swipe over a thread still goes back
or forward.

A dot on a circle means a thread in that profile needs you or has finished. Point to the circle for the
counts. Search, the command palette, the Dispatcher and attention cards always cover every profile.

## Hide the circles or the environment filters

Right-click the empty background of the bottom rows of the sidebar and clear **Profiles** or
**Environment filters**. You can also use **Settings → Jones Code → Appearance**. The navigation icons
always stay, so you can right-click beside them to bring a row back.

A hidden row does not filter anything:

- With **Profiles** hidden, the sidebar shows **All**, new threads start without a profile, and a swipe
  over the sidebar goes back or forward.
- With **Environment filters** hidden, threads from every environment show. The build label in that row
  is hidden too.

Nothing is deleted. Your last profile and environment choices return with the row, although environment
choices reset when you close the window. Each client remembers which rows it hides.

## Where profiles are saved

Profiles are saved on your environments, so your connected web and desktop clients share them. Each
client remembers its own selected profile. If an environment does not support profiles yet, update it
to use them there. The mobile app does not show profiles.

## Manage profiles from the CLI or an agent

Use `t3 profile` on a running server. Add `--json` for scripts. Each command targets one
environment. Pass `--environment-id <id>` to use a linked environment.

```sh
t3 profile list --json
t3 profile create Work --id work
t3 profile rename work Office
t3 profile recolor work '#2266AA'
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
Use `profileId: null` to unassign. The CLI reads the sequence for you unless you supply
`--expected-sequence`. If the sequence changed, list again and review the new state before
retrying.

A write updates connected clients on the target environment immediately. When a web or desktop
client connects to multiple environments, it copies the newest profiles and Workstream
memberships to the other writable environments. Until then, those environments may differ.
A loose thread's membership stays on the environment that owns the thread.
