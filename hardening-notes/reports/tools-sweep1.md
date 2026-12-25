# TOOLS sweep 1

`echo "$CLAUDE_EFFORT"` = xhigh
Worktree /home/user/wt/tools, branch cloud/harden-20261225-jones-code-orchestration-tools, base 5470b56eb. Status: COMPLETE. Nothing is committed and no source file is changed; only tests were added. The test diff is also saved as <scratch>/tools/sweep1-tests.patch.

Result: 6 confirmed findings (T1-T6). No SECURITY findings. No owner decisions needed, except the polling trade-off in T6.
Tests: the 5 edited test files give 7 failed, 147 passed. The 7 failures are exactly the new or extended cases below. Lint, format and the server typecheck pass on the edits. The strict boundary check was not run (no source change yet).

Paths below are relative to /home/user/wt/tools/apps/server/src.

## Confirmed findings, most valuable first

### T2. t3_thread_launch ignores notifyOnCompletion for keyed launches and for launches on a linked environment

- Severity: high (lost wake-up). Confidence: high, reproduced.
- Where: mcp/toolkits/project/handlers.ts:432-449 (a local launch with clientRequestId returns before the notice at :823) and :838-866 (registered without a hook for forwarded calls).
- Trigger: an agent passes `notifyOnCompletion: true` ("Wake you once when its first run ends") with `clientRequestId`, or with the `environmentId` of a linked environment, then ends its turn.
- What goes wrong: the option is accepted and dropped. The caller is never woken and stays idle after the child finished. Only a local launch without a key gets the notice.
- Cause: upstream wraps the tool in `McpToolAccess.afterForwarding` and calls `notifyWhenLaunchEnds(..., environmentId)`. Both the baseline ba148309d (:741) and the merge's upstream parent 6620d0316 (:739) have it; merge 60c5f2fd0 does not, so the `environmentId` parameter is now never passed. The keyed path never had the notice.
- Also lost: keyed launches return no `link` (the tool says to mention it; the same test asserts this) and record no `launchedFrom` (by reading). Linked launches no longer join the caller's thread group (by reading; the upstream hook at :765-767 did it).
- Proof: mcp/toolkits/project/handlers.test.ts, "wakes the caller when a $name launch it asked to follow ends". local passes; keyed and linked fail: `AssertionError: expected 'no notice' to contain 'ended: completed'`. The peer, thread waits and dispatch are mocked.
- Fix (small, 1-2 files): after ClientLaunch.launch, add the link and call notifyWhenLaunchEnds when runId is set. Its command ids are stable, so a replay should not notify twice; add a test for that. Pass launchedFrom in the keyed request. Restore the afterForwarding wrapper with the notice and the group step.
- Open PRs: none touch the source. 1984 touches handlers.test.ts, so expect a possible test-file conflict.

### T1. One refused t3_worktree_handoff stops the thread from ever moving to a worktree

- Severity: high to medium. Confidence: high for the lock-out, reproduced.
- Where: mcp/WorktreeMcpService.ts:676-680 (mismatch refusal), 745-760 (`reserveHandoff` runs before the checks), 762-776 (already attached, branch exists), 789-800 (`git worktree add` fails after phase "checkout_issued"). Journal: jones/conversationWorkspace/ConversationPolicy.ts:607-645.
- Trigger: the agent names a branch that is taken, or one Git refuses, then tries another name as the message invites.
- What goes wrong: the journal row is written before the checks and keyed to the first request. Every later call is refused with "A handoff already exists. Retry with the original clientRequestId, branch and other inputs." The original request cannot succeed either while the branch stays taken.
- By reading only: the same row also blocks attachForTerminal and attachForTurn.
- Proof: mcp/WorktreeMcpService.test.ts, "lets a thread hand off with another branch after a taken branch" and "... after a branch Git refuses". Both fail: `WorktreeMcpFailure: A handoff already exists. ... at WorktreeMcpService.ts:678`. The harness uses a real repository and real refs; `createWorktree` is a stub, so the second case simulates Git's refusal.
- Fix (small, 2 files): let a different request replace a row still in phase "reserved", where nothing was issued. When `git worktree add` fails with a typed error and neither branch nor path exists, step the row back to "reserved". Rows past that stay refused. The second half needs care: an unknown outcome must stay held.
- Open PRs: 1935 and 2087 change WorktreeMcpService.ts, not these lines. 1957, 1959, 1961, 1964, 1967, 1976, 1978 and 1993 change ConversationPolicy.ts only around HandoffBlocked (~205-213).

