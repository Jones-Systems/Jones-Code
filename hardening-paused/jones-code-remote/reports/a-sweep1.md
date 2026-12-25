# Agent A, sweep 1 (remote work between linked computers) - PAUSED, UNFINISHED

- CLAUDE_EFFORT: xhigh
- Worktree /home/user/wt/a, branch agent/a, base origin/main 5470b56eb5. Nothing committed or pushed. No product code changed.
- Stopped on the coordinator's pause message (order attributed to M Jones). The sweep is not complete.
- SECURITY: no finding below is marked SECURITY. I found nothing exploitable so far; I did not do a dedicated security review.
- Only the three throwaway repro files were run. No typecheck, lint, boundary check or existing suite was run.

## PROVEN (3)

### I1. A screened request whose caller disconnects is stuck "dispatching" until the receiver restarts. Severity: medium-high

- Where: apps/server/src/jones/remoteAdmissionIntegration/RemoteAdmissionIntake.ts ~505-515 (acquireUseRelease only for t3_thread_send; every other operation is a plain flatMap) and ~530-616 (claimedHere.add, with claimedHere.delete only after full success).
- Trigger: receiver screening is on and passes, so dispatch runs on the caller's fiber. Then the connection closes (origin 60 s POST timeout, agent cancel, origin restart, network drop), or the handler defects, or the terminal transaction fails. Applies to t3_thread_launch, t3_pending_request respond, t3_thread_configure and other non-send operations.
- Effect: the launch may exist on the other computer, but the request stays "dispatching". The origin never learns the result, a same-key retry says "This request needs input from the receiving owner.", and the owner's recheck fails with conflict/state_changed.
- Proof: `heavy vp test run apps/server/src/jones/remoteAdmissionIntegration/zzA_I1.test.ts` -> 1 failed, "expected true to be false" on isLiveClaim. Observed: liveAfterDisconnect true; observe = dispatching, result null; recheckEligible false; resumeApproved() leaves it dispatching. An existing test shows a restart settles it.
- Limit of the proof: the test interrupts the handler fiber. That a real HTTP disconnect does so was read from the effect RpcServer/McpServer source and the existing send "disconnect" test, not shown end to end.
- Smallest fix: use the same acquireUseRelease + settleInterrupted + claimedHere.delete for every operation.
- Regression test: extend RemoteAdmissionIntake.test.ts:820 it.effect.each(["disconnect","handler defect"]) to t3_thread_launch. RemoteAdmissionIntake.test.ts:859 asserts today's stuck state after a launch defect, so its status expectation would change; its no-second-dispatch check (calls === 1) must stay.
- Open PRs: #2060 edits this file but not these lines.

### C2. A linked launch the peer definitely refused stays "unconfirmed" and is polled forever. Severity: medium

- Where: remoteAdmissionOrigin/OriginStore.ts:21-26 (DefiniteRefusalCode has only invalid_request, capability_denied, remote_admission_denied); peerTransport/Forwarding.ts ~749-765 (all other codes -> pending "sent_unknown"); OriginCoordinator.ts:179-186 (null admission + unknown is provisional with no end).
- Trigger: the peer refuses before creating anything with model_unavailable, provider_unavailable, runtime_mode_escalation_denied or interaction_mode_escalation_denied, with receiver screening off (the default).
- Effect: the first call shows the real reason. A same-key retry says the outcome is unconfirmed and "Do not launch a replacement." The origin keeps polling, also after restart.
- Proof: `heavy vp test run apps/server/src/jones/remoteAdmissionOrigin/zzA_C2.test.ts` -> 3 failed, 1 passed (invalid_request control). Row still pending after 100 simulated minutes with 81 peer_status polls and 80 observes.
- Smallest fix: treat the noEffectFailures codes (threadResultDependencies/AdmissionObservation.ts:18-37) as definite. Do not add literals to the persisted InlineReply.code: an older build would throw on decode after a rollback. Store as invalid_request with the original message.
- C2b, same loop, UNPROVEN separately: origin dies between prepare and send, or the reply is lost and nothing was created, with screening off. closed_unknown exists but no non-test code writes it. Idea: close such a row as unknown once stale, telling the thread once.
- Regression test: jones/linkedThreads/forwarding.test.ts, OriginCoordinator.retry.integration.test.ts or OriginDelivery.integration.test.ts.
- Open PRs: none touches remoteAdmissionOrigin.

