# checkout, sweep 1

Effort: xhigh. Worktree /home/user/wt/checkout, base 5470b56eb. All paths are under apps/server/src; line numbers are main's.
Scripts and patches: /tmp/claude-0/s/643001522561/scratchpad/checkout/ (called S below). Run scripts with PATH=/opt/node26/bin:$PATH.
Scripts import the worktree, which now holds the trial fixes. To see the HEAD result, first reverse the matching patch (`git apply -R S/<name>.patch`).

Open-PR overlap was checked by file name against all open PRs, including #2102 to #2105 which are newer than the shared list. No finding below touches a file held by an open PR.

## Findings

### C1. HIGH, bug: every bound remote fetch is silently off on Git older than 2.46

- Where: jones/git/remoteFetchObservation.ts:187 and :198.
- Trigger: any repository with a remote, on a host whose Git is older than 2.46. This machine has Ubuntu 24.04's 2.43.0.
- Cause: the binding sets `remote.<name>.url=""` to clear the URL list, then checks that `git remote get-url` returns the original list. Clearing on an empty value is new in Git 2.46 (git/GitManager.ts:394 says so). Older Git appends, the check fails, and bind returns null.
- Effect of null, by caller:
  - vcs/GitVcsDriverCore.ts:12010 fetchWorktreeBaseCommit returns null, which callers read as "branch gone on the remote". ThreadLaunchService.ts:1345 then marks the fetch stage done and keeps the local base, so "start from origin" starts from a stale commit without a warning. The same call is used by mcp/WorktreeMcpService.ts:360 and :732.
  - GitVcsDriverCore.ts:3198: the background status fetch always fails, so ahead/behind stay stale.
  - GitVcsDriverCore.ts:3957: repository freshness gets no remote.
  - Recovery.ts:220: "Restore saved branch" restores the stale local commit, or reports that the branch is gone when it is only on the remote.
- Old Git is meant to work: the same function has a fallback for Git without `fetch --porcelain` (before 2.41), which cannot be reached.
- Evidence: RepoFreshness.test.ts, Recovery.test.ts and remoteFetchObservation.test.ts, unchanged from HEAD: Git 2.43.0 7 failed / 7 passed; Git 2.56.1 14 passed. Printed result of the "behind" case on 2.43: attach succeeded on the old commit. The launch and MCP effects are from reading the callers, not from a run.
- Fix (g1-trial.patch, 4 lines): recognise the older-Git output shape and run without the overlay. Trial: 2.56.1 14 of 14; 2.43.0 13 of 14.
- Remaining failure on 2.43: remoteFetchObservation.test.ts:248. If the remote is retargeted during a fetch, the call still reports the change, but the tracking ref has already moved to the new remote's commit. Without the reset the URL cannot be pinned this way. A CI test needs a simulated older Git, since CI's Git is presumably newer.
- File: remoteFetchObservation.ts. Open PRs: none.

### C2. HIGH, bug: a failed "Restore saved branch" leaves a worktree that blocks every later restore

- Where: jones/workspaceRecreation/Recovery.ts:276-311. createWorktree runs first, then `git merge --ff-only`; nothing removes the worktree if a later step fails.
- Trigger shown: the remote branch is ahead and the newer commits change a file handled by a filter from the user's Git settings (Git LFS). The merge uses the helper that ignores those settings, so the file looks locally changed. Also possible: the merge passing the helper's 10 s limit, or a stop between the two steps.
- Effect: the restore fails, `recovered-<hash>` keeps the branch, and the next restore says "may already be checked out elsewhere".
- Evidence: new test "restores a branch whose newer commits change a file the user's Git settings filter" shows both messages and the leftover worktree. S/r8-lfs-ff.mjs with real git-lfs: 5 of 5 merges refused.
- Fix (recovery-trial.patch): fast-forward before creating the worktree, with `git fetch . <sha>:refs/heads/<branch>`. Git refuses that if the branch is checked out elsewhere or would not fast-forward. Passes on 2.43.0 and 2.56.1.
- Not fixed by it: repeating attach with the same run id after success still fails. A restart cancels provider-turn.start, so this needs an in-process retry after attach. Low.
- Files: Recovery.ts, Recovery.test.ts. Open PRs: none.

### C3. HIGH, bug: a new device number locks a thread out of its recreated checkout

