# Hardening group `jones-code-data`: PAUSED

- **State:** paused a second time on 2026-12-25 by order of M Jones, a few minutes after a restart. Do not continue until told to resume.
- **Task tag:** cloud-024d2bbf. Focus: server storage and lifecycle.
- **Branch:** `cloud/harden-20261225-jones-code-data-paused`, from `main` at `5470b56eb`.
- **Everything here is unfinished.** Nothing is fixed on `main`, and no pull request has been opened.
- **Not for merging.** This file and `hardening-paused/` are working notes. Make real fix branches from current `main`.

## Changed since the first pause

This section overrides the tables below where they differ.

- **C1:** the fix now has a test that simulates older Git and a remote changed during the fetch. The `checkout` sub-agent had staged it but not committed it, so treat it as untested until it is run again.
- **C4:** confirmed, severity medium, and the fix needs changing. A full disk still blocks the checkout, because the two journal writes at `workspaceRecreation/Native.ts:637-638` sit outside the `try`. Details are in `check-checkout-by-persist.md`.
- **F1:** the bug is confirmed, but the trial fix does **not** work on a real server. There every provider session leaves a `pending` row in the runtime journal. Only Codex ever proves its processes ended, so the next check refuses the cleanup (`DeletionAdmission.ts:188`). A real fix is larger. Do not ship the one-line trial alone.
- **R1 to R5:** `mirror` had only just started checking them. No verdicts.
- **Not started again:** C5 to C11, F3, F4a, M9, M10, the new R4 design, and the final C2 and C3 commits.

### New facts for the next start

- `main` was at `8f3a892bc` at the restart. All four trial patches still applied to it.
- The overseer's rule: if any open PR touches a file, leave the file alone and report the finding.
- That makes these report-only for now: M6 and M7 (`SearchGitProbe.ts`), M8 (`HistoryMirror.ts`), F2 as drafted (`storageCleanup.ts`, `EventSink.ts`) and R6 (`PreserveBranch.ts`). M1 and M3 need their tests in another file, because `WorkspaceInspection.integration.test.ts` is held.
- PR #2105 combines about 52 fixes from other agents. I found none of our findings fixed there.
- Four topic branches exist only on the old machine and hold no commits: `cloud/harden-20261225-jones-code-data-retirement`, `-checkout`, `-workspace` and `-deletion`.
- `hardening-paused/scripts/second-pause/` holds the new scripts and logs.

## Where the process stopped

| Step                                             | State                                                      |
| ------------------------------------------------ | ---------------------------------------------------------- |
| Sweep 1: find and prove                          | Done in all four areas. Mirror's follow-up is partly done. |
| Another sub-agent tries to disprove each finding | Partly done, see the Check column below                    |
| Final fixes, PRs, CI                             | Not started. The code here is trial fixes only.            |
| Sweeps 2 to 5                                    | Not started                                                |

## What is on this branch

- One commit per area with trial fixes and tests: `persist`, `mirror`, `retirement`, `checkout`. They share no files.
- `hardening-paused/findings/`: the full reports, with triggers, evidence, rejected ideas and coverage.
- `hardening-paused/scripts/`: the proof scripts, with `.txt` added so no tool runs them. They hold absolute paths from the old machine.
- `hardening-paused/patches/checkout-Recovery.test.ts.patch`: the C2 test, kept out of the commit because it fails lint (it reads `process.env`).
- The four areas were tested one by one, never together. Typecheck, tests and the boundary check have not been run on this branch.

## Findings

Paths are under `apps/server/src`. Line numbers are from `main` at `5470b56eb`.
"Trial" means a trial fix is on this branch.

### Deleted-thread cleanup (sub-agent `persist`)

