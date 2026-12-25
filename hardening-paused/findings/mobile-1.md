xhigh

# MOBILE, round 1: findings (no product code changed; worktree /home/user/wt/mobile clean at 72e71b51d)

Four findings, best first. All timings are Node/V8 on this shared machine. Nothing was timed on a phone. No SECURITY findings, and nothing needs the owner's decision.
Scratch files are in /tmp/claude-0/s/383164708477/scratchpad/mobile/. origin/main has since gained #2068 (merged); its change to MobileOrchestratorScreen.tsx is at line 678, away from MOB-3.

## MOB-1 (high; speed and mobile data): finished Dispatcher requests are kept for ever, and on first open the phone downloads the Dispatcher's history back to the oldest one

- Where: apps/mobile/src/jones/mobileOrchestrator/DispatcherFailureRecovery.tsx, restore effect at about 543-562 and the card loop in DispatcherScopeRequests at about 334-350. Records are only ever appended: dispatcherRecoveryStore.ts:23-34, called from apps/mobile/src/state/threadOutboxDelivery.ts:426-441.
- Trigger: send requests to a Dispatcher from the phone until some fall outside the server's recent window (10 user turns / 75 items), then open the Dispatcher screen after an app start. A record outside the window has no `runId` in view, so the effect asks for history through that message, even when the record already says `completed` with its run and destination saved. Records are in send order, so the first request is for the oldest message.
- Consequence: one long history download (pages of up to 4000 items / 8 MiB) and a much bigger thread in memory, for cards that draw nothing. Every kept record also mounts a hidden card, so each streamed Dispatcher update gets slower as records build up. Records of older Dispatchers mount extra live thread subscriptions (from reading, not measured).
- Evidence: MOB-1-repro.tsx, appended to OrchestratorComposer.test.tsx, `-t MOB`.
  - 40 finished records: 40 `loadEarlierHistory` calls on one mount, the first with `throughEntryId: old-0`, and no card visible. In the test the loader is a mock. From reading environmentThreads.ts, calls made while one is loading return "busy", so expect ONE real download, not 40. Its size was not measured.
  - Time per streamed update with 0 / 100 / 300 / 1000 records: 2.86 / 9.21 / 19.98 / 76.29 ms.
- Smallest fix, tried and reverted (MOB-1-trial-fix.diff has option b):
  - (a) Skip the automatic restore when the record is finished (`terminalStatus === "completed"`, no `attention`, no `retry`). Calls 40 -> 0. All 87 existing OrchestratorComposer tests pass. Does not improve the per-update time.
  - (b) Do not mount the card for a finished record (as above, plus no `failure` and a saved `runId`) while receipts are hidden. Calls 40 -> 0; 0 / 100 / 300 / 1000 records = 2.84 / 2.12 / 2.35 / 2.92 ms. All 87 existing tests pass. I recommend (b). While unmounted, such a card no longer watches for a later change to its run (for example a rollback); the doubter should check that.
  - Neither deletes stored records. Pruning them is a separate choice and is not needed for this.
- Would edit: DispatcherFailureRecovery.tsx, OrchestratorComposer.test.tsx.
- openprs: DispatcherFailureRecovery.tsx #1943, #2087 (hunks at 41, 84, 643, 785, 879, 949) and #2097 (716); none touches 334-350 or 543-562. OrchestratorComposer.test.tsx is changed by #1943, #1993, #2070, #2087, #2097, #2100, so add the test in its own place.

## MOB-2 (medium; speed): every streamed Dispatcher update parses the Markdown of every loaded answer again

- Where: apps/mobile/src/jones/mobileOrchestrator/answerNotices.ts:310 (`answerSection(reply.text)`, a full remark parse), run before the "already recorded" and "dismissed" checks. Called from useOrchestratorAnswers.ts:44-54 whenever the projection changes. The screen stays mounted when its tab is hidden, so by reading this goes on in the background.
- Trigger: a Dispatcher with some answers loaded, while it is streaming.
- Consequence: repeated work on the thread that also handles typing and scrolling. The normal window holds about 10 turns, so expect the 5 to 10 answer figures; more only after older history is loaded, which MOB-1 causes.
- Evidence: MOB-2-repro.test.ts (copy into src/jones/mobileOrchestrator/). Nothing changed between updates. Before, 5 / 10 / 50 / 200 answers: 8.29 / 15.49 / 77.25 / 314 ms per update. With a WeakMap keyed on the message object, 5 / 10 / 50: 0.01 / 0.02 / 0.06 ms.
- Smallest fix, tried and reverted (MOB-2-trial-fix.diff): that WeakMap. The existing answerNotices tests pass. It relies on unchanged messages keeping their object between updates, which I confirmed by reading the reducers.
- Would edit: answerNotices.ts, answerNotices.test.ts. openprs: none for either.