- Where: jones/workspaceRecreation/Native.ts:466, comparing the st_dev recorded at :423.
- Trigger: a checkout deleted by hand and recreated, then a reboot or remount that gives the filesystem another device number. jones/conversationWorkspace/ConversationDirectory.ts:138 records that macOS APFS does this and fixed the same mistake there.
- Effect: Runtime.ts:166 calls knownRecreation on every turn; each one fails with "prior recreation requires readback", and the owner gets no choice. Checkouts with a retirement receipt take another path (Runtime.ts:183) and are not affected.
- Evidence: new test "acknowledged recreation survives a new device number for the same checkout" fails on HEAD. The number is changed in the records; no real reboot was done.
- Fix: compare path and inode only; the breadcrumb is still matched exactly.
- By reading only: workspaceLifecycle/PreparedStartCheckout.ts:242 compares device numbers the same way, so an unsent start is not resent after such a reboot. It fails safe.
- Files: Native.ts, Native.testkit.ts. Open PRs: none.

### C4. HIGH, bug: a failure before anything is created still blocks the checkout for good

- Where: Native.ts:637 writes `intent`; the catch at :689 only downgrades three hold reasons.
- Trigger: any other error before `git worktree add`: a busy ref lock, the 10 s limit, a full disk or missing temp folder.
- Effect: the source id is unchanged, so every later turn stops at :608 although no checkout exists.
- Evidence: new test "a failure before the checkout is added lets a later turn recreate it" uses one short-lived ref lock and fails on HEAD. S/r5-probe.mjs shows a missing temp folder doing the same.
- Same area, low: Native.ts:351 keeps a failed Git probe for the life of the process, so one bad moment also stops other checkouts (r5-probe.mjs, second line).
- Fix: record `held` unless the add has begun or the registration removal is itself uncertain; forget a failed probe.
- Files: Native.ts, Native.testkit.ts. Open PRs: none.

### C5. MEDIUM, bug: recreated checkouts silently contain LFS pointers instead of files

- Where: Native.ts:679 through workspaceRetirement/Filesystem.ts:223, which sets GIT_CONFIG_GLOBAL=/dev/null and GIT_CONFIG_NOSYSTEM=1.
- Trigger: a filter defined in user or system settings, where `git lfs install` puts it.
- Effect: pointer text on disk while `git status` is clean, so nothing warns the agent.
- Evidence: S/r2-filter.mjs with real git-lfs: `git worktree add` gives "REAL content", recreation gives the pointer. New test "recreation runs the filters in the user's Git settings as creating the checkout did" fails on HEAD.
- Also: GIT_NO_LAZY_FETCH=1 makes recreation fail in a partial clone with missing blobs (S/r2b-partial.mjs). Jones Code makes full clones, so only for a user's own partial clone.
- Fix: populate with the user's own Git settings, keeping hooks off. Files: Native.ts, Native.testkit.ts. Open PRs: none.

### C6. MEDIUM, reliability: filling a recreated checkout is killed after 10 s and never recovers

- Where: Native.ts:656 and :679, default timeout in Filesystem.ts:223.
- Trigger: population longer than 10 s. Measured here: 40,000 small files take 0.8 s, so it needs a very large repository, a slow or busy disk, or a slow filter. Fixing C5 alone makes it likelier, because LFS downloads would then count.
- Effect: a half-filled checkout, and every later turn held. GitVcsDriverCore.createWorktree uses no deadline for exactly this reason (its own comment).
- Evidence: S/r1-timeout.mjs with an 11 s filter: killed by SIGTERM at 10.2 s, next two turns held. Trial: completes in 11.2 s and later turns work.
- Fix: no deadline on population; ship with C5. The trial leaves `worktree add --no-checkout` at 10 s. No CI test yet, since a real one takes over 10 s.

### C7. MEDIUM, bug: a deleted checkout with submodules leaves the thread with no way forward

- Where: Recovery.ts:15 needsOwnerChoice omits `stale_registration`; the hold is at Native.ts:300. A locked registration (:289) is the same.
- Trigger: a worktree folder deleted by hand after its submodules were initialised, which createWorktree does by default.
- Effect: every turn fails and the owner is not asked, although "Continue without a checkout" and a new worktree do not touch the old registration.
- Evidence: S/r7-submodule.mjs: two turns held, needsOwnerChoice false both times.
- Fix, not trialled: add `stale_registration` to needsOwnerChoice. Keeping the hold itself is deliberate and tested. Files: Recovery.ts plus a test. Open PRs: none.

### C8. MEDIUM, OWNER DECISION: a server killed during recreation leaves the branch locked

- Where: Native.ts:717-720 creates refs/heads/<branch>.lock by hand; only the finally block removes it.
- Effect: `git commit` on that branch fails with "task.lock: File exists", later turns are held, and deleting the folder does not help (EEXIST).
- Evidence: S/r6-killed.mjs shows all three.
- Not proposed as a fix: holding later turns behind an interrupted attempt is deliberate and tested. Clearing the lock safely needs an owner record and a rule for finishing or abandoning the attempt.