| ID  | Severity       | Problem                                                                                                                                                                            | Trial | Check                                          |
| --- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ---------------------------------------------- |
| F1  | High           | A thread deleted while its session is live never gets its worktree cleaned (`jones/cleanup/DeletionAdmission.ts` ~317)                                                             | Yes   | Bug confirmed end to end; fix not checked      |
| F2  | High to medium | Every sweep re-checks every finished deletion and adds a permanent 19 KB row each time (`storageCleanup.ts` ~1561)                                                                 | Yes   | Not checked                                    |
| F3  | Medium to high | The runtime journal is read with 2N+1 queries inside a write transaction: about 0.8 to 1 s at 2,000 entries, about 170 ms with the trial (`jones/cleanup/RuntimeUseStore.ts` ~265) | Yes   | Not checked                                    |
| F4a | Medium         | A removal that ended `unknown` can never be closed once its event is pruned, and it blocks deleting the project (`DeletionAdmission.ts` ~599)                                      | Yes   | Not checked; loosens a guard, so check it hard |

F4b, F5, F6 and F7 are owner decisions, listed below. F8 and F9 are low and only in the report.

### Search, inspection and history mirror (sub-agent `mirror`)

| ID         | Severity                | Problem                                                                                                                                                             | Trial                  | Check                                          |
| ---------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------- |
| M7         | High on Git before 2.45 | File listing and file search fail in a workspace with a symlink, because the probe passes an option older Git rejects (`jones/workspace/SearchGitProbe.ts:196,303`) | Yes                    | Confirmed; add one line, see "Before resuming" |
| M9         | High                    | A save is reported as failed although the file was written, and the next save is then refused (`workspace/WorkspaceFileSystem.ts:751`)                              | Yes                    | Not checked                                    |
| M10        | Medium to high          | One brief search-worker fault leaves a project's search dead until a run finishes there (`workspace/WorkspaceEntries.ts:418,529,821`)                               | Yes                    | Not checked                                    |
| M6         | Medium to high          | A re-included symlink kills the search worker, so content search fails while the index warms up (`SearchGitProbe.ts:386`)                                           | Yes                    | Confirmed; ship with M7                        |
| M3         | Medium                  | `t3_work_diff` shows the base's newer work as undone by a branch that is behind (`jones/workspaceInspection/inspect.ts:141,167`)                                    | Yes                    | Confirmed                                      |
| M1         | Medium                  | `t3_work_read` hides top-level names in repositories with over 20,000 files (`inspect.ts:266`)                                                                      | Yes, corrected version | Confirmed                                      |
| M8         | Low                     | A new offline mirror route has no reader ticket for up to 30 minutes (`jones/historyMirror/HistoryMirror.ts:698`)                                                   | Yes                    | Not checked; file held by PRs #2090 and #2100  |
| M2, M4, M5 | Low to medium           | Fetch limits and errors, and file names that are not UTF-8                                                                                                          | No                     | Not checked                                    |

### Worktree retirement (sub-agent `retirement`)

All in `jones/workspaceRetirement`. No other sub-agent has checked these yet.

| ID         | Severity          | Problem                                                                                                                             | Trial                     |
| ---------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| R1         | High              | A disconnect or server stop during a retirement can leave the checkout `retiring` for good (`RetirementExecutor.ts:581`)            | Yes                       |
| R2         | High, data loss   | Commits kept only by a turn checkpoint get no recovery ref, and can be lost when the thread is deleted (`Qualification.ts:706,724`) | Yes                       |
| R3         | Medium, data loss | A Git repository created inside a tracked folder is deleted unseen (`Qualification.ts:747`)                                         | Yes                       |
| R4         | Medium            | One Git process per reflog entry: 18.4 s for 50 entries at 6,000 refs, 0.45 s with the trial (`Qualification.ts:724`)               | Yes, change it first      |
| R5         | Medium, data loss | Retire with preserve drops a staged version that differs from the working file (`Recoverability.ts:108`)                            | Yes                       |
| R6         | Medium to low     | A personal Git ignore file makes Retire with preserve always fail (`PreserveBranch.ts:145`)                                         | No; file held by PR #2005 |
| R7, R8, R9 | Low               | Completion records on desktop, stopped services with a space in the path, two lookups that miss an index                            | No                        |

### Checkout recreation and remote fetch (sub-agent `checkout`)

