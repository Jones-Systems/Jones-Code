# Workstreams UI map

The sidebar and mobile thread navigation use the shared [personal Workstreams controller](../../packages/client-runtime/src/jones/workstreams/personal/index.ts). The user flow is described in [Workstreams](../user/workstreams.md).

Completed and Abandoned groups appear under **Closed Workstreams**. The closed group detail lists its saved thread assignments and offers **Reopen Workstream**. An unsettled historical member appears under **Unassigned** in the sidebar.

In the shared web and desktop sidebar, drafts appear directly beneath the
**Workstreams** header, followed by **Unassigned** and the named groups. Hiding
named groups keeps drafts and Unassigned visible. Thread navigation shortcuts
for previous and next thread follow the displayed order. The left color bar also
toggles a named Workstream when the bar is visible and its toggle is enabled in
**Settings → Jones Code → Appearance**. In the same page, **Thread environment
badges** controls the icon, name, and fill for each environment.

| Journey                                                         | Surface                                                                                                             | Coverage                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Create, rename, lifecycle, reorder, delete                      | Sidebar group menu; mobile group controls                                                                           | Personal browser and mobile presentation/control tests                |
| Reorder across the visible sidebar                              | Drag a named Workstream header toward the top or bottom edge                                                        | Browser test for edge scrolling and dropping on a revealed group      |
| Change a Workstream color                                       | Sidebar group menu; mobile group controls                                                                           | Web browser tests for mouse, keyboard, and color readback             |
| Start a thread in a Workstream                                  | Right-click a named group or focus its header and press Shift+F10                                                   | Group menu activation and draft seeding tests                         |
| Set, change or clear a name icon                                | Inline toolbar form and **Change icon** submenu on web and desktop                                                  | Ordered selection, wrapped titles and sync tests                      |
| Assign, unassign, create and assign                             | Thread picker, sidebar drag, mobile thread menu                                                                     | Personal browser tests and shared controller command tests            |
| Move a pinned thread                                            | Drag a card or chat title into the sidebar                                                                          | Card and external drop tests, including a concurrent unpin            |
| Pin a thread by dropping it                                     | Drag an unpinned card or chat title above or between a Workstream's pins                                            | Placement browser tests; below the last pin it joins unpinned         |
| Restore a settled thread into a Workstream                      | Drag its title from the settled notification or chat header onto a group                                            | Placement and gutter browser tests, including a failed step           |
| Find a thread drop target                                       | Collapsed tint; expanded ring and insertion gap                                                                     | Drag browser tests, including the pinned external bridge              |
| Open group options and choose status filters                    | Header context menu and visible status filter controls                                                              | Header geometry, menu hit-testing and status-filter browser tests     |
| Expand, collapse, hide and filter all Workstreams               | Sidebar Workstreams row above the named groups                                                                      | Bulk-controls, status-filter and header browser tests                 |
| Tune sidebar appearance                                         | Settings → Jones Code → Appearance, plus the sidebar appearance panel                                               | Appearance model, card, header, launcher and settings browser tests   |
| Switch, create and edit [profiles](../user/sidebar-profiles.md) | Circles above environment pills; editor preview opens the icon picker; item menus, New Workstream form and composer | Profile editor and sidebar browser tests, shared controller tests     |
| Inspect roster totals                                           | Bottom-right non-settled total; attention pills retain snooze rules                                                 | Roster unit tests and filter/window/collapse browser coverage         |
| Inspect connection availability                                 | Jones Code settings; ordinary per-environment rows                                                                  | Personal settings browser tests and mobile presentation tests         |
| Observe changes on another client                               | Subscription to the thread’s environment                                                                            | Shared controller tests; isolated two-client verification             |
| Synchronize definitions between environments                    | Writable client connected to both copies                                                                            | Shared controller convergence tests; isolated two-server verification |

Focused source coverage lives in [personalNative.browser.test.tsx](../../apps/web/src/jones/workstreams/personalNative.browser.test.tsx), [personalBulkControls.browser.test.tsx](../../apps/web/src/jones/workstreams/personalBulkControls.browser.test.tsx), [personalSettings.browser.test.tsx](../../apps/web/src/jones/workstreams/personalSettings.browser.test.tsx), [personalNotifications.test.ts](../../apps/web/src/jones/workstreams/personalNotifications.test.ts), [mobile controls](../../apps/mobile/src/features/workstreams/Controls.operations.test.tsx), [mobile presentation](../../apps/mobile/src/features/workstreams/personalPresentation.test.ts) and the shared controller’s adjacent tests. Source tests do not attest an installed client or a live cross-environment result.

