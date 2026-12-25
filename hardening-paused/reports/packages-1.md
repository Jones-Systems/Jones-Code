# packages, sweep 1 (in progress; saved as each finding is proved)

`echo "$CLAUDE_EFFORT"` -> xhigh

## Proven findings

### P1 - medium - Automatic provider updates replace a CLI that another T3 server on the same machine is using

- Where: apps/server/src/jones/provider/providerAutoUpdater.ts:60-73 (canInstall) and apps/server/src/server.ts:1322-1324.
- Ownership: jones-owned file plus a Jones wiring choice in a shared file.
- Trigger: two servers on one machine, for example the installed app and a dev server in a worktree with its own
  empty state. Jones defaults autoUpdateProviders to true (packages/contracts/src/jones/providerAutoUpdate.ts:4;
  upstream default is false), so the idle server considers itself free to install.
- Effect: canInstall reads only its own database. The idle server runs the installer while the other server's Codex
  sessions run that binary (CodexDriver.ts:313 marks it requiresInstallationWhileRunning). The machine-wide
  `installing-*` marker only holds back NEW sessions on the other server. Upstream guards this with a work lease
  that every server publishes and the updater checks; Jones leaves ProviderAutoUpdate.layer unwired, and that layer
  was the only publisher and the only checker, so both halves are gone. The reverse also holds: an upstream T3 Code
  app with auto-update on does not see work running in Jones Code.
- Proof: scratchpad/packages/p1-lease.patch holds a live lease with upstream's own workLease(), checks that
  machineHasWork() is true, then activates the updater. Output (packages/p1.out): expected [ 'personal' ] to deeply
  equal []; 12 others pass. NOT shown: a real installer breaking a live Codex turn; that step is reasoned from the code.
- Smallest fix: add `!(yield* machineHasWork())` to canInstall, and publish the lease from the Jones layer with the
  same KeepAwake.holdWhileWanted block as ProviderAutoUpdate.ts:107-119. Both halves are needed for two Jones servers.
- Files: providerAutoUpdater.ts, providerAutoUpdater.test.ts. PR overlap: #1978 lists the updater file, but its hunks
  are already in this checkout. Confidence: high on the missing guard, medium on how often it bites.

### P4 - high for Pi users (medium overall) - A Pi thread can never run again after it moves to another checkout

- Where: packages/provider-pi/src/server/adapter.ts:4270-4279 (Jones change in an upstream file; upstream ba148309 has no such refusal
  and forks the session into the new directory).
- Trigger: any workspace move of a Pi thread with history: the agent calls `t3_worktree_handoff` (mcp/WorktreeMcpService.ts, no
  driver check), or `thread.workspace.move` / `thread.metadata.update` changes worktreePath. Orchestrator detaches the session
  (Orchestrator.ts:7616) but keeps nativeThreadRef, so the next run opens Pi in the new folder and calls resumeThread.
  ProviderSessionManager.ts:7865 always passes runtimeLifecycle, so the refusal always applies in production.
- Effect: resumeThread fails with "Pi cannot publish a replacement for a native session in a different workspace." The error carries
  no `unappliedSourceNativeId`, so ProviderTurnStartService.ts:4660-4690 treats it as inconclusive, holds the binding and settles the
  run "Provider turn failed to start". Nothing changes the stored native ref, so every later run fails the same way. The user must
  start another thread or move back. The continuation message of the handoff is lost to the failure.
- Proof: packages/p4-pi-moved.patch, output packages/p4.out. Two consecutive opens: both
  "ProviderAdapterResumeThreadError recoverable=false cause=Pi cannot publish a replacement ...". The existing test
  "forks a resumed session recorded in another cwd into the runtime cwd" passes only because it opens without runtimeLifecycle.
  The orchestrator half is by reading plus the existing pinned test "during-fork-without-proof" (fork twin), not an end-to-end run.
- Not intended breakage as far as I can tell: the ACP adapter has the same situation (adapter.ts:14771-14786) and returns
  `unappliedSourceNativeId`, so its caller starts a fresh session with a handoff summary.
- Smallest fix: make Pi's refusal the same: fail with ProviderAdapterResumeThreadError carrying `unappliedSourceNativeId: resumeId` and
  a ProviderAdapterProtocolError cause (not ProviderRuntimeBindingError: hasUnknownRuntimeBinding would veto it), and let the
  resumeThread mapError pass that error through. The check runs before any native request, so "unapplied" is true.
  (Keeping the full transcript by forking and publishing the fork would be nicer but is a larger decision.)
