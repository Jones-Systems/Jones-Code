# mirror, sweep 1

Effort: `xhigh`. Base: main at 5470b56eb. Worktree `/home/user/wt/mirror`, nothing committed.
Trial fixes and tests are uncommitted there and saved per topic in
`/tmp/claude-0/s/643001522561/scratchpad/mirror/patches/`.

## Findings

### M7 HIGH, bug: workspace search breaks on Git older than 2.45

- Where: `apps/server/src/jones/workspace/SearchGitProbe.ts:196` and `:303`; effects at `nativeSearchRuntime.ts:1084`, `:1508`, `:1731-1765`.
- Trigger: the server's `git` is older than 2.45. Every probe passes the global option `--no-lazy-fetch`, which Git added in 2.45.0 (checked: absent from v2.44.0 `git.c`, present in v2.45.0 and its release notes). Ubuntu 24.04 ships 2.43.0, which is what this machine has.
- Effect: Git exits 129, "unknown option".
  - A workspace with a symlink that no `.ignore` decides: file listing and file search fail with "Repository presence is unavailable". Jones-Code itself has 30 tracked symlinks.
  - Content search while the index warms up never gets its git grep answer.
  - Files excluded only by `.git/info/exclude` or the global excludes file appear in results.
- Evidence: on unmodified main here, `vp test run apps/server/src/workspace/WorkspaceSearchIndex.test.ts apps/server/src/jones/workspace/nativeSearchRuntime.test.ts` gives 9 failed, 33 passed. "uses real fixed Git operations" in `SearchGitProbe.test.ts` fails too. With the trial fix all pass. CI evidently runs a newer Git, so it does not see this.
- Fix: drop the option and set `GIT_NO_LAZY_FETCH: "1"` in the probe environment, as other Jones Git code does.
- Files: `SearchGitProbe.ts`, `SearchGitProbe.test.ts` (the pinned argument list loses the flag and gains an assertion on the variable).
- PR overlap: `SearchGitProbe.ts` held by PR #2006, which changes the query check near line 572 and keeps the flag. No shared lines.
- Not known: which Git the owner's hosts run.

### M3 MEDIUM, bug: `t3_work_diff` shows the base's newer work as undone by the branch

- Where: `apps/server/src/jones/workspaceInspection/inspect.ts:141` and `:167`.
- Trigger: mode `committed` or `all` on a branch that is behind its upstream or the given `base`, for example `base: "origin/main"` after main moved.
- Effect: base tip and head are compared directly, so files only the base changed come back as reversed patches marked `committed`. The commit log in the same answer is right (`base..head`). An agent reviewing the branch sees deletions nobody made. Upstream's own diff uses `base...HEAD` (`vcs/GitVcsDriverCore.ts:7402`).
- Evidence: new test "leaves out of a branch's committed changes what only its base has since gained" fails on main: got `base-only.txt, own.txt, shared.txt`, expected `own.txt`. Passes with the trial fix.
- Fix: diff from `git merge-base base head`, falling back to the base when there is none. The returned `base` is unchanged.
- Files: `inspect.ts`, `WorkspaceInspection.integration.test.ts`.
- PR overlap: none on `inspect.ts`. The test file is held by PR #2096, which edits its imports and appends at the end; my tests sit before the first test, but the import blocks may conflict.

### M1 MEDIUM, bug and speed: listing a large repository's root hides most of it