### F1 (was C9). A follow-up the peer definitely refused stays pending and blocks later follow-ups to that child. Severity: medium

- Where: remoteDelegation/FollowUp.ts send() ~621-640 (tapError stores only remoteAdmission) and reconcile() ~214-294 (receipt "unknown" -> pending); IntentStore.ts:562 pendingForTarget. The receiver records a rejection only for denied/cancelled admissions (orchestration/RemoteSendReceiptStore.ts:401-450); SendIngress.ts:143-149 omits linkedPeer for follow-ups because they carry expectedThreadCreatedAt.
- Trigger: the single SEND of a follow-up to a finished delegated child is refused, e.g. runtime_mode_escalation_denied (child's mode above the parent's current limit, McpToolAccess/threadAccess.ts:250) or thread_not_sendable (messages blocked on the child, Orchestrator.ts:25412).
- Effect: the task shows pending with no result, and a corrected follow-up under a new key is refused: "Remote follow-up is durably pending exact receipt reconciliation. Do not resend or launch a replacement."
- Proof: `heavy vp test run apps/server/src/jones/remoteDelegation/zzA_C9.test.ts` -> 3 failed (runtime_mode_escalation_denied, thread_not_sendable, invalid_request), "expected 'pending' to equal 'denied'". Observed after 2 h of sweeps, 96 h and a restart: intentStatus pending, taskStatus pending, taskResult null, 61 lookups.
- Limit of the proof: uses the FollowUp.test.ts fixture (real mechanism and receipt ledger, fake core/peer ports); the refusal code is injected. From reading only: cancelling the task ends it locally but leaves the intent pending, so new follow-ups stay blocked.
- Smallest fix: SEND happens once per intent, so on a noEffectFailures code without remoteAdmission, finishReservation in the parent transaction and return the original error.
- Regression test: remoteDelegation/FollowUp.test.ts, next to "definite exact refusal releases only new reservation" (~1088).
- Open PRs: #1970, #1988, #2053, #2088 edit FollowUp.ts (link replaced, in-place restart); none covers this.

## UNPROVEN

### G1. One bad remote-question row may stop the whole server from starting. HIGH if proven. TOP PRIORITY ON RESUME

- Read, not reproduced: serverRuntimeStartup.ts:582 runs recoverRemoteTaskQuestions inline, before startEffectWorker and before commands are accepted, with no catch (runStartupPhase, line 493, only adds a span). A startup failure calls commandGate.failCommandReady and options.abort (~980-1000). ObservationHooks.ts:365-412 has no per-row isolation, unlike recoverDelegatedTasks (Orchestrator.ts:27509), which catches per item.
- Possible triggers, none confirmed reachable: an observation row this build cannot decode (corruption, or written by another build); a notice dispatch refused because the parent moved to another computer (Orchestrator.ts:10745), its idle worktree is held (~25365), or it is above the runtime ceiling; a rejected receipt under the stable id server:remote-question:<key>, which would replay the refusal every start.
- Partial evidence: the existing ObservationHooks.test.ts:359 already asserts that recovery as a whole fails on an undecodable row.
- Fix idea: catch and log per row, and do not let this phase fail startup. Runtime.ts:1326 already retries the same recovery in the background.
- Open PRs: #1988 edits ObservationHooks.ts but not the recovery loop.

### Others

- C5: a refused same-key retry of a tracked awaitResult send may release an already accepted wait as "not sent" (Forwarding.ts ~802-826; DependencyStore.ts:365-377). Harness: threadResultDependencies/PeerForwarding.test.ts.
- C6: sticky pause on capability_denied for one link generation (OriginPeerBindings.ts:79-101, OriginCoordinator.ts:636). Probably low.
- C3: no retention for jones_remote_origin_observations, jones_remote_origin_return_anchors, jones_remote_grant_status_cache; store.list() reads the whole table. Not measured.
- C7: per-second queries in registration.ts linkSnapshot (1+2N) and drainApproved; json_extract scans in IntentStore. Not measured.
- C8: runClaim/settleInterrupted bump peer revisions without access.invalidate; unchecked whether long polls wake.
- One more unproven item is withheld from this public branch. M Jones has it in the reply to the first pause request.