- Files: packages/provider-pi/src/server/adapter.ts, test in packages/provider-pi/src/server/jones/adapterSuite.test.ts.
- PR overlap: none found in files.tsv for provider-pi. Confidence: high on the adapter refusal, high on the caller by reading.

### P3 - medium - One silent Cursor run ends every other Cursor thread's run

- Where: packages/provider-cursor/src/server/CursorAgentSdkProcessRunner.ts:1194-1204 (Jones change in a shared file) with
  packages/provider-cursor/src/jones/cursorWorkerDeadlines.ts (Jones-owned). All Cursor threads of an instance share one worker.
- Trigger: one run reports nothing for 10 min (15 min while a foreground tool call is open): a hung Cursor stream, or a long quiet
  foreground tool. Its `wait` then calls worker.close(false), a kill without a close request, for the whole worker.
- Effect: every other thread's healthy run on that worker fails with "Cursor SDK worker exited unexpectedly." Before the Jones
  deadline a hung run hung alone. The stalled-send path (:920-923, 60 s) does the same; there a comment and a test
  ("drains a peer's received terminal frames after a stalled send kills the worker") show it was a choice, because a stalled
  writer may still hold the agent. No such reason is recorded for the silence deadline.
- Proof: packages/p3-peer.patch, output packages/p3.out. Two sessions on one worker; the peer reports progress at 9 min; at 10 min the
  silent run times out and the peer is `peerAlive: false, peerRun: "Error: Cursor SDK worker exited unexpectedly."`.
  NOT proven: how often a real Cursor run goes silent that long (needs a Cursor account). MCP tools are not the likely cause: the SDK
  ends an MCP call after 2 min without progress (toolCallIdleTimeoutMs default 12e4 in @cursor/sdk 1.7.0).
- Smallest fix: when other sessions share the lease (lease.users > 1), end only this session through the existing closeWorkerSession
  (bounded by WORKER_CLOSE_TIMEOUT, and the worker drops deltas once the session is gone), and kill the worker only when that close is not
  acknowledged. Keep the kill for a sole user. Files: CursorAgentSdkProcessRunner.ts and its test file.
- PR overlap: only #1950 (+1 line in provider-cursor adapter.ts), not the runner. Confidence: high on the mechanism, medium on frequency.

### P5 - high - A thread whose provider session is gone can never run again (all drivers except Claude); P4 is one case of it

- Where: the gate is apps/server/src/orchestration-v2/ProviderTurnStartService.ts:4676-4700 (Jones). It replaces a native conversation after a
  failed resume only when the adapter proves nothing was applied (`unappliedSourceNativeId`, provider-core ProviderAdapter.ts:433-456).
  Upstream ba148309 started a fresh native session with a history summary after any resume failure except "in use" / "outcome unknown".
  Only Claude and one ACP case (moved workspace) supply that proof. Not supplied although the adapter knows it:
  - provider-muse/src/server/adapter.ts:2019-2025 computes `missingNativeSession` (sessionNotFound / notFound), then :2389-2399 drops it.
  - provider-opencode/src/server/v2/adapter.ts:5943 `session.get` -> SessionNotFoundError, wrapped at :5983-5993 without proof.
    Its own turn failure (:6119) tells the user "The OpenCode session no longer exists. Send the message again to continue in a new
    session." That is now false: every resend fails.
  - provider-opencode/src/server/adapter.ts:4965 `session.get` 404 (isOpenCodeNotFound exists), wrapped at :5001.
  - provider-acp/src/server/adapter.ts:14761-14767: a thread whose last turn ended `threadDisposition: "broken"` is refused before any native
    call ("the caller recovers in a fresh session"), but the error carries no proof, so the caller does not. Reached in production by
    Antigravity (apps/server/src/provider/acp/AntigravityTurnOutcome.ts:344, 356, 404). Its INVALID_MEDIA text promises "The next message
    starts a fresh Antigravity session with this thread's context"; instead the thread is stuck for good. No outside deletion needed.
    Proof: packages/p5-acp.patch/.out (real adapter): `isUnappliedSourceResume` is false for the refused broken history.
  - Pi moved workspace (P4). Codex "no rollout found" on thread/resume (CodexAdapter.ts:14494, not my file, by reading).
