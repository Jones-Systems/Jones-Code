# Sub-agent B, "stuck threads": report

Effort: `xhigh` (from `echo "$CLAUDE_EFFORT"`).
Worktree `/home/user/wt/b`, branch `cloud/harden-20261225-jace-jones-code-orchestration-stuck-threads`, two commits on origin/main 044fed1bf, not pushed, worktree clean:

- `577364411` fix(goals): let a thread go on after its goal checkpoint ends (S1a)
- `889c78015` fix(orchestration): keep unread steers and open cards at startup clean-up (L2)

4 files, +257/-6. Both faults were real and both are fixed. I started from UNFINISHED-s1a-fix-and-tests.patch and did not use trial-S1.patch.

## S1a: a finished goal blocks its thread

- Place: `apps/server/src/jones/goals/continuity/GoalContinuity.ts`, `requirementFor` (541-546 on main).
- Trigger: a goal is closed or abandoned through `t3_thread_continuity`.
- Consequence: the thread refuses every later message with "Goal continuity delivery or native ownership is held". Also, the next Codex compaction in the same run stops the turn.
- Fix: a goal that is complete or abandoned, still attached, and has no unresolved effect now counts as no goal. Used in `requirementFor`, `recordRecoveryTransition` and `prepareRecovery` (helper `endedCleanly`, line 182). Delivery history is still checked first.
- Still held, each pinned by a test case: abandoned with an unresolved effect (`terminal`); abandoned while detached (`detached`).
- Before: `2 failed | 24 passed (26)`, `expected 'terminal' to be 'nothing'` (GoalContinuity.test.ts:873). With that assertion temporarily neutralised, the compaction part failed too: `expected false to be true` (line 888).
- After: all of jones/goals/continuity, 10 files, 97 tests passed.

Your two questions:

1. Next Codex compaction in the same run after a close: it stopped the turn before the fix. It now goes on. Tested with the real CodexRecovery and the real continuity service.
2. A pending delivery left by a goal closed between a compaction's start and end: yes, it still holds the thread for ever, before and after this fix. Not fixed, see owner decision 1.

## L2: startup clean-up loses an unread steer

- Place: `apps/server/src/jones/orchestration/OrphanedRunRecords.ts`, `readItems` and `findClosures`.
- Trigger: the server restarts while an ended run still has an open node or provider turn plus a steer its agent never confirmed reading.
- Consequence: the clean-up marks the steer `interrupted`. The steer recovery that runs later in startup only looks for `pending` ones, so the message is dropped and the user is not told. Unread launch notices are lost the same way, and link, feedback and move cards are closed.
- Fix: leave `link_request`, `feedback_request`, `handoff_request` and unread steers (the existing `isUnreadSteer`, which includes unread launch notices). The upstream recovery of cut runs already has exactly these exemptions (ProviderRuntimeRecoveryService.ts:962-982). Everything else is still closed; the test checks `secret_request`.
- Before: `2 failed | 9 passed (11)`: cards and steer all `interrupted`; the startup test got `expected 'interrupted' to equal 'cancelled'`.
- After: `11 passed (11)`.

Your three checks:

- Nothing stays open for ever that a clean thread would not also leave open. Every pending steer is created with a run and a provider turn (Orchestrator.ts:9981-9984), and recovery looks at the same four ended run statuses as this pass. Cards wait for the user by design; settle, stop or archive closes a link card only while it is `waiting`, which the old behaviour prevented. The card part is from reading the code.
- Steer recovery then cancels the steer and writes one "Resend it if needed" notice. A second startup writes no event at all. Both are in the new test, on the real runtime layer.
- Active runs are unaffected: the run check comes before the exemption, the change only removes closures, and the five existing live-run cases pass. No test puts an unread steer in a live run.
- A throwaway probe also showed that a run cut at this same startup gives its steer one notice, and that an unread launch notice becomes a follow-up run once the project exists in the store.

## Checks

Run from the worktree with `$S/env.sh` and `heavy`; outputs in `/tmp/claude-0/s/754842284914/scratchpad/b/` (`s1a-*.txt`, `l2-*.txt`).