## CHECKED AND REJECTED

- C4 decodeSync killing a follower: needs a row from another build; kept only as the constraint on the C2 fix.
- Two fibers waking one row: admitOriginWake guards on state = 'resolved'.
- Launch success with a failed recordRemoteLaunch: the follower recovers "created".
- isSending snapshot race: resolve is guarded by state.
- Lost replies to notice/attempt register: idempotent.
- PeerStatus/InFlight races: looked handled.
- Unlink without re-link leaving rows pending, 404 session loss not replayed, Lifecycle continuing at the capped delay: by design.

## COVERAGE

- Read closely: remoteAdmissionOrigin (all product files); peerTransport Forwarding, PeerMcpTransport, linkRenewal, InFlight, PeerStatus, SendOrigin, SendOriginTool; peer PeerLinks, PeerForwarding, PeerMcpClient; remoteAdmissionIntegration except the files listed below; remoteAdmission ReviewChanges, ReviewRetention, peerBookkeeping, RequestManagementStorage; remoteDelegation product files including FollowUp, OriginLookup, FinalText, SendProof, ObservationHooks, StopScope; orchestration/RemoteSendReceiptStore.
- Skimmed: threadResultDependencies, McpHttpServer, McpToolAccess, OrchestratorMcpService.sendToThread, Orchestrator dispatch path, serverRuntimeStartup.
- PR diffs read: #2060, #2092, #2072, #1983 (parts in my area); FollowUp.ts in #1970, #2053, #2088; Lifecycle/Runtime in #1955; ObservationHooks in #1988.
- Not reached: remoteAdmission RemoteAdmission, ReceiverAccess, ReviewProjection, evaluationDiagnostic; remoteAdmissionIntegration ReviewService, http, managedAccessLink, QuestionAnswerCommand, requestManagementCli, tools; peerTransport LinkedMessageOrigin, LinkedRequestContext, RequestContextSender, twoTierDecode; peer RemoteDelegation, PeerThreadRelay, linkThreadHttp, http, PeerLinkRequests, PeerClientPairing, PeerNameLookup, handoff/*; infra/relay Jones diff; infra/state-key; PRs #2010, #1993, #2025, #2034, #2084 and the rest of #1988.

## WHERE I STOPPED

Reading how message.dispatch is refused, to find a real refusal for G1. No G1 test has been written.

## NEXT STEPS

1. G1: copy the "restores remote question observations" test (orchestration-v2/Orchestrator.core-recovery.test.ts:422-600), give the parent handoff.state "departed" and add a second healthy parent, then pass the failing recovery to runOrderedV2StartupPhases and check startEffectWorker is not reached. Confirm a thread with an open remote task can really reach that state.
2. Prove or drop C5, then C6, C3, C7, C8.
3. Read the files and PR diffs not reached.
4. Have another agent try to disprove I1, C2, F1 before any fix.

## FILES

Repro tests, all complete and failing on origin/main as described; originals are untracked in the worktree, copies in reports/a/:

- zzA_I1.test.ts (apps/server/src/jones/remoteAdmissionIntegration/)
- zzA_C2.test.ts (apps/server/src/jones/remoteAdmissionOrigin/)
- zzA_C9.test.ts (apps/server/src/jones/remoteDelegation/): proves F1
  Copies must go back to those folders to run (relative imports). They are throwaway: do not merge them as new test files (test-file budget is full). reports/a/raw-notes.md holds the older rough notes.

# RESUMED 2026-12-25 on 8f3a892bc4 (effort xhigh). Running log, will be merged into the final report

- G1 PROVEN (HIGH). apps/server/src/orchestration-v2/zzA_G1.test.ts: 2 failed, 1 control passed. Real orchestrator, real thread.handoff.update commands, real observeRemoteTask. Parent moved to another computer (handoff departed) while a remote task is open, child then asks -> notice refused "This thread moved to Other computer. Continue it there." and the refusal is stored under the fixed id server:remote-question:..., so BOTH boots fail; phases reached = recover only, never effect-worker. Not fixed in pr/2105 (serverRuntimeStartup.ts and ObservationHooks.ts untouched there).
