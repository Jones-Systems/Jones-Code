# WAKEUPS, sweep 1

CLAUDE_EFFORT: `xhigh`. Worktree `/home/user/wt/wakeups`, base 5470b56eb. Nothing committed, no source file changed.
Uncommitted there: three failing tests (W1, W2, W4), all in existing test files. Copy: `<scratch>/wakeups/failing-tests-W1-W2-W4.patch`.
Paths below are under `/home/user/wt/wakeups/apps/server/src/`. No SECURITY findings.

Five findings, most valuable first: W3, W1, W2, W5, W4.

## W3. Waiting for another thread's answer re-reads that thread on every streamed update (speed)

- Severity medium, confidence high. Jones-owned.
- Where: `jones/threadResultDependencies/RequestWatch.ts:61` (`Queue.unbounded` of triggers) and `:85-91` (every stored event of the receiver is a trigger). Each trigger runs the whole `read`: one transaction plus `getThreadRecords(target, ["messages","runs","runtimeRequests"])`, which decodes every run of the receiver.
- Trigger: any thread waiting on a result (`DependencyReactor.ts:150` follows with `timeoutMs: Infinity`) while the receiver streams text. Codex flushes text every 50 ms (`orchestration-v2/Adapters/CodexAdapter.ts:543`).
- Measured (3 waiters, 400 streamed message updates, in-memory database; `scratchpad/wakeups/w3bench.test.ts`):

| Receiver has | Version                   | Full reads | CPU, including the 400 writes |
| ------------ | ------------------------- | ---------- | ----------------------------- |
| 50 runs      | today                     | 1200       | 2217 ms                       |
| 500 runs     | today                     | 1200       | 9387 ms                       |
| 500 runs     | `Queue.sliding(1)` only   | 594        | 5318 ms                       |
| 50 runs      | sliding plus event filter | 0          | 447 ms                        |
| 500 runs     | sliding plus event filter | 0          | 252 ms                        |

- Fix, about 6 lines in `RequestWatch.ts`: `Queue.sliding<void>(1)`, and skip `node.updated`, `turn-item.updated` and `message.updated` unless the message role is `user`. With that trial patch the existing `RequestWatch.test.ts` cases passed (only my W2 test failed, as intended). Reverted.
- To check when fixing: that no skipped event type is the only signal for something `read` depends on (delegated-result pending, recovered question).
- Open PRs: none touches `RequestWatch.ts` or its test.

## W1. A result wake stays stuck after a restart (lost wake)

- Severity medium by effect, low by likelihood. Confidence high that the state is stranded. Jones-owned.
- Where: `jones/threadResultDependencies/WakeObligations.ts:141` sets a hold to `armed` in the event's transaction. Only the live event consumer finishes it (`DependencyReactor.ts:396-400`). `reconcileAll` (`:335`, run at startup `:425` and after a resubscribe `:364`) never looks at `armed` holds, and `wakeEligible` excludes them.
- Trigger: a wake was refused before the provider started, a later start arms the hold, and the server stops (or the event stream drops) before the consumer handles that one event.
- Result: the hold stays `armed`, so the waiting thread is not woken with an answer that is already stored. A later accepted start on that thread re-arms and heals it.
- Proof: `WakeObligations.test.ts:450` "a restart finishes a hold that a start armed before the server stopped" fails with `expected 'armed' to equal 'consumed'`.
- Fix, about 10-15 lines: an `armed()` query in `WakeObligations.ts`, and finish each result through the probe in `reconcileAll`.
- Open PRs: 1970 and 2086 change `DependencyReactor.ts` only around lines 157-190, not this region. 1978 touches `WakeObligations.test.ts`. 2087 (batch) not compared hunk by hunk.

## W2. A wait goes silent if its event stream fails

- Severity low to medium, confidence high for the behaviour; how often it happens is unknown. Jones-owned.
- Where: `RequestWatch.ts:85-91`: the receiver stream is forked with no failure handling. That stream is bounded (1000 events or 8 MiB) and can also fail on a database read.
- Result: `observe` with no time limit keeps waiting, so a receiver run that then fails or is cancelled is not reported. An explicit answer still arrives, through the separate dependency-change path.
- Proof: `RequestWatch.test.ts:128` "a receiver event stream that fails ends the wait instead of silencing it" fails with `the wait still hangs: expected false to be true`. The test injects the stream failure; I did not provoke a real overflow.
- Fix, a few lines: on stream failure, fail the trigger queue, so `followWithRetry` retries with its backoff. Belongs in one commit series with W3. No open-PR overlap.