### T3. A keyed launch reports every worktree refusal as an unresolvable base

- Severity: medium-low. Confidence: high, reproduced.
- Where: jones/mcp/clientLaunch/ClientLaunchService.ts:580-591.
- Trigger: t3_thread_launch with clientRequestId and a worktree `branch` that already exists. By reading, also a nested branch name, a project that is not a Git repository, or a wrong `repositories` path.
- What goes wrong: the answer is always "The requested worktree base could not be resolved. No thread was created." The agent changes the base, which was right, and fails again. The unkeyed path names the real problem.
- Proof: jones/mcp/clientLaunch/ClientLaunchHandlers.test.ts, "a keyed launch says that its branch is taken": `expected 'The requested worktree base could not…' to include 'Branch "feature/taken" already exists'`.
- Fix (1-2 files): use the error's own message plus the hint the unkeyed path builds (`worktreeCheckHint`, project/handlers.ts ~:88). That file imports ClientLaunch, so move the hint to a neutral module to avoid an import cycle. No open PR overlap.

### T5. Launch lookup decodes the launched thread's whole history to find one run

- Severity: medium-low (speed). Confidence: high, measured.
- Where: jones/mcp/clientLaunch/ClientLaunchService.ts:190-193 (`getThreadProjection`, only `.runs` is used).
- Trigger: t3_thread_launch_lookup, t3_thread_launch_fence and keyed t3_thread_launch once the thread exists. A replay of an accepted launch looks up twice.
- Measured (in-memory SQLite, 1.8 KB per tool call, median of 7): 500 tool calls 8.4 ms, 3,000 48.6 ms, 10,000 173.7 ms (45.7 MB). `getThreadRecords(id, ["runs"])`: 0.2-0.3 ms at every size. Script: scratchpad/tools/bench2.ts.
- Fix: read `["runs"]` records. One line plus test mocks. No open PR overlap.

### T4. delegate_task gives base-ref advice when the branch is the problem

- Severity: low. Confidence: high, reproduced.
- Where: jones/mcp/delegatedTaskWorkspace/DelegatedTaskWorkspace.ts:125-140.
- Trigger: delegate_task with a worktree strategy whose `branch` is taken.
- What goes wrong: "Branch "taken" already exists ... Pass a branch, tag, or commit that exists there, or set startFromOrigin:true ...". The advice contradicts the refusal.
- Proof: DelegatedTaskWorkspace.test.ts, assertions added at the end of "checks a named base against the parent's project before accepting it". Fails on "Pass a branch name that does not exist yet".
- Fix: share T3's hint. PR 1978 changes the imports and the end of this file, not this block.

### T6. The Workstream fleet asks a peer that waits for a person every 5 seconds, for ever

- Severity: low (wasted network work). Confidence: high on the count, medium that it is unwanted.
- Where: jones/workstreams/personal/fleetWorker.ts, end of `pass` (~:380-396): only `peer_unavailable` enters the backoff.
- Trigger: a designated peer that nobody has approved. By reading, also `peer_access_required`, `peer_update_required` and `conflict`.
- Measured: 721 enrolment calls to one peer in one simulated hour, each also resolving the peer link. An unreachable peer backs off to one call per 2 minutes.
- Proof: jones/workstreams/personal/service.test.ts, "asks a peer that waits for a person less and less often": `expected 721 to be at most 40`. The limit of 40 is my choice, not an existing rule.
- Trade-off: the fast poll is how the authority notices an approval within 5 seconds; nothing else signals it. With the 2-minute cap an approval could take 2 minutes to show. A 30-second cap for these states would cut most of the traffic. If the lead prefers to leave it, drop the test.
- Open PRs: none touch fleetWorker.ts. 1972 and 2087 touch service.test.ts.