- `vp test run apps/server/src/jones/goals/continuity`: 97 passed.
- `vp test run apps/server/src/jones/orchestration/OrphanedRunRecords.test.ts`: 11 passed.
- `vp test run apps/server/src/jones/orchestration-sync-53b686f2/ProviderRuntimeRecoveryService.test.ts`: 25 passed (after both fixes).
- `vp run --filter t3 typecheck`, lint on the changed files, `check-boundary.ts --strict`: exit 0 for each commit.
- origin/work/jones-batch-3-20261225 (ead3169d6): jones/goals and the OrphanedRunRecords files are identical to main, so both faults are there. Its Orchestrator.ts changes do not touch the steer recovery. `git merge-tree` is clean against it and against main. I did not run tests on batch-3 or on the merged tree.
- No open pull request changes the four files (saved list plus 2105 and 2108-2117 checked now).

## Not checked

- No real Codex process, app or browser. No full suite.
- ProviderTurnStartService.test.ts was neither edited nor run (PRs 1950 and 2089 change it). That a message really starts after a close follows from its existing "absent" cases and from reading the code.

## Owner decisions and findings not fixed

1. MEDIUM, needs an owner decision. An unfinished recovery delivery holds a thread for ever, with no way out (GoalContinuity.ts `gateFor` 376-413, `reconcile_delivery` 734-763). Shown by a probe: (a) the goal ends between a compaction's start and end; (b) the goal is still active and the run stops or crashes between them, which looks the likelier trigger; (c) a delivery is sent, gets no answer, and the goal is abandoned (`delivery_unknown`). `reconcile_delivery` only records `quiescence_required`. Code comments, tests and PR 746 make this hold deliberate, so I left it. Possible narrow rule: release a delivery that was never dispatched.
2. MEDIUM, S1b, read only: ProviderTurnStartService.ts:1919-1926 refuses every message on a non-Codex provider while the goal record is active. PR 2089 changes that file.
3. LOW-MEDIUM, read only: an active goal with an unresolved effect refuses messages too (GoalContinuity.ts:550). Looks deliberate.
4. LOW, read only: this startup pass closes a secret card as `interrupted` but leaves `secretStatus: "pending"` (OrphanedRunRecords.ts:120-127). The web timeline pins cards by that field (MessagesTimeline.logic.ts:2861) and answering gives `agent_stopped`, so a dead card may stay pinned. Upstream recovery sets both fields to `cancelled`. Existed before; small fix if wanted.
5. LOW, read only: after a provider or conversation switch, a thread whose goal ended cannot start a new goal (`binding_mismatch`). It does not block messages.

## Draft pull request

Title: fix: stop finished goals and restarts from blocking or losing messages

**What was wrong**

1. Closing or abandoning a goal through `t3_thread_continuity` left its thread refusing every later message. If the run was still going, the next Codex compaction stopped it. The ended goal was still treated as a hold, and nothing in the app could release it.
2. At startup the server closes records left open under a run that has ended. It also closed a steer the agent never confirmed reading. The steer recovery that runs later only looks at pending steers, so the message was dropped without telling the user. Link, feedback and move cards, which can be answered after the run, were closed too.

**How it was proved**

New cases in the two existing test files fail on `main` and pass here:

- `GoalContinuity.test.ts`: a closed and an abandoned goal both held the thread as `terminal`. The test also runs the next compaction through the real Codex recovery.
- `OrphanedRunRecords.test.ts`: the steer and the three cards were `interrupted`. A second test runs the real startup recovery and expects the steer to be cancelled with exactly one "Resend it if needed" notice, and nothing more on the next start.

**What changed**

- A goal that ended while attached and with no unresolved effect counts as no goal. Goals abandoned with an unresolved effect, goals abandoned while detached, and unfinished recovery deliveries still hold the thread.
- The startup clean-up leaves unread steers (including unread launch notices) and link, feedback and move cards alone, as the existing recovery of interrupted runs does. It still closes everything else, including secret cards.

No schema, contract or upstream-owned file changes.

**Checks**

Goal continuity tests (97), startup clean-up tests (11), provider recovery tests (25), server typecheck, lint on the changed files and the strict boundary check pass.

**Not tested**

No live Codex process and no app or browser run. An unfinished recovery delivery can still hold a thread; that hold is deliberate and is not changed here.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01V9wYJRDJriJCL9BydPfxGn