- Where: `inspect.ts:266-302` with the 20,000 path cap in `disclosure.ts:172-176`.
- Trigger: `t3_work_read` with `path: ""` (or any folder) holding more than 20,000 files. Jones-Code has 46,214 tracked files, 29,498 of them under `.repos`.
- Effect: names are derived from the first 20,000 sorted paths. On Jones-Code the listing stops at `.repos`: no `apps`, `docs`, `packages`, `scripts` or `AGENTS.md`, `nextOffset: null`, and only an `entry_limit` count as a hint. It also spends 6.7 s of the 12 s request budget on per-file checks, so a slower host could time out.
- Evidence: `inspect-root.mts` on this checkout: root 6737 ms before, 231 ms and complete after; `apps/server/src` 1031 ms before, 106 ms after (one run each, after with warm caches). New test "lists every top-level name of a repository with more files than one listing checks" fails on main, passes with the trial fix.
- Fix: group candidates by child name and check a child's files only until one is permitted.
- Behaviour change to accept: a folder listing's omission counts then cover only the files checked, not every nested hidden file. Which names are shown still depends on the same policy.
- Files: `inspect.ts`, same test file. PR overlap: as M3.

### M6 LOW-MEDIUM, bug: an ordinary workspace state makes the search worker kill itself

- Where: `SearchGitProbe.ts:386-432` (`validateReincludedPaths`), `serverCompute/searchProbeClient.ts` (`protocol` failure calls `fail`), `serverCompute/worker.ts:336` (SIGKILL).
- Trigger: a content search while the index warms up, in a workspace whose `.ignore` re-includes a Git-ignored path, when that path is a symlink, or `.ignore` changed since the index opened. By reading, also when `.ignore` is a symlink or over 64 KiB, which the worker side accepts.
- Effect: the parent answers `protocol`, which the client treats as a broken worker. The worker ends and loses every index it holds. The caller at `nativeSearchRuntime.ts:1417` was written to degrade to a truncated result instead. With a re-included symlink I expect this to repeat on each warm-up search; I did not run the full worker loop.
- Evidence: new test "declines re-included paths it cannot verify without faulting the search worker" gets `protocol` with M7's fix alone, passes with both.
- Fix: answer `process-failed` for these cases, keep `protocol` for a malformed path. The grep is still refused.
- Files and overlap: as M7. Hidden behind M7 on older Git.

### M8 LOW, bug: a new offline mirror route has no reader ticket for up to 30 minutes

- Where: `apps/server/src/jones/historyMirror/HistoryMirror.ts:698`.
- Trigger: `setRoute` with `enabled`, then the source goes offline.
- Effect: `setRoute` clears the ticket and wakes only the sync worker, which does not fetch tickets. The ticket arrives with the 30-minute worker pass or the next recorded peer call. Until then offline reads answer "No reader ticket for the mirror yet".
- Evidence: new test "fetches a reader ticket as soon as an offline route is set" fails on main (null after 1 minute, present after 30 more). With the trial fix the whole file passes, 21 tests.
- Fix: publish the existing `reachable` signal, whose handler refreshes the ticket.
- Files: `HistoryMirror.ts`, `HistoryMirror.integration.test.ts`. Both held by PRs #2090 and #2100, and the test also by #1978 and #1993. The PR #2100 head still has the line, so none of them fixes it. Best done after they land.

### M2 LOW-MEDIUM, limit with a misleading error: `t3_work_fetch` cannot copy Jones-Code

- Where: `snapshotGit.ts:129` through the 4 MiB output cap in `git.ts:6`; `snapshotExport.ts:186` and `snapshotApply.ts:30` (20,000 paths); `snapshotExport.ts:66-80` (1,024 origin refs, origin has 2,222 branches).
- Effect: above roughly 36,000 files `ls-tree` overflows and the caller gets a generic "could not be downloaded or verified". Between 20,000 files and that point the refusal is clear.
- Evidence: `exportSnapshot` on this checkout: `ERR stdout maxBuffer length exceeded` after 68 ms. The HTTP wording is from reading the code.
- Fix: map `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` to a "too many files" refusal in the catch of `WorkspaceInspection.ts` `run`. No trial made.
- PR overlap: none on `WorkspaceInspection.ts`.
- Owner decision: whether fetch should support repositories this large. That raises limits on both ends and in the contract.

### M4 LOW, bug: replacing a folder with a file or link can block a fetch