### C9. LOW, performance: 14 Git processes in a row before a first message is accepted

- Where: jones/ordinaryCheckout/CheckoutTargetNode.ts:98-128, called twice by CheckoutTarget.ts:80-81 even when both folders are the same. Reached from EventSink.ts:2395 for a thread's first message, scheduled tasks, agent-sent messages and delegated tasks.
- Evidence: S/p1-capture.mjs, 30 worktrees, 20 runs, median: 91 ms for the project folder and for a worktree. Trial: 25 ms (4 processes) and 46 ms (8).
- Fix (p1-trial.patch): one rev-parse for the layout, the rest at once, skip the duplicate. CheckoutTarget and CheckoutTargetNode tests: 6 passed, 1 skipped, the same as on HEAD. Open PRs: none.

### C10. LOW, bug: one unreadable entry in .git/worktrees blocks recreation of any other checkout

- Where: Native.ts:173-179. Git skips such an entry; this throws ENOENT.
- Evidence: new test "an unreadable neighbouring registration does not hide the missing checkout" fails on HEAD. Rare in practice.
- Fix: skip it. Files: Native.ts, Native.testkit.ts.

### C11. LOW, bug: recovery offers "New worktree from latest main" where it can never work

- Where: Recovery.ts:96 and :204. Trigger: a repository with no remote.
- Evidence: S/r10-noremote.mjs: the choice fails, and when the provider cannot continue without a checkout it is the only choice offered again.
- Fix, not trialled: use the local default branch when there is no remote.

### C12. LOW, noise: a warning for each metadata change

- Where: workspaceLifecycle/Provenance.ts:412. optionalCapture does nothing except log "Workspace provenance capture skipped", on each metadata update, unsettle, fork and turn start. By reading; volume not measured.

## Uncommitted in the worktree

- Tests: Native.testkit.ts (4 new cases), Recovery.test.ts (1 new test, layer moved to a helper). Lint reports process-env-in-effect in the Recovery test; fix before committing.
- Trial fixes: remoteFetchObservation.ts, Native.ts, Recovery.ts, CheckoutTarget.ts, CheckoutTargetNode.ts.
- With the trials on Git 2.43.0: 45 tests in the six workspaceRecreation files pass, t3 typecheck passes. Boundary check not run.

## Coverage

- Read fully: jones/ordinaryCheckout OrdinaryCheckout, CheckoutTarget, CheckoutTargetNode; jones/git worktreePorcelain, worktreeFolders, fullClone, gitTiming, managedWorktreeDestination, managedWorktreeRollback, remoteFetchObservation, prLookupGitState, listRefsTelemetry, repoFreshnessGit, repoFreshnessLaunch, repoFreshnessCheckout; all six workspaceRecreation production files; workspaceLifecycle WorkspaceLifecycle, RuntimeIntegration, Configuration, Provenance, TransitionStore, CheckoutSource, NativeCheckoutOwner, PreparedStartCheckout, ActiveEffectClaim, NativeOperation, NativeBoundary.
- Read in part: RepoFreshness.ts (from line 100); CheckoutIntent.ts (to 420); OrdinaryCheckoutSqlite.ts (skimmed); hooks in GitVcsDriverCore, ProviderTurnStartService, ThreadLaunchService, EventSink, EffectWorker, EffectOutbox.
- Not read: ordinaryCheckout CheckoutPreparation, LaunchPreparation, CheckoutProtocol, CheckoutCommit, CheckoutConflictIntegration, CheckoutPermitAdapter, CheckoutPreparationSchema, CheckoutPreparationMigration; workspaceLifecycle NativeSource, Protocol, RegistryCli; the remove and list worktree code in GitVcsDriverCore; most test files. Most of the ordinaryCheckout custody code is not installed in production.
- Nothing run on macOS or Windows.

## Checked and rejected

- Slow queries: the six live reads I ran through EXPLAIN QUERY PLAN on a migrated empty database all use indexes. No realistic row counts were loaded.
- Two starts on one missing checkout: the second is refused by the branch lock. Not reproduced, so not reported.
- Freshness work per thread: it is shared per repository identity.
- Porcelain parsing of locked, prunable and unusual paths: sound on reading.
- Relative worktree paths (Git 2.48+): Native.ts:177 compares the raw gitdir text, so these may never match. Suspicion only, not tested.
- Many commits in a deleted checkout's reflog cost four Git calls each in removeStale. Not measured.
