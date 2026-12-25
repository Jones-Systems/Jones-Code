xhigh

# WEB: attempts to disprove other agents' findings

Worktree /home/user/wt/web at 72e71b51d; everything reverted, clean. Scratch in /tmp/claude-0/s/383164708477/scratchpad/web/. Timings are Node on this shared machine, not a phone.

## MOB-1: STANDS WITH CHANGES. The problem is real; fix (b) as written REMOVES a notice and a recovery action. Use the variant below.

- Strongest counter-argument 1 (failed): the snapshot builder does not narrow `runs`, so an old record might still find its run and never ask for history. False with the real server code. SQLite store + getThreadSnapshotWindow with the options ws.ts:1762 uses + buildBoundedThreadStreamSnapshot: a thread of 60 or 300 turns x 10 items ships 12 runs. Turn 1's run and message are both absent and hasMore is true.
  - Real download size for a jump to turn 1 (one page): 60 turns 317 KiB / 150 rows with turn folding, 1013 KiB / 500 rows without; 300 turns 1.8 MiB / 870 rows with, 5.9 MiB / 2900 rows without. Synthetic items of about 1.5 KB in and out.
  - A thread of 12 turns is NOT affected (run still in the window), so "outside the window" means past about 12 turns here, not 10.
  - Test: web/doubt-MOB1-window.test.ts (copy into apps/server/src/orchestration-v2/, `-t "DOUBT window runs"`; it throws to print).
- Strongest counter-argument 2 (succeeded, against fix b): a card matches routing calls by request id across EVERY run of the thread (dispatcherFailure.ts, dispatcherRoutingCalls `exact`; receipts.ts recentOrchestratorReceipt), not only its own run. The owner's answer to a clarification starts a later run that is told to route "under the original request ID" (requestRecovery.ts:156-165). So: request completes with a question -> owner answers -> record becomes finished -> later run routes and is refused.
  - Main: "Dispatcher routing blocked. Target host unreachable. Held before send." with "Start on vps instead", and the attention is saved. With (b): nothing is shown or saved, and `claimed` stops DispatcherReceipt from covering it. An unconfirmed later send is lost the same way.
  - Later rollback of the run: main shows "Dispatcher rolled back"; (b) shows nothing.
  - Not lost: Send again (needs a saved failure on a run that never started; impossible for a completed run). I found no server path that turns a completed run back to running or failed.
  - Test: web/doubt-MOB1-composer.test.tsx (copy over OrchestratorComposer.test.tsx, `-t DOUBT`; it throws to print the screen text).
- Change the fix needs (tried and reverted, web/doubt-MOB1-variant.diff):
  1. Leave a finished record unmounted only if the loaded projection of its own thread holds nothing about it: `projection?.thread.id === record.threadId && observeDispatcherRequest(record, projection) === null && dispatcherRoutingCalls(record, projection).length === 0`, and receipts hidden.
  2. Add option (a) in the restore effect, for finished records of other Dispatchers, which stay mounted.
  - Result: 0 history calls for 40 finished records; all three lost notices return; all 87 existing tests pass. With 75 tool calls in view, 0 / 100 / 300 / 1000 records: 4.3 / 4.3 / 5.1 / 10.1 ms, against 4.7 / 11.7 / 26.9 / 86.5 ms on main.
  - Add the "later run is refused" case as the regression test, not only the call count.
- Left over: finished records of older Dispatchers still mount a card and a thread subscription each. A late refusal that has already left the window is no longer found by itself (true of a and b too).

## MOB-2: STANDS. The WeakMap fix is safe as written.

- Strongest counter-argument: a message changed in place, or a deduplicated or corrected message, would keep its object and return the old section. I could not make that happen.
  - Reducers copy: applyOrchestrationV2ThreadTextDelta spreads the message (orchestrationV2Projection.ts:804-809); message.updated puts in the new payload object (:622, upsertEntity -> replaceById -> slice). History merges keep held objects and only add. I found no in-place assignment to a message field in client-runtime, shared or mobile.
  - Test through the real reducers with every message deep-frozen (an in-place write would throw): after 20 text deltas all 20 other messages are the same objects; after message.updated on one answer only that object is new, and the changed text is seen, on main and with the fix. File: web/doubt-MOB2.test.ts.
- Snapshots and reconnects: a snapshot replaces every object, so each answer is parsed once more and the old entries can be collected. A resume that only sends new events keeps the objects. Neither returns old data: the section depends only on `text`.
- Streaming replies never enter the map (`reply.streaming` is checked first). The cached section is only read or spread, never changed.
- Repeated: 5 / 10 / 50 answers 9.6 / 21.5 / 84.8 ms per update on main, 0.02 / 0.02 / 0.07 with the fix. All existing answerNotices tests pass.
- Limits to state in the PR: about 2 ms per answer with 12-bullet synthetic answers, in Node. Replies without the answer header were already skipped, so a Dispatcher that only routes gains nothing.

