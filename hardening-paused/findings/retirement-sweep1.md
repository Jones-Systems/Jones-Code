# retirement, sweep 1

Status: sweep 1 complete. Line numbers checked against main at 5470b56eb.
CLAUDE_EFFORT: xhigh. Worktree /home/user/wt/lifecycle, HEAD 5470b56eb.
All paths below are under apps/server/src/jones/workspaceRetirement/ unless given in full.
Scratch: /tmp/claude-0/s/643001522561/scratchpad/lifecycle/ (scripts e1..e6, m1..m3, n1, g1, q, q2, s1, c1, c2; run with /opt/node26/bin/node).
Trial fixes plus tests, as one patch: /tmp/claude-0/s/643001522561/scratchpad/lifecycle/trial-all.patch
NOTE for resuming: the patch is applied in the worktree. If `git status` is clean, run `git apply` on it.

## Findings

### R1 HIGH, reliability: an interrupted request leaves the checkout "retiring" for good

- Where: RetirementExecutor.ts, `effected = true` at 581, then `restore(...removal...)`; mask at 250, and the `Effect.catchCause` that writes `partial` (676).
- Trigger: the fiber is interrupted at any time after `store.begin`. The work runs uninterruptible, so the interrupt waits and lands at the first interruptible point, the removal itself, after `effected` was set. RpcServer interrupts a client's requests on disconnect, so closing the client or losing the connection during Retire is enough. A server stop during a sweep does the same.
- Effect: receipt `partial`, state `retiring`, although `git worktree remove` never ran. Nothing clears `partial` (reconcile accepts only `intent`; a hard crash recovers, a clean stop does not). While the row exists: rename, settle, archive and delete of the thread all fail; RetentionGuard.ts:22-24 refuses every worktreeCleanup/storageCleanup settings change server-wide (run in g1.mts: refused `retiring`; unrelated settings still save).
- Evidence: e3b.mts: interrupt during observation 2 or 3 -> `partial`, removal ran 0 times, checkout exists, next run fails `retiring`. e3.mts: interrupt during removal -> `partial` even when the checkout is already gone. Temporary test on the ManagedConsumer fixture: rename/settle/archive/delete each failed "Checkout retirement held (retiring)", and rename worked once the row was deleted. New tests "an interrupted request never leaves a permanently retiring checkout" and "an interruption during native removal is settled by readback" fail before, pass after.
- Smallest fix: do not `restore` around the removal; its own timeout still ends it (checked: timeoutOption fires inside an uninterruptible region, t1.mts). Cost: a server stop waits for a running removal; a kill after that is the already handled crash path.
- Files: RetirementExecutor.ts, Retirement.testkit.ts. PR overlap: none.

### R2 HIGH, data loss: commits kept only by a turn checkpoint get no recovery ref