- Where: `snapshotExport.ts:189-198`, `disclosure.ts` `fileState`.
- Trigger: an unpushed commit added `dir2/c.txt`, and the working tree now has a link or file at `dir2`.
- Effect: export refuses with "An unpushed commit contains an excluded or unsupported entry (unsafe_path)", although the committed content is fine. Without unpushed commits the copy is made, but the deletion arrives staged rather than unstaged.
- Evidence: `repro.mts` (refusal) and `fetch-edges.mts` (staging difference), both in the scratch folder.
- Fix: none proposed. It would loosen a disclosure check for a rare case.

### M5 LOW, unhandled input: one file name that is not UTF-8 disables inspection

- Where: `git.ts:7` and `:81`.
- Trigger: Linux, one untracked file named in Latin-1.
- Effect: status is `unavailable`; diff, root listing and export fail. Reading another file by path still works.
- Evidence: `repro.mts`, section M5.
- Fix: decode listings leniently and treat a path containing U+FFFD as `unsafe_path`. No trial made.

## Checks run on the trial state

- 54 tests pass across `WorkspaceSnapshot.integration`, `WorkspaceInspection.integration`, `SearchGitProbe`, `nativeSearchRuntime` and `WorkspaceSearchIndex`; 21 pass in `HistoryMirror.integration`.
- `vp run --filter t3 typecheck` passes. `vp fmt` and lint reported nothing on the six changed files.
- Not run: the strict boundary check, any other suite, anything on Git 2.45 or later, macOS or Windows.

## Coverage

- Read fully: every non-test file in `jones/workspaceInspection` and `jones/workspace`; in `jones/historyMirror` all but the CLI files; the two contracts; `searchProbeProtocol.ts`; `WorkspaceSnapshot.integration.test.ts`; the PR #2006 diff.
- Skimmed: `historyMirror/cli.ts` (first part), `searchProbeClient.ts`, `PeerStatus.ts`, the thread `updated_at` paths in `ProjectionStore.ts`, `ProviderRuntimeRecoveryService.ts`, the PR #2100 changes to `HistoryMirror.ts` (first part), `sourceExport.ts`, `http.ts`, `peerHttp.ts`, `reads.ts`.
- Not covered: `cliConnection.ts`, the PR #2090 diff and PR #2100's `replica.ts`, most historyMirror tests, upstream callers `WorkspaceFileSystem.ts` and `WorkspaceEntries.ts`, real worker crash and restart, query plans on a large database.

## Checked and rejected

- Delta sync missing message or run changes: ordinary events move the thread's `updated_at`; the `cleanup` events I found do not change exported fields.
- Threads imported with old timestamps wait for the daily inventory: that is what the inventory is for.
- A commit landing more than 2 s after its event time could be missed until the daily inventory: possible, not reproduced.
- Peer calls without limits: 60 s and a byte cap on mirror calls, 100 s and a size cap on fetch.
- An undecodable message stopping an export: it is skipped.
- Fetch with odd names, spaces, renames, exec bits, CRLF, `autocrlf`, unpushed renames, file to folder: the copy matched the source, apart from an unmodified CRLF file arriving with LF under `eol=crlf`.
- Names with colons, trailing dots or joiner emoji, and hard-linked files, are left out of a copy: consistent with the disclosure rules.
- Names differing only by case fail as "failed Git verification": deliberate check, unclear message.
- Empty patch for a rewrite of about 1,500 lines or more: a deliberate 75 ms bound, reported as `truncated: true`.
- `base` names with `#`, `+` or `@` are refused: strict on purpose, and a commit ID works.
- Exports sharing two permits with short reads: not measured.
- File write serialization and content search pages: found correct on reading.

## State left behind

- Six modified files in the worktree: `HistoryMirror.ts`, `SearchGitProbe.ts`, `inspect.ts` and one test file for each.
- A remote-tracking ref `refs/remotes/origin/pr2100` in the shared repository, made by my fetch. `origin/main` was also refreshed.
- No GitHub changes. No security findings.