| ID       | Severity                     | Problem                                                                                                                              | Trial | Check                                            |
| -------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----- | ------------------------------------------------ |
| C1       | High on Git before 2.46      | Every bound remote fetch is silently off, so new tasks can start from a stale commit (`jones/git/remoteFetchObservation.ts:187,198`) | Yes   | Confirmed; needs a test that simulates older Git |
| C2       | High                         | A failed "Restore saved branch" leaves a worktree that blocks every later restore (`jones/workspaceRecreation/Recovery.ts:276`)      | Yes   | Confirmed; change the fix                        |
| C3       | High                         | A new device number after a reboot or remount locks a thread out of its recreated checkout (`workspaceRecreation/Native.ts:466`)     | Yes   | Confirmed with a real remount                    |
| C4       | High claimed, probably lower | An error before anything is created blocks that checkout for good (`Native.ts:637,689`)                                              | Yes   | Half checked                                     |
| C5       | Medium                       | Recreated checkouts silently hold Git LFS pointers instead of files (`Native.ts:679`)                                                | Yes   | Half checked                                     |
| C6       | Medium                       | Filling a checkout is killed after 10 s and later turns stay held (`Native.ts:656,679`)                                              | Yes   | Not checked; no deadline may be wrong            |
| C7       | Medium                       | Deleting a checkout with submodules fails every turn, with no choice offered (`Recovery.ts:15`)                                      | No    | By reading only                                  |
| C9       | Low                          | 14 Git processes in a row before a first message is accepted (`jones/ordinaryCheckout/CheckoutTargetNode.ts:98`)                     | Yes   | Not checked                                      |
| C10      | Low                          | One unreadable worktree entry blocks recreating others (`Native.ts:173`)                                                             | Yes   | Half checked                                     |
| C11, C12 | Low                          | A choice offered that cannot work; a noisy warning                                                                                   | No    | Not checked                                      |

## What each sub-agent was doing at the pause

- **`persist`:** checking checkout's findings. Verdicts for C1, C2 and C3; C4, C5 and C10 half done; C6, C7, C9 and C11 open.
- **`mirror`:** closing its own gaps. M9 and M10 are new. Query plans on a large database not started.
- **`checkout`:** checking mirror's findings. Verdicts for M7, M6, M3 and M1; four small checks not run.
- **`retirement`:** checking persist's findings. The usage limit cut it off, so its notes are thin; the lead added its F1 result.

## Before resuming

- **M7:** the check asks for one more line. It is in the pause reply to M Jones, not on this public branch.
- **C2:** use the `git fetch` options listed in `check-checkout-by-persist.md`, and keep the "may already be checked out elsewhere" hint.
- **R4:** keep the direct query when there is only one commit and batch only for several. The two tests that expect exactly two `--contains` calls then stay unchanged. Add a test for a reflog entry whose commit is gone.
- **Git versions:** the old machine had Git 2.43. Several existing tests fail there on untouched `main` because of C1 and M7. Test on a newer Git as well.
- **Already red on `main`:** the test budget check fails for `apps/web` (414 files, limit 413). PR #2098 covers it.

## Next steps

1. Finish the checks: R1 to R5, M9 and M10, F1 to F4a, then C4 to C11.
2. Turn confirmed trials into final fixes on fresh branches from `main`. Look at the open PRs again first: there were 114.
3. Open at most four PRs. Suggested, most valuable first:
   1. Worktree retirement: R1 to R5.
   2. Checkout recreation and remote fetch: C1 to C7, C10.
   3. Search and saves: M7, M6, M9, M10.
   4. Deleted-thread cleanup: F1 to F4a.
   - M1 and M3 (one file) have no place in these four yet. They could join the third if it stays coherent.
4. Run sweeps 2 to 5 on the parts listed as not covered in each report.

## Decisions for M Jones

- **F4b:** an open `unknown` removal blocks deleting its project with only a generic error, and is never retried.
- **F5:** a second deleted thread at the same worktree path can never be cleaned. Fixing it needs a migration.
- **F6:** a small index for open deletions. Needs a migration.
- **F7:** scratch-folder cleanup cannot remove anything in production, because nothing provides the service it needs.
- **C8:** a server killed while recreating a checkout leaves its branch locked.
- **R, `partial`:** a retirement that really did stop half-way has no way out, and blocks all cleanup settings.
- **R, fetch:** any worktree that has run `git fetch` is never retired. Existing tests assert this.
- **M2:** whether `t3_work_fetch` should support repositories as large as this one.