- Trigger: the native session was deleted or pruned outside the app (the OpenCode code handles exactly this), then any new message.
- Effect: every later message in the thread fails; no retry helps; the user has to start another thread.
- Proof: packages/p5-orchestrator.patch/.out: real orchestrator, synthetic adapter, session deleted after run 1, two more messages.
  With proof: completed, completed, completed (passes). Without: completed, failed, failed. packages/p5-adapters.patch/.out: the real Muse and
  OpenCode 2 adapters answer a missing session with ProviderAdapterResumeThreadError and `isUnappliedSourceResume` = false (2 of 2 fail).
- Not the gate's intent: its comment says "Only positive evidence allows replacement"; "session not found" from the provider, before any
  prompt, is that evidence. I would keep the gate and supply the evidence in the adapters.
- Smallest fix: set `unappliedSourceNativeId` in those resumeThread error paths, only for the exact not-found errors.
- Files: the three adapters above plus provider-pi (P4); tests in their existing test files.
- PR overlap: #2055 changes provider-opencode/src/server/adapter.ts (v1) but not this. #1978 touches the fork twin for Claude only.
  Confidence: high for Muse, OpenCode 2 and the gate; medium for OpenCode 1 and Codex (reading only).

## Settled, not worth fixing as a bug

### P2 - low - A Codex request from outside the client's scope never settles once that scope closes (upstream code)

- Where: packages/effect-codex-app-server/src/protocol.ts:547-610 (reader forked in the scope; failAllPending runs only
  from handleTermination) and :311-347 (a request made after close is still accepted into the queue).
- Proof: packages/p2-codex.test.ts.txt, 2 tests, both fail (packages/p2.out): a pending call and a new call are both
  still waiting after 2 s of real time.
- Production reach: checked the main callers. turn/steer runs in the producer scope with a deadline
  (jones/orchestration/LateSteer.ts:135-149), turn/start waits in the producer scope, config/read and calls through
  withAppServerDeadline have deadlines, interruptTurn has a session-manager timeout. NOT bounded in what I read:
  thread/compact/start (CodexAdapter.ts:14521) and thread/goal/get (CodexAdapter.ts:13745). I did not show a session
  closing during one of those, so this is a hazard, not a reproduced user-visible hang.
- If wanted: a finalizer on the protocol scope that fails pending requests and marks termination.

## Candidates, NOT proven yet

- (P3 moved to proven findings.)

## Examined so far

- effect-codex-app-server protocol.ts/client.ts Jones changes: request admission, termination and pending-map cleanup
  on peer exit read as sound (reading only).
- providerMaintenanceRunner.ts, providerUpdateVerification.ts: one update per target plus a cross-server lock; success
  is reported only after a version check (reading only).

## Startup probe count (measured, sound)

Isolated server from source, telemetry pointed at a closed port, real unsigned codex-cli 0.180.0 and a stub `claude` that speaks the SDK
control protocol (scripts packages/spawn/run*.sh, logs packages/spawn/spawns-*.log).

- Warm start (existing state): codex 3 processes (`--version` 43 ms, `app-server --help` 48 ms, one status `app-server`), claude 2 (`--version`, one
  SDK probe). No duplicates. Only the codex version/help pair ran before "ready"; ready came 4.5 s after exec (mostly loading TS from source).
- First start with an empty CODEX_HOME: one extra status `app-server`, about 0.5 s after the first, because Codex creates its home and the home
  watcher refreshes. Once per new home; not worth fixing.
- After its answer the status `app-server` is kept up to 60 s while its process group is busy (upstream). The npm shim execs, so the real CLI
  ended within 3 s; a wrapper script that stays as parent keeps it for the full minute with a `pgrep` every 0.5 s. Upstream, low.
- All provider children were gone after SIGTERM in 5 of 5 runs.

## Read and found sound: provider-acp

Whole Jones diff of adapter.ts (4805 diff lines) and jones/{inactivityRetirement,mcpActiveCall,promptInactivity}.ts, mcpOverAcpBridge.ts, runtimeModel.ts read.
A failed or interrupted open closes the runtime (finalizer registered at adapter.ts:4545 before the first spawn; replacement scope closed at 11044/11055);
endedBackgroundTaskIds, detached command maps, steerInjections, wake buffer and callback producers are bounded or cleared at turn/session end. By reading, not by test.
acp-registry, fx, kiro: only trivial Jones changes. Pi mcpExtension/mcpInjection: only the app-identity text; sound.

## P6 - NOT PROVEN YET (high for Cursor users if it holds) - A failed Cursor open may lock the thread until the server restarts

