# LIFECYCLE sweep 1

CLAUDE_EFFORT: xhigh

State of /home/user/wt/lifecycle (branch cloud/harden-20261225-jones-code-orchestration-lifecycle): no production code changed, nothing committed. Four existing test files hold one new case each. All four cases FAIL on purpose, because each proves a finding; do not commit them without the matching fix. Lint on the four files and the `t3` typecheck pass. The boundary check was not run. No fix below has been tried.

Final run of the four cases: 4 failed, 617 skipped. Full files were run too: EffectOutbox (35 others pass), OrphanedRunRecords (9 others pass), ProviderTurnStartService (126 others pass). For ProviderSessionManager only 3 of 448 cases were run.

## Findings to challenge, most valuable first

### L3 - A thread refused as "open in another Codex client" stays refused after that client closes

- Severity high. Confidence high on the mechanism.
- Where: apps/server/src/orchestration-v2/ProviderSessionManager.ts:4972-4995 (release condition of `retainedLoad`), with apps/server/src/jones/provider/RetainedNativeLoads.ts:41-56.
- Trigger: a message is sent while another Codex client has the conversation open, so Codex refuses the resume (`ProviderAdapterThreadInUseError`). The person closes that client and sends again, as the error text tells them to.
- What goes wrong: the failed load is kept for that thread and runtime. Every retry and later message gets the stored failure back and Codex is never asked again. It clears only when the runtime goes away: 2 minutes idle with no busy thread on the shared runtime, or a restart. Upstream has no such retention.
- Proof: ProviderSessionManager.test.ts:15030 "resumes natively again once another client lets go of the conversation". Expected ["Success", 2], got ["Failure", 1].
- Why it is not the deliberate design: loads with an UNKNOWN outcome are kept on purpose and tests pin that. This refusal is definite: CodexStartup.ts:57 already treats it as nothing applied.
- Fix: add `cause._tag === "ProviderAdapterThreadInUseError"` to the release condition. 1-3 lines, one file.
- Open PRs: 1950, 1978 and 2089 edit this file, none near these lines.

### L1 - Stop waits behind a held steer when the steer is batched or the Stop is task-owned

- Severity medium-high. Confidence high on the claim rule; the minutes-long wait is from reading (the code comment at EffectOutbox.ts:634 says Cursor can hold a steer for minutes).
- Where: apps/server/src/orchestration-v2/EffectOutbox.ts:630-639. The exemptions name only `provider-turn.interrupt` over `provider-turn.steer`, and `delegated-tasks.stop` over `checkpoint.capture`. The Jones types `interrupt-owned`, `steer-batch` and `stop-owned` were never added.
- Trigger: queued messages are promoted to the running turn as a batch, the provider holds that call, then the user presses Stop; or a parent stops a delegated child that has a held steer.
- What goes wrong: the interrupt cannot be claimed until the steer returns, so Stop appears to do nothing. Likewise `stop-owned` waits for a file checkpoint.
- Proof: EffectOutbox.test.ts:1492 "a Stop overtakes the work it can end, batched or task-owned". Four of five pairs wait: interrupt/steer-batch, interrupt-owned/steer, interrupt-owned/steer-batch, stop-owned/checkpoint.capture. The already exempt pair passes.
- Risk to check: an overtaken batch must be requeued like a plain steer. From reading, it is.
- Fix: `IN (...)` lists in that predicate, about 4 lines, one file.
- Open PRs: 2099 edits the same file about 30 lines above.

### L2 - Startup clean-up closes cards the user can still answer, and unread steers

- Severity medium. Confidence high on the wrong status; the lost message is from reading.
- Where: apps/server/src/jones/orchestration/OrphanedRunRecords.ts:188-212 (`readItems`).
- Trigger: server restart when an ended run still has a leftover open provider turn or node, plus a waiting link card or an unread steer.
- What goes wrong: both are marked "interrupted". Upstream recovery excludes link, feedback and handoff cards and unread steers (ProviderRuntimeRecoveryService.ts:~962-976). The steer requeue that runs later matches only "pending", so that user message would never be delivered (narrow window: restart between run end and requeue). The thread also stops showing that it needs an answer.
- Proof: OrphanedRunRecords.test.ts:357 "leaves cards and unread steers of an ended run to the user and the queue". Expected link "waiting" and steer "pending", got "interrupted" for both. Feedback and handoff cards are not in the test.
- Fix: exclude those three card types and `isUnreadSteer` items. A few lines, one file.
- Open PRs: none change this file.

### L5 - A first Claude or OpenCode run can be left "running" with nothing executing it