## W5. An armed goal resume re-reads the thread on every streamed update (speed)

- Severity low to medium (only while a self-resume is armed), confidence high. Jones-owned.
- Where: `jones/goals/GoalControl.ts:653-654`: `sink.stream({threadId, afterSequence})` runs `evaluate()` for every event, each reading all runs and messages (`:575`) and opening a transaction (`GoalStartDispatch.capture`).
- Measured (200 streamed updates; `scratchpad/wakeups/w6bench.test.ts`): with 50 messages 1678 ms CPU armed against 213 ms not armed; with 500 messages 2224 against 119 ms.
- Fix, one argument: `reactor: "withTurnItems"`, an existing `EventSink.stream` option that drops message and node updates. After: 216 ms and 127 ms. The Stop marker is a turn item, so it still arrives, and the sweep reads stored history anyway. The existing `GoalControl.integration.test.ts` passed with it. Reverted.
- Open PRs: none touches `GoalControl.ts`; 1958 touches its integration test.

## W4. An interval task drifts after a failure before dispatch

- Severity low, confidence high. Jones-added function in an upstream file.
- Where: `scheduledTasks/ScheduledTaskService.ts:1245`: `nextRunAt(current, now)` omits the due slot that the other timed paths pass (`:1171`, `:2170`, `:2329`).
- Result: each such failure moves the cadence by however late the scan was (up to the 5 s tick, or longer after sleep).
- Proof: one added assertion in `jones/scheduledTasks/scheduledDispatchReliability.test.ts:507` fails: expected `09:02:00`, received `09:02:01`.
- Fix: pass `task.nextRunAt` as the third argument. Open PRs 1459 and 2070 touch this file in other regions; none touches the test.

## Suspected, not proved (do not fix on this alone)

- `ScheduledTaskService.ts` around 1149-1191: a one-time task whose launch passes the 90 s dispatch limit is marked failed with no next run. An existing test treats a timed-out occurrence as spent, and the launch itself is uninterruptible and prepares its workspace in the background, so I found no realistic path to a lost run. Dropped.
- `ScheduledTaskService.watchRunOutcome` (about 1595) and `DelegatedTaskQuestionReactor.start`: same pattern as W2, a failed stream ends the watch until restart. Upstream code, not reproduced.
- `DependencyReactor` reconciles on every run update of every thread. Looked modest; not measured.

## For another area (core orchestration)

- `orchestration-v2/Orchestrator.ts:27282` finishes `refusals.armedBy(stored)` only from the live stream. I saw no startup recovery for `jones_start_refusal_holds` rows left `armed`, so delegated completions may have the W1 gap. Read only, not reproduced.

## Read and judged sound

- Schedule maths: 13,278 cases over 17 time zones, 2026-2028, against an independent reference: 0 differences. There is no cron type here (interval, fixed time, once, webhook).
- Due hint, scheduler loop, single-flight dispatch and permits.
- Webhook claim, dedupe and replay keys, 1 MiB limit, template, filter, signature and relay proof.
- DependencyStore generations and atomic wake admission; send and result publication.
- GoalControl receipts and locks; GoalContinuity tickets, fences and permits.
- taskContinuation idempotency; linkedThreads (2079 covers the handoff retry).
- PullRequestWatchService and pullRequestWatch supervision (`watchSupervision.ts` to line 330).
- DelegateLaunches, DelegatedWakeDelivery, AbandonedDelegatedChild.
- remoteDelegation: Runtime, Lifecycle, FollowUp (first 700 of 846 lines), FollowerSupervision, retrySchedule, PeerMonitor, SendProof, IntentStore (most), LaunchCancellation, ObservationHooks (most).
- `ThreadManagementService`: `waitForThread`, `closeAfterRun`, `awaitBackgroundTasks`. threadWait projection is pure, no waiting in it.

## Not read

- `jones/goals/continuity/`: CodexRecovery, capsule, selection, admission, model, codexTransport, RuntimeIntegration.
- `jones/remoteDelegation/`: LaunchEvidence, LaunchFences, LaunchLookup, OriginLookup, SendIngress*, SendPreparation, ShellRetention, StopIngress, StopScope, BlockingQuestions, FinalText.
- `orchestration-v2/pullRequestWatch.ts`, `jones/pullRequestWatch/checkObservation.ts`, and the stop and force-stop half of `ThreadManagementService.ts`.

## Checks

- Run: the affected test files only. Not run: typecheck, lint, boundary check (needed once fixes exist).
- Benchmarks are single runs on a shared machine.

## Owner decisions

None.