## Not proved or not worth a fix now

- mcp/OrchestratorMcpService.ts:~4083: a pinned provider without a model uses `models[0]`, not the user's starred or visible model as `instanceDefaultModel` does (:2202). It matters only when the owner's routing policy reroutes agent pins. By reading only, low.
- jones/mcp/delegateTaskKey.ts `resolveDelegateCommandId` loads all the parent's subagents per new keyed delegate_task: 5.3 ms at 200 tasks, 23.8 ms at 1,000, 79.4 ms at 3,000 (16.6 MB); ids only 0.5 ms. Needs a new narrow read; worthwhile only for very large dispatchers.
- docs/orchestration-v2/orchestrator-mcp-server.md:~357 says "Launch has no retry key". Stale: t3_thread_launch has clientRequestId plus lookup and fence tools. One-sentence fix that can ride with T2/T3.
- mcp/WorktreeMcpService.ts performHandoff: a failing `duty.hold` after createWorktree leaves the worktree behind. Not the production path. By reading only.
- OrganizationMetadataMcpService.listThreadMetadata reads and sorts the whole shell snapshot per page. Not measured.
- Dropped after checking: missing pinnedAt (normalised to null by the store); "Worktree setup cancelled." on shutdown (upstream behaviour); readOwnerExcerpts paging (bounded, ends correctly); always-show treating a failed shell read as not settled (harmless); host admission skipped in schedulePreparation (needs all of: no launch preparation service, no held workspace, no existing setup).

## For another area

- jones/slotPool/SlotPoolLivePorts.ts:147 and jones/dispatcher/DispatcherSlotService.ts:361 use the same `models[0]` default as above. By reading only.

## Read and judged sound (apart from the findings above)

- jones/mcp (all): clientLaunch claim, receipt and fence share a transaction; pinPlacement, attachment forwarding, threadContentEvidence, decisionSnapshot (deadlines, process group, output cap), settlementRestore, storageCleanup, providerUsageLimits, userResponseRequest, fleetCheckpoint, settings, routingIndex, organizationMetadata.
- jones/workstreams: writes and their reads share a transaction; autoRoute records its decision before the model call and closes interrupted rows at startup.
- jones/threadConfiguration (all).
- orchestration-v2/ThreadLaunchService.ts (all): reservation, replay and cleanup follow recorded receipts.
- mcp/ Jones changes: OrchestratorMcpService (330-6041), McpHttpServer, McpSessionRegistry, McpInvocationContext, McpToolAccess, threadAccess, AcpMcpStdioBridge, AgentMcpServers, PreviewAutomationBroker, ThreadMetadataMcpService, delegatedTaskModes.
- mcp/toolkits Jones changes: worktree, project, thread, environment, orchestrator, device, attachment, html, issues, pullRequests, message, preview, previewControls.
- jones/nativeCreation: dispatch, preparation, workspace preparation, physical ports, setup custody and executor, provider execution and executor, and most of both SQLite files. Steps are one-shot and hold an unknown outcome instead of replaying. Production installs NativeCreationAuthorityUnavailable, so this path is dormant.

## Not read

- jones/nativeCreation: most of NativeCreationAuthority, all of NativeCreationProviderGuard, the worktreeObservation folder, and the last parts of the two SQLite files.
- For upstream-owned files in mcp/, mainly the Jones changes were read, not every upstream line.
- Nothing was tested against a real linked environment, a real provider or a running server.