- Severity medium (bad result, narrow trigger). Confidence high on the mechanism, low on how often it happens.
- Where: apps/server/src/orchestration-v2/ProviderTurnStartService.ts:5333-5348.
- Trigger: first run on a fresh native conversation. After the "running" write commits, admission is captured a second time. That capture reads the database and rechecks holds; if it fails (for example one failed read), the start fails.
- What goes wrong: run execution never starts. The retry returns early because the run is no longer "starting", and `failStartingRun` returns early for the same reason. Nothing ends the run. I expect Stop or a restart to clear it, but did not test that.
- Proof: jones/orchestration-sync-53b686f2/ProviderTurnStartService.test.ts:4444-4470 "hands a running Claude run to its execution when its recorded ID cannot be admitted". After two starts the run is "running" and run execution was called 0 times, expected 1. The failure is injected by closing admission right after the write; the shared test harness's `capture` now runs its own revalidation, as the real one does.
- Fix idea, untested: on a failed second capture, keep the first admission and continue. It should refuse at dispatch because the native ID differs, and run execution then settles the run. About 5 lines, one file.
- Open PRs: 2089 edits this file elsewhere, and edits the test harness about 4 lines above my change.

## Found, but already covered by an open PR (do not fix)

- L6, wasted work: each start reads the full start context 57-90 times (first start 90, a second turn 57; counted with a temporary counter, since removed). PR 2101 narrows two of the three reads per check. Its description says about 32 full reads per start remain, in ProviderTurnStartService. The third read is at line 1825.
- L4, low, reading only, GitLab only: a rate-limit pause is lifted only by a successful detail read (PullRequestWatchReactor.ts:~797). An unchanged merge request can skip that read for up to 30 minutes, so a false "watch delayed" wake can follow. PR 2000 is editing this area.
- Restart holds that never clear (RestartPreparation.ts:222-270): PR 2089 adds a way out.

## Unproven, not recommended for fixing now

- C2, only with the opt-in JONES_WORKSPACE_LIFECYCLE_CONFIG: `setResendWaiting` (EffectOutbox.ts:1359) changes `attempt_count` while the claim observer (jones/workspaceLifecycle/ActiveEffectClaim.ts) compares it. By reading, a resend that waits over 10 s for a launch slot loses its claim and its row stays "running" until restart. No test written.

## For another area (provider adapters, reading only)

- CodexAdapter.ts ~14386-14404: resume failures before the request is sent (a Stop during load, an account read failure) carry no "nothing applied" marker, so they are retained as in L3. `ensureThread` has such a marker; resume has none.
- Only the Claude and ACP adapters set `unappliedSourceNativeId`. When Codex or OpenCode reports that a conversation no longer exists, a resume or native fork fails instead of continuing from portable history, as upstream does. An existing test pins keeping the Codex identity after a generic resume failure, so this may be partly deliberate.

## Read and judged sound

- EffectOutbox claim, settle, retry and prune; EffectOutboxEnqueue; EffectWorker settlement and requeue.
- RunExecutionService Jones hunks; ProviderEventIngestor; ProviderContinuationService; ProviderSwitchService.
- ProviderSessionManager Jones hunks except L3: no per-thread timer or map leak found, close and unload calls are bounded.
- ProviderTurnStartService Jones hunks except L5 and L6; ProviderTurnControlService.
- ProviderRuntimeRecoveryService; RestartContinuation; RestartBackgroundNote; RestartPreparation; AcceptedTerminalRecovery.
- ThreadSettlementService; ThreadTitleRegenerationService; ResourceCleanupService.
- PullRequestWatchReactor (except L4); PullRequestSyncReactor; ThreadPullRequestService; pullRequestWatch.
- CheckpointRollbackService Jones hunks; ContextHandoffDelivery.
- Jones changes in RunFinalizationService, ProviderAdapterRegistry, CheckpointService (imports or types only), ProviderCommitBatch, ContextHandoffService, BackgroundCompactionService, IdleCompactionService.
- jones/orchestration: SteerRecovery, LateSteer, ControlAdmission, WorkspacePreparationRead, LimitedChildResult, LimitResumeOutcome, HistoricalTerminalHistory.

## Not covered

- ProviderSessionManager: about 200 lines. Unchanged upstream code in the area was not swept, only read where a Jones change touches it.
- runtimeLayer.ts: only lines 255-460 of the wiring.
- Nothing was run against a real provider.

## Owner decisions

None. No security findings.

## Addendum after the 07:50 UTC brief update

- The four production files, RetainedNativeLoads.ts and the four test files are byte-identical on origin/main and origin/batch3, so L1, L2, L3 and L5 apply there unchanged.
- The branch has no commits yet, so the clean merge-tree result against origin/batch3 says nothing about the future fixes; recheck after they are committed.
- Open internet access changes nothing here: no test was skipped and no finding was limited by blocked sites.