Availability rows use the ordinary settings primitives and say Ready, Offline, Update required, Read only or Couldn’t sync. Failures use deduplicated native notifications with ordinary connection/update destinations. A cached snapshot is display-only; an environment without the personal capability shows no cached grouping and receives no writes.

Assignment confirmation belongs to the thread’s environment. Definition propagation requires an eventual client bridge with write access to the lagging environment. Read-only observation and offline suppression do not prove durable synchronization. Group lifecycle is metadata and does not change thread settlement.

To check a stale [card drop](../../apps/web/src/jones/workstreams/personalSidebarPlacement.browser.test.tsx), drag a pinned card toward an active slot in another group. Unpin it on a second client and wait for the source group to reflect the change. Release the pointer. The thread should stay in its original group without another unpin or order write. If the sidebar remounts during a [title drag](../../apps/web/src/jones/workstreams/personalThreadDrag.browser.test.tsx), preview the slot again before releasing.

To check sync recovery, let one client fail to copy two definitions to a writable environment. Have another client repair them one at a time. The first client should keep **Couldn’t sync** until it sees both repairs, then show **Ready** without reconnecting if there are no other errors.

For **New thread**, use two open Workstreams on a writable test environment with **No project** support. Set a name icon from a registered project on one group and leave the other group without an icon. Open each group’s menu and choose **New thread**. Check the Workstream picker and the project shown in the composer, then send a fixture message and check the thread in its group after reload. Discard unsent drafts and use isolated test state for the sent threads.

For **Change icon**, use an open Workstream and two or more registered projects on a writable test environment with icon support. Note the order in **Filter threads by project** in the sidebar toolbar. Right-click the Workstream header or focus it and press Shift+F10. Open **Change icon** beneath **Workstream state** and compare the order of the registered projects. Pick a project, confirm its icon appears beside the title, and reload. Check that the icon remains selected when the submenu reopens. Choose **None** to restore the initial state.

## Check a drop across two projects

The primary verification owner can run the [order fixture](../../apps/server/scripts/jones/workstreamOrderFixture.ts) from the worktree root. Use a fresh child of an existing worktree-local `.t3` directory. The fixture creates four threads without sending a message. Omitting `--scenario keyless` selects the original tied-key case.

```sh
node apps/server/scripts/jones/workstreamOrderFixture.ts serve --home-dir .t3/order --scenario keyless
```

After the ready message, [pair the Browser](README.md#common-environment-and-recipes) with that home and turn off the **Working** section. Leave the fixture running and check each result in a second terminal.

1. Filter to **Primary**. Drag U1 before A1. Expect **Thread can't be placed here** and U1 still in Unassigned. Run `node apps/server/scripts/jones/workstreamOrderFixture.ts verify --home-dir .t3/order --expect refused`.
2. Select **All projects** to reveal A2. Drag U1 after A2. Reload and check that Alpha shows A1, A2, U1, A3. Run `node apps/server/scripts/jones/workstreamOrderFixture.ts verify --home-dir .t3/order --expect placed`.

The verifier checks stored positions and membership. Observe the refusal in the Browser because unchanged storage alone cannot prove the gesture happened. Stop the fixture with Ctrl+C in its original terminal to remove its home.

## Retained history boundary

The old registry reader is present at `d68c5fcd65a4249b93a742fe5af1c96cd776d3fa`, the source revision preceding this retirement’s first deletion. The delivery owner records the actual deletion commit parent if it changes before commit. No key, ciphertext, activation file, historical table or external registry service is removed by this source retirement. The existing external reader and its independent key custody remain the route to that history; actual historical readback has not been verified here. The new client provides no historical registry viewer.

Deprecated operation routes return explicit unavailable errors; the native owner/provider/enrollment routes are removed. External queue dispatchers list personal Workstreams and assign threads through the bearer routes under `/api/jones/personal-workstreams`, advertised as `workstreamsPersonalHttp`. Ordinary app authentication, Voice transport and independent updater recovery remain outside this feature retirement.