## MOB-4: STANDS WITH CHANGES. Real for (1) a neighbour that settles or leaves, and for a move made on ANOTHER device. Case (2) as written ("b is moved up" on this phone) is REFUTED.

- Strongest counter-argument (half succeeded): while a move made on this phone is pending, computeThreadMoveAvailability returns nothing (client-runtime/src/state/threadOrder.ts:206), so every row loses canMoveUp/canMoveDown, threadListRowsAreEqual is false, and every visible row is drawn again; the same happens when the pending order clears. The finder built the reordered rows by hand and skipped this step.
- Test with the real builders and a real pending order (web/doubt-MOB4.test.ts, copy into apps/mobile/src/features/workstreams/, `-t DOUBT`). "Move up" on c in a,b,c,d, handler kept by the list against current handler:
  - own move of b first: b,c,a,d / b,c,a,d (c drawn 3 times) -> no bug.
  - the same move arriving from another device: c,b,a,d / b,c,a,d -> wrong place.
  - b settles, or b is removed: null / c,a,d -> nothing happens, no message.
- LegendList 3.9.0 (installed) does keep the old handler: the row element is cached on [itemKey, data, extraData] (react-native.js:6644), and `data` is replaced only when itemsAreEqual is false (:4105-4125). renderItem is not part of that cache.
- `extraData` does not save it: each field comes from projects, environments, settings, selection or search, or is cached by content (listedThreadGroups); bindingRevision holds assignments, group ids and colours, not the order. From reading; the full Home screen was not mounted. The React Compiler is on (app.config.ts:599), so the object is not new on each render.
- What hides it in practice: any change to the row itself (status, time label) draws it again, so recently active threads heal within a minute; quiet threads do not.
- useStableCallback is safe here: moveWithinWorkstream runs only from a menu action, never during render, and the hook updates in an insertion effect of every commit. HomeScreen has no early return before :609, so the hook order is stable. It is used 47 times in the app already.
- Change needed: correct the PR description and base the regression test on the settle case. Do not present "b moved up on this phone" as a trigger.

## MOB-3: NOT DECIDED (reading only, no test run)

- For the finding: `accepted` is a final state. Delivery only takes `queued` and `issued` rows (clarificationReplyDelivery.ts:30-34), nothing moves a row out of `accepted`, and OrchestratorComposer.tsx:770 hides accepted rows, so the owner cannot dismiss one. The reply itself is not outstanding any more.
- Open counter-argument: the accepted row may be the only way back, on the Dispatcher screen, to an old Dispatcher that is still working on the answered request. Once answered, that request's card draws nothing, and useOrchestratorAnswers watches only the current Dispatcher. Skipping the row could then hide a request whose answer has not arrived. Not checked: whether the card shows "working", "held" or a failure for that request in that state, and whether an existing test (OrchestratorComposer.test.tsx around 1444 and 2231) expects the row.
- History: the loop came with ed368ed875 "fix(mobile): preserve Orchestrator requests through reconnects". I had not read its reason.

## RT-4, RT-5, RT-6: NOT DECIDED (only the findings were read; no code or test checked in this round)

- RT-4: still to check whether an unchanged cursor can come back while a loaded record has changed (expiry, decision on another device). If it can, skipping reconcileFeed would show an outdated request as current.
- RT-5: still to check whether swallowing the failure leaves an old list marked as current, and whether an approval re-reads the record before it acts.
- RT-6: it is in worktreePublish/http.ts:152, not in remoteAdmission. Still to check a decision that times out on the client while the server applies it: is it sent again, and does the screen claim it failed?

## State at pause (paused by order of M Jones)

- Decided: MOB-1 STANDS WITH CHANGES, MOB-2 STANDS, MOB-4 STANDS WITH CHANGES. Not decided: MOB-3, RT-4, RT-5, RT-6.
- Next steps on resume: (1) MOB-3: read the two existing tests and the reason in ed368ed875, then test an accepted reply whose request on the old Dispatcher is still working, with and without the fix. (2) RT-4 and RT-5: run rt4.repro.test.ts from /home/user/wt/runtime in /home/user/wt/web, then try the cases above. (3) RT-6: the same with rt6.repro.test.ts, plus a late server success.
- Files in /tmp/claude-0/s/383164708477/scratchpad/web/: doubt-MOB1-window.test.ts, doubt-MOB1-composer.test.tsx, doubt-MOB1-variant.diff, doubt-MOB2.test.ts, doubt-MOB4.test.ts. The tests print by throwing, so they fail on purpose; none is ready to commit.
- The MOB-1 variant is a trial only: not linted, type-checked or committed.
- Nothing was pushed or committed. No security findings.