- Where: Qualification.ts, containment (706) and reflog tips (724). Any ref counts as keeping a commit.
- Trigger: detached HEAD with new commits, or commits dropped by reset/amend/rebase, in a checkout where a turn checkpoint was taken. The checkpoint commit has HEAD as first parent (vcs/GitVcsDriver.ts:2555, also 2719), so refs/t3/orchestration-v2/checkpoints/* "contains" it.
- Effect: retired with preservationRefs []. Deleting the thread later deletes the checkpoint refs (storageCleanup.ts cleanCheckpointRefs, 2433) and Git may then prune the commits. The recorded HEAD also cannot be recreated.
- Also: Settings > "Settled checkout scope: Contained" says every commit must be reachable elsewhere, but any thread with a checkpoint satisfies it, so the setting does not hold those checkouts.
- Evidence: e6.mts: detached and reset cases -> retired, 0 refs, commit LOST after checkpoint ref delete + reflog expire + gc. Same case without a checkpoint -> 1 ref, commit kept. New test "commits only a turn checkpoint still names receive recovery refs" fails before, passes after.
- Smallest fix: ignore refs/t3/_, refs/t3code/_ and refs/stash when deciding what keeps a commit.
- Side effects to weigh: more recovery refs; a checkout with over 50 such tips now holds as orphan_commits_bound; owners who chose Contained will see fewer removals.
- Files: Qualification.ts, Qualification.testkit.ts. PR overlap: none.

### R3 MEDIUM, data loss: a repository inside a tracked folder is deleted unseen

- Where: Qualification.ts, "submodules" stage (747). Only exact agent proposals run deletionInventory (859).
- Trigger: `git init` plus commits in a folder that also has tracked files, for example src/.git. Git status prints nothing.
- Effect: sweep and Settings paths report `retirable` and delete the inner repository with its commits.
- Evidence: e1.mts: status "", qualify retirable, retire retired, checkout gone. New test "a repository inside a tracked folder holds the checkout" fails before, passes after.
- Smallest fix: look for .git in each folder that holds tracked files, hold with nested_repository. Measured 200-560 ms per qualify for this repository's 6421 folders (m1.mts), three or more times per retirement.
- Files: Qualification.ts, Qualification.testkit.ts. PR overlap: none.

### R4 MEDIUM, performance and stuck cleanup: one Git process per reflog entry

- Where: Qualification.ts:724, reflog_containment loop.
- Trigger: `for-each-ref --contains` per tip, up to 1000 tips, in every qualify; a retirement qualifies at least three times. Cost grows with refs times tips.
- Measured on main, synthetic repository, 20,000 commits, no commit-graph (m2.mts; its refs are all checkpoint refs): 1500 refs: 5 tips 1.2 s, 50 tips 5.4 s, 200 tips 18.4 s. 6000 refs: 50 tips 18.4 s; 400 tips hits the 60 s budget -> `unknown` (timeout), so never retired. With a commit-graph, 50 tips: 2.0 s (1500 refs), 6.3 s (6000 refs).
- After, 6000 ordinary branches (m3.mts with NS=refs/heads/b): 50 tips 0.45 s, 400 tips 0.45 s. The "after" figures use branches because the R2 fix leaves checkpoint refs out of the walk.
- Smallest fix: `rev-parse <tip>^{commit}...` (fails if a commit is gone), then one `name-rev --exclude=<transient> <tips>`. A tip counts as kept only when Git names a ref for it.
- DO NOT use `rev-list <tips> --not --glob=refs/*`. My first trial did. It treats a missing line as "kept", and SC-C4 forbids that. SC-C4 is skipped on this machine's Git 2.43, so it only failed once I ran Git 2.51. A second draft without the rev-parse turned a missing commit from `unknown` into `retirable` (n1.mts); fixed, but no test covers that case yet, so add one.
- Known difference from main: if a branch has commits dated years before their parents, name-rev may not name the tip, and one spare recovery ref is written. Harmless.
- Test note: Qualification.testkit.ts:260 and :965 assert exactly 2 `--contains` calls and now see 1. NOT changed; the lead must accept updating both counts to 1.
- Files: Qualification.ts, Qualification.testkit.ts. PR overlap: none.

### R5 MEDIUM, data loss on owner Retire with preserve: staged-only content is dropped

- Where: Recoverability.ts:108 planPreservation; Qualification.ts:602 status parsing.
- Trigger: the staged version differs from both HEAD and the working file (MM, AM, AD, MD).
- Effect: the preserve commit carries the working file only, then removal uses --force. The staged text is in no commit.
- Evidence: e2.mts: all four states -> retired, `git log --all -S` finds nothing. New test "a staged version that the working file no longer holds is not preservable" fails before, passes after. docs/user/remote-access.md:274 shows thread moves do keep a differing staged version.
- Smallest fix: exclude such paths with reason staged_version, which holds. Trade-off: Retire then refuses these checkouts until the owner commits or unstages; saving the index as an extra commit would be kinder but touches PreserveBranch.ts (PR #2005). The web label list (apps/web/src/jones/storageCleanupResults/retirementCopy.ts) would show the raw code without a new entry.
- Files: Recoverability.ts, Qualification.ts, Qualification.testkit.ts. PR overlap: none for these.

### R6 MEDIUM-LOW, reliability: a personal Git ignore file makes Retire with preserve always fail

- Where: PreserveBranch.ts:145 (`git add -A --pathspec-from-file`), against Filesystem.ts:230 (GIT_CONFIG_GLOBAL=/dev/null).
- Trigger: core.excludesFile in ~/.gitconfig matches a file in the checkout. Qualification sees it as untracked and selects it; `git add` runs with the owner's configuration and refuses.
- Effect: automatic cleanup holds on `untracked` although the owner's own status does not list the file; owner Retire always ends preserve_commit_failed. Nothing is lost.
- Evidence: e4.mts -> not_retired [preserve_commit_failed]; with `-f` added -> retired (trial reverted).
- Smallest fix: add `-f`; only qualified paths are passed. File held by PR #2005, in other hunks; that PR does not fix this.

### R7 LOW, reliability: completion records are never written by the desktop server

- Where: CompletionObservation.ts:121-130. The child environment is only PATH and NODE_NO_WARNINGS.
- Trigger: the desktop app starts the server as Electron with ELECTRON_RUN_AS_NODE=1 (DesktopBackendConfiguration.ts:589,602), so process.execPath is the desktop app. Without the variable it starts the app, not Node. Other server spawns set it.
- Effect: the server blocks for up to 100 ms, then records nothing. Only optional lineage detail is lost.
- Evidence: c2.mts with a stand-in executable logged ELECTRON_RUN_AS_NODE=unset -> metadata_sink_unavailable. Not run with real Electron. The single-file t3 executable has the same shape (from reading, not run).
- Smallest fix: set ELECTRON_RUN_AS_NODE "1" in that environment. PR overlap: none.

### R8 LOW, fails open: a stopped service is missed when the checkout path has a space

- Where: NativeConsumers.ts, `uses()` (45-46), splits on whitespace; ConsumerProbe.ts argvUses handles this correctly.
- Effect: a loaded but stopped user service that points at the checkout does not hold it. A running one should still be caught by the process probe (from reading).
- Evidence: s1.mts: same service, path without a space -> used true; with a space -> used false, status complete.
- Smallest fix: also match the full path at argument boundaries, as argvUses does. PR overlap: none.

### R9 LOW, performance: two thread lookups miss the existing index

- Where: Runtime.ts:202 and :320 use bare json_extract; the index is on the CASE WHEN json_valid(...) form.
- Measured on a fully migrated database, 4000 threads with 2.5 KB payloads (q.mts): SCAN, 11 ms each; with the indexed expression SEARCH, 0.01 ms. Several times per evaluation.
- File held by PRs #1967 and #2087 (near line 211).

## Decisions for the owner

- `partial` has no way out even when genuine; the thread and all cleanup settings stay blocked.
- A never-started settle script of a deleted thread (`cancelled`) holds a shared checkout; PR #2071 leaves this open.
- Any `git fetch` in a worktree leaves FETCH_HEAD, which holds it as operation_in_progress. Tests assert this.

## Uncommitted changes in the worktree

Qualification.ts, Recoverability.ts, RetirementExecutor.ts (trial fixes R1-R5); Qualification.testkit.ts, Retirement.testkit.ts (5 new cases). PreserveBranch.ts and SettlementLifecycle.test.ts were changed for a trial and restored.

## Test state (final trial code)

- Git 2.51.0 (built from the kernel.org source, checksum matched, in lifecycle/git-new/bin; put it first on PATH): Qualification, Retirement, AgentRetirement, Behavior, Conformance, PreserveBranch, OwnerAction: 300 passed, 2 failed, 0 skipped. Both failures are the R4 call count.
- Git 2.43 (this machine): 7 reftable cases skip. Three cases fail with and without the trial fixes, and pass on 2.51: AgentRetirement "extra directory" and "nested", Conformance WSQ-08-stale. Run this folder's tests with the 2.51 build.
- The 5 new cases failed on unmodified code and pass now.
- Lint and typecheck exit 0. Boundary check NOT run. SettlementEligibility passed with the first trial version, not rerun after the R4 change.

## Suspicions, not proved

- macOS: boot id comes from kern.boottime, which may change on a clock step, making a live holder look absent. Cannot test on Linux.
- A hostname change after a crash leaves the receipt unrecoverable (Reservation.holderAbsent returns false for another host).

## Coverage so far

- Read fully: all production files in the folder except those below.
- Skimmed: ReftableObservation.ts (first 140 of 475 lines), the test files, conformance/.
- Not read: DurableCodecs.ts.
- Not covered: DeletionWorktreeRemoval.ts beyond its start (PR #2000), the terminal and provider session hooks, real macOS and Electron runs, the boundary check.

## Checked and rejected

- Stashes: live in the shared repository and survive removal.
- Rebase, merge, cherry-pick, bisect markers: held. Nested repositories in ignored or untracked folders: held.
- Names in Git output: read with -z; invalid UTF-8 holds.
- Child processes: all have a timeout. Linux process probe, duty claims and producer finalizers: fail closed.
- dist/build style names treated as regenerable, and a removal timeout ending as `partial`: deliberate, tested.
- nativeWorkloads query: 15 ms at 4,000 threads and 60,000 runs, uses the run index. recoveryBatch: 15 ms at 5,000 intents. Not worth changing.
