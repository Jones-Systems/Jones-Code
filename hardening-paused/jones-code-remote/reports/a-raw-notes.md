# Agent A sweep 1 notes

CLAUDE_EFFORT: xhigh

## Candidates (working)

- I1: RemoteAdmissionIntake.ts dispatchOnce: only t3_thread_send has acquireUseRelease; launch/other claims interrupted by a client disconnect or defect stay `dispatching` + claimedHere until restart. Check reachability (#2060 does not cover).
- F1: OriginCoordinator pauses a link permanently on capability_denied (running entry kept, denied cache by generation). Check a transient capability_denied path.
- N3: launch refused with a code outside isDefiniteLaunchRefusal -> row pending forever, polled forever.
- C2: OriginStore.ts:21-26 definite refusal list = 3 codes; other definite peer refusals -> pending "sent_unknown"; with screening off observe -> admission null + unknown -> provisional forever; closed_unknown never written outside tests.
- C3: no DELETE for jones_remote_origin_observations / _return_anchors / jones_remote_grant_status_cache; store.list() full read several times per loop.
- C4: decodeSync defects in OriginCoordinator run() outside isolateRow kill follower, `running` entry never removed.
- C5: Forwarding.ts:802-826 tracked send retry refused -> dependency "not_sent" although attempt 1 may have been accepted.
- C6: OriginPeerBindings.ts:79-101 + OriginCoordinator.ts:636 sticky pause on capability_denied until restart/re-link.
- C7: perf minor: linkSnapshot 1+2N queries/s; drainApproved each s; discover re-observes; IntentStore json_extract scans on every read (byTask, pendingForTarget, findByCallerKey).
- C8: runClaim/settleInterrupted bump revision without access.invalidate?
- Rejected so far: two fibers waking a row (admitOriginWake guards), recordRemoteLaunch failure (follower recovers), register reply lost (idempotent), PeerStatus/InFlight races, unlink w/o relink leaves pending (by design), 404 session loss not replayed (by design).
- I1 PROVEN at intake level: wt/a/apps/server/src/jones/remoteAdmissionIntegration/zzA_I1.test.ts fails: after caller disconnect post-creation: isLiveClaim true, observe {status dispatching, result null}, sender retry -> remote_admission_pending "needs input from the receiving owner", owner recheck -> conflict, resumeApproved leaves dispatching. Existing test RemoteAdmissionIntake.test.ts:859 asserts the pending code for a defect (needs its expectation updated with the fix).
- C2 PROVEN: wt/a/apps/server/src/jones/remoteAdmissionOrigin/zzA_C2.test.ts. Real SQLite + real Forwarding + OriginDelivery + OriginCoordinator. Peer refuses with model_unavailable / provider_unavailable / runtime_mode_escalation_denied -> row stays `pending`, same-key retry says "outcome is unconfirmed ... Do not launch a replacement", follower keeps long-polling + observe every loop (80 observes in 100 simulated min, never ends, survives restart). invalid_request control passes (released). Fix must NOT add new literals to persisted InlineReply code (older build's decodeSync throws on rollback): store unknown codes as code invalid_request + original message, or use a separate definite list.
- C2b same loop for "origin died between prepare and send" / lost reply with nothing created and receiver screening off: never closes. closed_unknown state is defined but never written.
- C4 dropped to rejected: intent() decodeSync defect only reachable with a row from another build.
- C5 to prove: Forwarding.ts:802-826; DependencyStore.resolve accepts state 'awaiting' with bound request_id, so a refused same-key retry releases an accepted wait silently as not_sent. noEffectFailures (threadResultDependencies/AdmissionObservation.ts:18) is the shared 'no effect' list to reuse for the C2 fix.
- C9 candidate (FollowUp.ts ~600-640 send): a definite peer refusal of a follow-up SEND leaves the intent pending; receipt lookup is "unknown" -> pendingForTarget blocks every later follow-up to that child forever, task_cancel does not free it. Check open PRs.
- Read: IntentStore, StopIngress, SendIngress, LaunchLookup, LaunchCancellation, LaunchFences, LaunchEvidence, shared, retry, Lifecycle, Runtime, FollowUp, OriginLookup, FinalText, SendProof, PeerMonitor, FollowerSupervision, BlockingQuestions.

## PROVEN F1 (was C9) follow-up refused by peer never settles. Medium.

- FollowUp.ts send() ~621-640 (network(...).pipe(tapError only stores remoteAdmission)); reconcile ~214-294 ("unknown" -> pending). Repro apps/server/src/jones/remoteDelegation/zzA_C9.test.ts: 3 failed: status pending, taskStatus pending, 61 lookups, new key refused "durably pending...".

## CANDIDATE G1 (HIGH if proven): serverRuntimeStartup.ts:582 runs recoverRemoteTaskQuestions inline BEFORE effect worker/command gate with no catch; ObservationHooks.ts:365-412 has no per-row isolation (recoverDelegatedTasks in Orchestrator catches per item). One undecodable observation row or one notice dispatch refused (previously rejected command id = same id forever) -> startup fails -> server never accepts commands, every restart. Need a real refusal path. Harness: orchestration-v2/Orchestrator.core-recovery.test.ts:480-600.
