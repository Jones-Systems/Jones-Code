xhigh

WEB sweep, round 1, at main 72e71b51d. Ordered by value to the owner. No product code changed; the worktree is clean.

## WEB-3 (high, lost input): a typed answer to an agent's question is lost when the app reloads or restarts

- Claim: on web and desktop, answers in progress are held only in memory. The message box, and even the files attached to the same question, are saved; the typed answer is not.
- Where: `apps/web/src/questionAttachments.ts:40-43` (`usePendingUserInputAnswers`, `usePendingUserInputQuestionIndex`: plain `create`, no storage). The Jones mirror `apps/web/src/jones/attentionNotifications/answerDraftBridge.ts:82` only copies to other open windows over BroadcastChannel (`packages/client-runtime/src/jones/attentionNotifications/answerDraftStore.ts`), so a single window has no copy.
- Trigger: type an answer in a question card (inline, dock or pop-out), then reload the page, restart the desktop app (every update install), switch UI variation, crash, or press a WEB-2 button.
- Consequence: the question is still open and its attached files are back, but the text is gone with no notice. Question answers are often long.
- Evidence: `/tmp/claude-0/s/383164708477/scratchpad/web/WEB-3.test.ts` (copy to apps/web/src/). It types a message and an answer, fires beforeunload and pagehide, then loads the modules again on the same storage: `message: "a message"`, `answer: undefined`. The mobile app has the same defect, being fixed in open PR #2017 (mobile files only).
- Smallest fix (same approach as #2017, in the Jones bridge that already watches this store): in `startAnswerDraftBridge`, write each edited `customAnswer` into its question's saved draft (`setPrompt(questionAttachmentDraftId(env, thread, request, question), text)`), and on start put saved texts back for questions with no answer in memory. Existing pruning (`onThreadRequestsResolved` -> `pruneResolvedQuestionAttachmentDrafts`) already clears those drafts when a question closes. To check while fixing: choosing an option instead of text must clear the saved text, and nothing may list a question's saved draft as an unsent message.
- Files: `apps/web/src/jones/attentionNotifications/answerDraftBridge.ts`, its tests, possibly `apps/web/src/questionAttachments.ts`.
- openprs: none for answerDraftBridge, questionAttachments or usePendingThreadRequests. #2082 changes other files in the attentionNotifications folder; #2017 is mobile only.

## WEB-4 (medium, false success and lost text): a checklist change cut off by a reconnect is shown as saved

- Claim: when the app closes its own connection under a request (after sleep, a missed heartbeat or a network change), the request ends as "interrupted". The checklist code counts that as success.
- Where: `apps/web/src/jones/threadChecklist/checklistParts.tsx:186-192`: `failed()` returns `false` for an interrupted failure, so every callback (`:195-246`) returns `true`. Interrupted is a real outcome here: closing an RPC client interrupts its open requests (Effect `RpcClient.ts:290-292`), which the repository notes at `packages/client-runtime/src/rpc/client.ts:139-143`.
- Trigger: add, edit, check, rename, reorder or delete a checklist item while the connection is being replaced.
- Consequence: a new item's typed text is cleared from the box though nobody knows whether it was saved, and a checked box stays checked on screen (`useOptimisticChecklistItems` drops a choice only when the call returns false or the item changes). No message appears. If the server never got the change, the owner believes the item is saved or done while the server and the agent see it as missing or open.
- Evidence: `/tmp/claude-0/s/383164708477/scratchpad/web/WEB-4.browser.test.tsx` (copy to apps/web/src/jones/threadChecklist/). It gets the failure from the real Effect RPC client by closing its scope with a request in flight, and feeds it to the real panel: cause `Cause([Interrupt(1)])`, typed text `""` (was "Call the landlord about the lease"), the box shows `checked`, no toast. A socket the server drops gives an ordinary error instead and is handled correctly.
- Smallest fix: in `failed()`, return `true` for every failure. Also show the existing "Could not ..." toast for an interrupted one, since the user can not cancel these calls and the text stays for another try. One function. If the server had in fact applied the change, the item appears in the list with the text still in the box, so a second press would add it twice; that is visible and easy to undo, unlike the silent loss.
- Files: `apps/web/src/jones/threadChecklist/checklistParts.tsx`, `ThreadChecklistPanel.browser.test.tsx` (add a case).
- openprs: none for these web files (#2014 changes the mobile checklist and packages/client-runtime/src/jones/threadChecklist.ts).
- Not proven end to end: I did not replace a live session in the running app. The interruption comes from the real RPC client, the request path (`packages/client-runtime/src/rpc/client.ts:247-314`) does not turn it into another error, and the panel is real.

## WEB-1 (medium, performance): the status filter re-renders the whole sidebar every second, even when idle

- Claim: `useThreadStatusSelection` subscribes to the one-second clock, so the sidebar root (and about nine thread classifications over the whole roster) runs once per second for as long as the window is visible.
- Where: `apps/web/src/jones/threadStatusFilter/useThreadStatusFilter.ts:131` (`useNowSecond()`), used by `components/Sidebar.tsx:741`, `jones/workstreams/personalStatusFilter.ts:265-292` (six calls) and `jones/sidebarProfiles/useSidebarProfileFilter.ts:42-43` (two calls).
- Trigger: open the app with the sidebar visible; nothing else has to happen. Upstream deliberately avoids this (Sidebar.tsx:578-581: "without waking the root on every wall-clock minute"); Jones commit 275a86239 notes "The status filter renders the whole sidebar on each new second" and only works around it in a test.
- Consequence: constant main-thread work and wake-ups that grow with the thread count, on top of real updates; no visible change comes out of it. The clock only matters for the activity window, which is off by default and whose smallest unit is a minute; precise snooze wakes already arrive through `statusWakeAt`.
- Evidence: `/tmp/claude-0/s/383164708477/scratchpad/web/SidebarPerfTmp.browser.test.tsx` (copy to apps/web/src/components/ to run; real Sidebar, development build of React, 6 idle seconds):
  before: 60 threads: 6 root renders, 100 ms; 300 threads: 6 renders, 143 ms; 900 threads: 6 renders, 313 ms (17 to 52 ms every second).
  after (minute clock): 0 renders, 0 ms in all three. The 30 existing tests in useThreadStatusFilter.browser.test.tsx pass with the change.
- Smallest fix: `/tmp/claude-0/s/383164708477/scratchpad/web/WEB-1.patch` (2 lines: `useNowMinute()`, which the sidebar already subscribes to, instead of `useNowSecond()`). The `useNowSecond` mock in Sidebar.browser.test.tsx can go, and an assertion that an idle second causes no sidebar render can replace it.
- Files: `apps/web/src/jones/threadStatusFilter/useThreadStatusFilter.ts`, test in `apps/web/src/components/Sidebar.browser.test.tsx` or `useThreadStatusFilter.browser.test.tsx`.
- openprs: no open PR changes useThreadStatusFilter.ts, its test, or personalStatusFilter.ts; Sidebar.browser.test.tsx is changed by #1978; #1993 changes model.ts and useSidebarProfileFilter.ts (not the fix lines).

## WEB-2 (medium, lost input and dead end): "Open Connections" and "Open Workstreams settings" reload the whole app, and on desktop land on the home page

- Claim: the action buttons on Workstream failure notices assign `window.location.href`, which is a full page load instead of an in-app navigation. The desktop app uses hash routes, so the path is ignored after the reload.
- Where: `apps/web/src/jones/workstreams/personalNotifications.tsx:136-141` and `:168-170`; hash history: `apps/web/src/appInit.tsx:290`; the desktop lets the navigation through (`apps/desktop/src/window/DesktopWindow.ts:992-1000`, same origin) and serves index.html for it (`apps/desktop/src/electron/ElectronProtocol.ts:166-173`).
- Trigger: move a thread to a Workstream while its machine is offline, read-only or too old, or have a machine whose Workstream sync failed; press the button on the notice.
- Consequence: desktop: the app restarts its window, shows the home page (`/`) and never reaches the settings page the button names. Browser: it reaches the page, after a full reload. In both, everything kept only in memory is lost: typed answers to agent questions (`usePendingUserInputAnswers`, questionAttachments.ts:40, has no storage) and unconfirmed sends shown as "Kept in this window".
- Evidence: `/tmp/claude-0/s/383164708477/scratchpad/web/WEB-2.browser.test.tsx` (copy to apps/web/src/jones/workstreams/). It listens to Chromium's Navigation API while pressing both buttons: `{"sameDocument": false, "hashChange": false, "url": ".../settings/connections"}` and the same for `/settings/jones-code`; the desktop's hash history then resolves that address to `/`, not `/settings/connections`.
- Smallest fix: let `PersonalWorkstreamsNotifications` (already mounted for the app's lifetime) hand its router (`useRouter`) to the module, and call `router.navigate({ to: "/settings/connections" })` / `"/settings/jones-code"` from the two buttons.
- Files: `apps/web/src/jones/workstreams/personalNotifications.tsx`, `personalNotifications.test.ts`.
- openprs: #1993 and #2100 change personalNotifications.tsx, but only lines 202-227 (the unpin/un-settle notices), not these buttons.

## WEB-5 (low, repeated work): the settled-thread inbox is saved again when only its baseline changed

- Claim: `persistBatch` returns early only when neither the inbox nor a baseline changed. When just a baseline changed, it still encodes and saves the whole unchanged inbox, and the web store then parses it and reads localStorage once per dismissed notice.
- Where: `packages/client-runtime/src/jones/settlementNotifications/controller.ts:199-206` (runs `saveInbox` even when `inboxRevision === persistedInboxRevision`); the reads are in `apps/web/src/jones/settlementNotifications/localStorageStore.ts` (`saveInbox`).
- Trigger: any thread activity followed by a pause of a second or more.
- Consequence: a short main-thread stall after each pause, growing with every notice ever dismissed.
- Evidence: `/tmp/claude-0/s/383164708477/scratchpad/web/WEB-settle-perf.browser.test.ts` in Chromium: the unchanged inbox was saved 5 times out of 5. Cost of each save round: 1.6 ms (300 threads, 200 dismissed), 7.1 ms (1,500 / 1,000), 29.3 ms (1,500 / 4,000, of which 16.6 ms is storage).
- Smallest fix: call `store.saveInbox` only when `inboxRevision !== persistedInboxRevision`. One condition.
- Files: `packages/client-runtime/src/jones/settlementNotifications/controller.ts` and its test. This belongs to the packages agent.
- openprs: #2054 changes other lines of controller.ts. #1959 (also in #2087) changes the web store and limits how much dismissed text is kept, but not this repeated save. Reasonable to leave until those land.

## Needs the owner's decision

None. No security problems found.

## Looked at and found sound

All paths are under `apps/web/src/jones/` unless noted.

- Lost input and sends: `pendingSends`, `questionAnswer`, `queue`, `threadReferenceExcerpt`, `composer` (helpers, card viewport, serialization cache), `attachmentUploadRecovery.ts`, `accountRouting` (settings writes, launch recovery), `superwhisper`, `PersonalWorkstreamTitleEditor`. Storage reads in the Jones folders survive damaged data or fail closed on purpose.
- Rendering: `threadStatusFilter` (other than WEB-1), `threadMonitor` stores, `runningAgents`, `linkedThreads`, `timelineMinimap/filter.ts`, `navigation/steadySidebar.ts`, `threadResultDependencies`, `sidebarAppearance`, `desktopKeepAlive`. The attention stack costs 0.6 / 0.9 / 2.0 ms per shell event at 300 / 1,500 / 5,000 threads.
- Thread placement planning: 1 to 45 ms per drop with 30 to 200 keyless or mixed rows; 292 ms worst case only with 200 rows sharing four order keys.
- Panel find: 7 / 31 / 171 ms per refresh at 400 / 2,000 / 8,000 text nodes, only while find is open with text in it. Not worth a change now.
- Leaks and stale state: `popoutThreads`, `focusMode`, `device`, `previewHandoff`, `previewPrivacy`, `idlePageSaves`, `hostStatus/requestLatencyState.ts`, `remoteAdmission` runtime and polling, `dispatcher`, `sidebarProfiles`, `fleetUpdates` runtime, `workstreams` placement, snooze and focus helpers, `threadSidebarFocus`, `uiVariations/seenState.ts`.

## Unproven, dropped

- `pendingSends/previews.ts:26-86`: a just-sent image preview may restart its preload on each update while an agent streams. Not measured.
- `superwhisper/dispatchSuperwhisperTranscript.ts:222-226`: a reload while a transcript is being prepared might add it twice. Not reproduced.

## Not reached

- `installStatus` and `updates` panels, `historyMirror`, `worktreePublish`, `remoteAdmission/ReviewPage.tsx` and `RemoteAdmissionNotifications.tsx`, `workQueue`, `agentMessages`, `remoteDelegation`, `pullRequestReads`, `usage`, `markdown`.
- `WorkstreamGutterPane.tsx` and the Jones hooks inside `components/chat/MessagesTimeline.tsx` and `ChatView.tsx` were only skimmed. I did not measure a long thread while it streams.
- `apps/web/src/state` and `apps/web/src/connection`: only read where a finding led there.
- Nothing was tried in the running desktop app; WEB-2's desktop result comes from the hash router and the desktop source.
