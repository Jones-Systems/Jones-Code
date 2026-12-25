- Text you typed is no longer lost: a half-typed answer to an agent's question survives a reload or an app update, and the next checklist item stays in the field while the last one is being added.
- Checklist and publish policy changes that were not saved now say so, and a download that started normally is no longer shown as an error.
- The Dispatcher on the phone no longer downloads old history for finished requests or slows down as they pile up, and the idle sidebar no longer redraws every second.
- "Open Connections" and "Open Workstreams settings" on a notice now open that page. Before, they restarted the app, and on desktop they ended on the home page.
- On mobile, "Move up" and "Move down" in the thread sidebar now use the order that is on screen.

## Problem

**Lost text**

1. Answers in progress lived only in memory. A reload dropped them, although the question was still open and its attached files and the message box came back (`questionAttachments.ts`).
2. When a checklist item was saved, the add field was cleared, whatever stood in it by then. On a slow connection that wiped the next item (`threadChecklist/ThreadChecklistPanel.tsx`, `ThreadChecklistChatCard.tsx`).

**Wrong or missing messages**

3. When a reconnect interrupts a checklist change, the checklist treated it as a success. It cleared the typed item, left the box checked, and offered to undo a removal that may never have happened (`threadChecklist/checklistParts.tsx`).
4. After a failed publish policy change, the panel read the policy again, and that read cleared the error. The switch jumped back and nothing said why (`worktreePublish/WorktreePublishSettings.tsx`).
5. The build status in Connections showed the answer to every update request as an error, so an accepted download read "Operation ...: running." in red and hid the real progress. "Read operation status" said nothing when it failed (`updates/JonesUpdateControls.tsx`).
6. On a machine without the newer request review, "Decision could not be confirmed" stayed until the app was reloaded, because a decided request leaves the list and only listed requests cleared it (`remoteAdmission/store.ts`).
7. The buttons on a Workstream failure notice loaded a new page instead of moving inside the app. The desktop app keeps its route after a `#`, so it never reached the settings (`workstreams/personalNotifications.tsx`).
8. An unchanged mobile sidebar row keeps the handler from its first draw, so after a neighbor settled, a move could do nothing or put the thread in the wrong place (`ThreadNavigationSidebar.tsx`).

**Repeated work**

9. The phone keeps every finished Dispatcher request. On first open it asked for history back to the oldest one, and each streamed update handled all of them again (`mobileOrchestrator/DispatcherFailureRecovery.tsx`).
10. The phone parsed every loaded Dispatcher answer again on each streamed update (`mobileOrchestrator/answerNotices.ts`).
11. The sidebar's status filter followed the one-second clock, so every thread was classified again each second (`threadStatusFilter/useThreadStatusFilter.ts`).
12. The linked threads panel was drawn again for every piece of a streaming reply, although it shows none of that text (`linkedThreads/JonesLinkedRelationshipsPanel.tsx`).

## Change

1. Each request's typed text and chosen options are saved in the browser's storage and read when the page opens. The existing cleanup covers them: a question answered elsewhere drops its saved answer, a stopped question moves the text to the message box, and removing an environment removes its answers.
2. The add field is cleared only if it still holds the item that was added.
3. Every failure counts as a failure. The text stays, the box goes back, and the existing notice appears.
4. Reading the policy again leaves the error in place. The next change clears it.
5. Only refused, failed or unconfirmed requests are errors. The computer's own status describes accepted work, a cancelled review or stopped download is a plain note, and a status read without an answer says so.
6. The mark stays only while the machine still lists the request as open.
7. The buttons use the app's router, like every other link to settings.
8. The move looks up its neighbor in the rows shown now.
9. A finished request draws no card and asks for no history while nothing loaded concerns it. Its card comes back when a later run works on the request. If that run is refused or held, the notice and its recovery button appear and are saved as before.
10. Each parsed answer is remembered until its message changes.
11. The filter follows the minute clock and also redraws when a snoozed thread wakes. Waking is still checked every second.
12. The panel reads the quiet copy of the thread, as the upstream panel it replaces does.

`questionAttachments.ts`, `connection/platform.ts`, `ThreadNavigationSidebar.tsx` and two of the test files come from upstream, so the edits there are small. The rest is in Jones-owned modules, and the new hook is recorded in the boundary list.

## Verification

Each fix has a test that fails on the code before it and passes after:

| Fix | Before | After |
| --- | --- | --- |
| 1. Typed answers | 4 failed, 13 passed | 17 passed |
| 2. Next checklist item | 2 failed, 14 passed | 16 passed |
| 3. Checklist change not saved | 1 failed, 14 passed | 15 passed |
| 4. Publish policy | 1 failed, 14 passed | 15 passed |
| 5. Update requests | 1 failed, 44 passed | 45 passed |
| 6. Unconfirmed decision | 1 failed, 19 passed | 20 passed |
| 7. Notice buttons | 1 failed, 1 passed | 2 passed |
| 8. Mobile moves | 1 failed, 12 passed | 13 passed |
| 9. Finished Dispatcher requests | 1 failed, 23 passed | 24 passed |
| 10. Dispatcher answers | 1 failed, 24 passed | 25 passed |
| 11. Idle sidebar | 2 failed (20 redraws in 20 idle seconds) | pass |
| 12. Linked threads panel | 1 failed (3 redraws for 3 pieces of text), 17 passed | 18 passed |

Measured:

- Finished Dispatcher requests, per streamed update in Node: with 300 kept, 24 ms before and about 3 ms after; with 1,000 kept, 87 ms before and 8 to 11 ms after. No history is requested for them.
- Sidebar with 900 threads, 6 idle seconds in Chromium: 6 redraws and 303 ms before, none after.
- Dispatcher with 50 loaded answers, per streamed update in Node: 87 ms before, 0.12 ms after.

On the combined branch, all changed test files and the whole `mobileOrchestrator` folder pass (209 web and 277 mobile tests). The web typecheck, lint, format, the strict boundary check and the test budget pass. It merges cleanly with current `main` and with #2105.

Not tested: a real phone, the running desktop app, a real history download, and a live server that drops its connection. That the desktop app ended on its home page (7) comes from reading its code.

Known limits:

- With the activity window turned on (it is off by default), a thread that ages out of it disappears up to a minute later than before.
- After a reload, the question card starts at its first question. The answers are all there.
- A saved answer whose thread is never opened again stays in the browser's storage, as saved message drafts do.
- After a reconnect, the checklist says "Could not ..." even if the server did get the change. Pressing Add again can then add the item twice on `main`; #2105 prevents that.
- Finished Dispatcher records are still never deleted. They now cost much less.

## Not in this PR

- The same move fault on the mobile home screen (`HomeScreen.tsx`), because #2027 changes that file.
- The same wiped checklist item on the phone (`ThreadChecklistRow.tsx`), because #2014 changes that file.