## MOB-4 (medium; wrong result): with Workstreams on, "Move up" / "Move down" can do nothing or put the thread in the wrong place

- Where: apps/mobile/src/features/home/HomeScreen.tsx:609-617 with :930, and apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx:578-586 with :732. The Jones wrapper `moveWithinWorkstream` uses the `threadListItems` of the render that made it. LegendList redraws a row only when its key, data or `extraData` changes (apps/mobile/node_modules/@legendapp/list/react-native.js:6644), so an unchanged row keeps an old handler.
- Trigger: threads a, b, c, d in one Workstream. (1) b settles or leaves, then "Move up" on c. (2) b is moved up, then "Move up" on c.
- Consequence: (1) nothing happens and no message is shown. (2) c jumps to the top instead of moving up one.
- Evidence: MOB-4-all-repro.test.ts (copy into src/features/workstreams/); both tests fail on main. In both, row c compares equal before and after, so the list does not redraw it. (1) old handler -> null, current handler -> c,a,d. (2) shown b,a,c,d; old handler -> c,b,a,d; current handler -> b,c,a,d. Test (2) builds the reordered rows by hand.
- Not proved: the whole Home screen or sidebar end to end. That `extraData` stays the same in these cases is from reading (`listedThreadGroups` is cached by content; `bindingRevision` holds group ids, not the visible order).
- Smallest fix, NOT run: wrap both in the existing `useStableCallback` (apps/mobile/src/lib/useStableCallback.ts).
- Would edit: HomeScreen.tsx, ThreadNavigationSidebar.tsx, plus a test. openprs: HomeScreen.tsx #2027 (hunks at 1022 and 1061, another area); ThreadNavigationSidebar.tsx none; listProjection.test.ts none.

## MOB-3 (low; wrong state): an answered clarification leaves its old Dispatcher under "Other dispatcher requests and drafts" for good

- Where: apps/mobile/src/jones/mobileOrchestrator/MobileOrchestratorScreen.tsx:239-243 adds every `mobileOrchestratorReplies` row, accepted ones included. OrchestratorComposer.tsx:770 hides accepted rows, so there is no way to dismiss one.
- Trigger: answer a Dispatcher's question on the phone, then switch to another Dispatcher.
- Consequence: the old one is listed as outstanding; opening it shows an empty composer with nothing to finish or dismiss.
- Evidence: MOB-3-repro.tsx, appended to OrchestratorComposer.test.tsx, `-t MOB3`: fails on main, passes with the fix. (My first version of this test asserted after opening the row, which hides the list, and passed wrongly; I corrected it.)
- Smallest fix: skip rows whose `state` is `accepted`.
- Would edit: MobileOrchestratorScreen.tsx, OrchestratorComposer.test.tsx. openprs: #1993 (hunks at 70 and 637, another area); #2068 has merged.

## Checked and dropped

- MOB-5 candidate, "a closed Workstream shows the previous one's threads": it fails in isolation, but useWorkstreams.tsx:149 gives the sheet a key per Workstream, so it cannot happen in the app.

## Seen by reading only, not proved, no fix proposed

- apps/mobile/src/features/threads/ThreadQueueControl.tsx: "Send now" returns silently for a non-first queued message of an imported-history thread, and on a server without `queuedRunStart`. #1978 and #2036 change this file.
- apps/mobile/src/state/use-composer-drafts.ts:2098: "Clear message" clears the whole composer if the recovered text was edited. Possibly intended.

## Looked at and found sound (by reading; no tests run for these)

- Outbox and drafts: thread-outbox*, threadOutboxDelivery, use-composer-drafts (sign-out archive, restore, Orchestrator recovery), pending thread creation, failed-thread recovery, composer state, mobile-preferences.
- Connection: background-activity, catalog-store, storage. App.tsx.
- Jones changes in threads, home, settings, cloud and workstreams features.
- All of apps/mobile/src/jones, except the part of threadChecklist named below.
- Native: composer editor and workspace navigation (Kotlin), sidebar tab bar (Swift), app.config.ts, and the expo-network, expo-modules-jsi and gesture-handler patches.
- mobile-nitro: the Jones diff (connection runtime and storage, jones/*, scheduled tasks, settings screens).

## Not covered

- Anything on a phone or simulator: real timings, native behaviour, the Home screen end to end.
- jones/threadChecklist/ThreadChecklistRow.tsx after line 200; the effect patch; translations; upstream-owned mobile code; mobile-nitro outside the Jones diff.
- Typecheck, lint, format and the boundary check were not run, because no product change was kept.