- provider-cursor/src/server/adapter.ts:3541-3557 (Jones) sets the sticky `openUnknown` for every open failure except model/sandbox rejections.
  Then openAgent refuses every later open (3414), closeSession dies (4244) and awaitLateRetirement is undefined (4284). So
  ProviderSessionManager.ts:3080 marks the scope unprovable, and RetirementLedger.blocks refuses every later open of that thread,
  on any provider ("The original native writer has not finished retiring."). The ledger is in memory only.
- Shown by running: the real Cursor SDK 1.7.0, isolated home and no credentials, answers a resume of a missing agent with
  AgentNotFoundError (code agent_not_found) in 0-1 ms (packages/p6/open.mjs). Creating with no key, a dummy key or a missing folder opens fine.
- Shown by an existing test I read but did not run: ProviderSessionManager.test.ts:10483 keeps the fence after a finalizer dies.
- Read only: CursorAgentSdkProcessRunner.ts:960-985 already knows whether the open was sent (`openTransmitted`) and rejected (`openRejected`);
  the adapter does not use it. "An unprovable writer stays fenced" is deliberate; the doubt is only about calling a definite rejection unknown.
- Not shown: the whole chain. The composed test was STOPPED before it printed a result; there is no pass or fail.
- Test: packages/p6-cursor-open.patch (also still applied, uncommitted, in the worktree).
- Smallest fix if it holds: treat an open the worker rejected, or never received, as definite: abandon the generation and return the error
  without setting `openUnknown`. PR overlap: #1950 touches one line of this file.

## STATE AT PAUSE (ordered by the owner through the coordinator, 2026-12-25)

- Doing at that moment: running the P6 test. Background task b3xjpe31e was stopped by its id. The isolated servers I started had ended.
- Worktree /home/user/wt/packages, HEAD 5470b56eb, nothing committed or pushed. One uncommitted edit, a proof test and not a fix:
  apps/server/src/jones/orchestration-sync-53b686f2/ProviderSwitch.integration.test.ts (HARDEN-P6), saved as packages/p6-cursor-open.patch.
- AcpAdapter.test.ts has no edit now. That was the P5 proof for the ACP adapter, saved as packages/p5-acp.patch and reverted after its run.
- Nothing is fixed: this was the find-and-prove phase. Proved by failing tests: P1, P3, P4, P5. P2 is proved but low.

### Leads checked and dropped

- Codex starts two app-servers at first start: a second refresh when Codex creates its home; once per new home, not worth fixing.
- Thousands of pgrep calls in run "c": my own logging wrapper called itself. Not the app. Run "d" with a correct wrapper: 7 calls.
- ACP: runtime left behind by an interrupted open, and sets that only grow: both handled, by reading.
- Driver home/environment isolation (Claude, Codex): no defect seen, by reading.

### Leads still open and unproven

- P6 above.
- Cursor spawnWorker interrupted between the spawn and the cleanup being set may leave the worker until the runner's finalizer.
- readHostWork does not count a waiting run whose pending request has the `message` capability.
- managedProvider: a settings change checked while checkProvider returns undefined, or while the identity epoch moved, waits for the next full check.
- OpenCode: interrupting the owner of a joined version probe gives the joined callers an interrupt-only failure; `opencode --version` runs again
  for each v2 open more than 60 s after the last admission, and once more per usage check.
- ProviderRegistry.refreshAll: a background pass and an auth-retry pass can probe all instances at the same time.
- ACP publishThread: a publication that failed for one native session may refuse a different one until the process exits (adapter.ts:13118-13126).

### Not covered

- provider-opencode v1 adapter.ts: only the resume path and part of the diff read (PR #2055 overlap).
- provider-cursor adapter.ts: diff read except where noted above; worker only partly (about 620 lines).
- provider-core: maintenanceResolver, startRefusal, providerControlOutcome, remoteRequestEvaluation, textGenerationOperations, lazyAdapter, failure.
- P5 for the Codex adapter is by reading only (not my file). P5 for Cursor is what P6 is about.
- No signed-in provider CLI was used anywhere.

### Exact next steps on resume

1. From the worktree: source env.sh, then heavy.sh node_modules/.bin/vp test run <the ProviderSwitch file> -t "HARDEN-P6". It asserts runs
   completed, failed, completed, completed. A failure on runs 3 and 4 proves P6; if run 3 completes, find why and drop or narrow it.
2. Record the result here, then `git checkout` that one test file to restore it (the patch keeps the test).
3. Prove or drop the open leads; read the uncovered files.
4. Have another agent try to disprove P1, P3, P5 and P6 before any fix.
