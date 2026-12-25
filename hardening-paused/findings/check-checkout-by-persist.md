# Skeptic check of checkout-sweep1 (by persist)

Clean worktree: /home/user/wt/check-b at 5470b56eb. Scripts: /tmp/claude-0/s/643001522561/scratchpad/check-b/ (B below). Git 2.43.0 (system) and 2.56.1 (checkout agent's build).
Status: PAUSED. Verdicts so far: C1, C2, C3. C4, C5, C10 half checked. C6, C7, C9, C11 open.

## C1: CONFIRMED, fix acceptable (needs a CI test)

- Reproduced on clean main through GitVcsDriver itself (my own probe test, B/c1-driver.log). Remote one commit ahead: Git 2.43 gives status behind 0, base null, freshness null; Git 2.56 gives behind 1, remote tip, bound. With the trial, 2.43 matches 2.56.
- Not deliberate: fetchWorktreeBaseCommit carries a working path for Git before 2.41, the test simulates it, user docs ask for Git 2.35+, and GitManager.ts:394 already treats older Git separately. No comment or test says bind should refuse older Git.
- Callers missing from the report: workspace/TaskFolders.ts:1068, legacyBootstrap/LegacyBootstrapLaunch.ts:1259, ThreadLaunchService.ts:837 and :966.
- Every fetching caller binds again and compares identity: fetchWorktreeBaseCommit (:12107), status fetch (assertRemoteStillBound), freshness (revalidate). A retarget is reported as "changed during the check".
- What is lost on old Git: the ref may move before the error. I confirmed it moves to the commit of the remote that is now configured, so the tracking ref is right for the new configuration. The rest of the test passes on 2.43 with that one assertion relaxed. fetchRemote, fetchRemoteBranch and fetchRemoteTrackingBranch are already unpinned.
- Shape by accident on new Git: no. B/c1.sh, 7 configurations (one URL, two URLs, insteadOf, plus pushInsteadOf, chained insteadOf, pushurl, empty entry): 2.56 always "same", 2.43 always the older shape.
- The pin can be kept on old Git: fetch through a temporary remote name set in the environment (`remote.<unique>.url`) with the same explicit refspecs. It worked on both versions while origin already pointed elsewhere. It loses remote.<name>.proxy, uploadpack and promisor settings unless copied, so I would not take it for this bug.
- Test: CI needs a simulated older `remote get-url` answer; otherwise nothing guards the fallback.

## C2: CONFIRMED, CHANGE THE FIX

- Reproduced on clean main with 2.56 (their test: both messages). On clean main 2.43 the case is masked by C1.
- `git fetch . <sha>:<branch>` checked on both versions (B/c2.sh): branch reflog kept (text differs), no hooks (hooksPath is /dev/null for both), diverged refused, checked out elsewhere refused, shallow and protocol v0/v1 fine, fetch.prune=true does not delete the branch.
- The deleted check is redundant: without an advance it equals the later `readback !== requestedHead`; with one, that same readback covers it.
- Problems in the trial, all reproduced (B/c2b.sh and the Recovery test):
  1. Any worktree with an unfinished HEAD (another `worktree add` running, or killed) fails the fetch: "bad object worktrees/half/HEAD". Today's merge does not. The server's own Git calls set fetch.hideRefs=worktrees for this; the helper used here strips that.
  2. `submodule.recurse=true` in the repository makes the fetch contact submodule remotes; offline it exits 1 AFTER moving the branch. Merge does not.
  3. Branch checked out elsewhere now says "could not be fast-forwarded" instead of "may already be checked out elsewhere".
- Use: `-c fetch.hideRefs=worktrees fetch --quiet --no-tags --no-auto-gc --no-recurse-submodules --no-write-fetch-head . <sha>:<ref>`. Passes on 2.56 and (with C1) 2.43, including the unfinished-worktree case. On its failure, keep the "may already be checked out elsewhere" hint. hideRefs is ignored before 2.41.
- Still open afterwards: a failure in the final readback, or a stop after createWorktree, leaves the worktree as today.

## C3: CONFIRMED, fix right

- Reproduced with a real remount, which the original report lacked: an ext4 image moved from /dev/loop0 to /dev/loop1 (B/c3.sh, B/c3.mjs). Same inode 64, st_dev 1792 to 1793. Clean main: HELD "prior recreation requires readback". Trial: accepted. So it affects Linux too, not only macOS.
- Their test fails on clean main and passes with the trial on 2.43 and 2.56.
- Path, inode and exact breadcrumb: by reading, the breadcrumb sits in the worktree's admin directory, so a hand-made replacement checkout has none and is still held. The device number never guarded against inode reuse on the same filesystem. I did not run an inode-reuse case.
- Not covered by the fix, by reading: filesystems whose inodes change on remount stay held.

## PAUSED HERE (order from M Jones, relayed by the coordinator)

Everything below is unfinished. No verdict here is final.

### C4: half checked. Reproduced; safety of the fix by reading only

- Their test fails on clean main and passes with the trial on both Git versions.
- removeStale step by step, by reading: preservation refs are written and read back before the removal; an uncertain removal throws "unknown" and the trial keeps that as `intent`. If only the last `worktree list` fails, target and admin are already gone, so `held` is safe and a retry finds the source through the pointer file. I found no path that repeats an effect or loses commits.
- Suspected gap: the journal and pointer writes (Native.ts:637-638) are outside the try, and durableFile truncates in place. A full disk could leave an empty or unparsable journal, or an `intent` that still blocks. The report lists a full disk as a trigger, so the trial may not cover it.
- Also: a removal that provably did nothing stays `intent`; the trial's message still says "reconcile" although a retry works. HIGH looks overstated: a busy lock on refs/jones is unlikely in practice.
- Next: a small tmpfs, filled before turn 1 and freed before turn 2, plus a git shim failing one command (update-ref, list after remove, remove, add). The script was written but its call never ran, so it does not exist on disk.

### C5: half checked. Their test fails on clean main, passes with the trial (both versions)

- Next: does createWorktree run the same filters; which settings the helper shuts out on purpose; the trial drops the helper's core.fsmonitor=false, core.untrackedCache=false and GIT_NO_LAZY_FETCH, and leaves GIT_CONFIG_COUNT and object-directory variables inherited.

### C6: not checked

- Next: run r1-timeout.mjs against clean main; test a filter that never exits. By reading, `recreate` holds refs/heads/<branch>.lock throughout, so with no deadline a hung filter would lock the branch until the process stops. Compare with a long finite limit.

### C7: not run. By reading it holds up

- needsOwnerChoice omits stale_registration. "Restore saved branch" would meet the same hold, while the other two choices do not touch the old registration. Next: check ProviderTurnStartService.ts:2628 and what the question offers after that failure.

### C9: not checked

- Next: compare what CheckoutTarget.ts validates around the two reads, then run the tests and p1-capture.mjs.

### C10: half checked. Their test fails on clean main, passes with the trial (both versions)

- Next: the trial's catch hides every read error, including one on the entry for this very checkout. Check that this still ends in the "admin directory unavailable" hold.

### C11: not checked

- Next: run r10-noremote.mjs against clean main and look for a comment or test that makes it deliberate.

### State left behind

- /home/user/wt/check-b (detached, 5470b56eb): only the checkout agent's test change in jones/workspaceRecreation/Native.testkit.ts is applied; trial fixes are reversed. My probe test was deleted from it.
- /home/user/wt/persist: unchanged since persist-sweep1.md; also saved as scratchpad/persist/trial-all.patch.
- No background process of mine is running; my loop devices and mounts were released.

# RESUMED. The sections below replace the PAUSED notes above.

Main moved to 8f3a892bc and PR #2105's head is origin/pr2105 (078aeef6d). Neither changes jones/workspaceRecreation, jones/git/remoteFetchObservation.ts, ordinaryCheckout or workspaceRetirement/Filesystem.ts, so none of C1 to C11 is fixed there.

## C4: CONFIRMED, CHANGE THE FIX. Severity medium, not high

- Real runs on a 6 MB tmpfs and with a git shim that fails one command once (B/c4.sh, c4.mjs, shim/git). Turn 2 is the retry after the cause is gone.
  | turn 1 failure | main, turn 2 | trial, turn 2 |
  | disk full, 0 bytes left | blocked (empty journal) | STILL blocked (empty journal) |
  | 4,096 bytes left | blocked | STILL blocked (`intent`, empty pointer) |
  | 8,192 or 12,288 left | blocked | recovers |
  | update-ref fails | blocked | recovers |
  | list fails after a finished removal | blocked | recovers |
  | `worktree remove` refuses | blocked | still blocked, deliberate |
  | `worktree add` refuses | blocked | still blocked |
- Safe: in every recovered case the files came back, both preservation refs were there and the branch tip was unchanged. No effect was repeated and no commit lost.
- Missing: the two durable writes at Native.ts:637-638 sit before the try, so the full disk named in the report is not covered. Put both inside it, and when `held` cannot be written, delete the journal (needs no space). Do not do this when creating the journal fails with EEXIST: that is another attempt's journal.
- Do not treat an empty journal as "nothing happened": `created` is written over it in place, so it can also be empty after the add.
- Keep an unproved removal as `intent`. Optional: after a failed add, record `held` if neither the path nor its registration exists.
- The new hold text still says to reconcile the journal; it should say to retry.
