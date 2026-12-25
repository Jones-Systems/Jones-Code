# Check of mirror-sweep1 (M7, M6, M3, M1) by `checkout`

Status: PAUSED on the owner's order, 2026-12-25. Verdicts for all four are below; four small checks were not run (see end).
Setup: clean worktree /home/user/wt/check-a at 5470b56eb (install running). My own sweep-1 changes are saved in scratch: checkout/all-uncommitted-sweep1.patch. Git 2.43.0 is the system Git; 2.56.1 is at checkout/newgit/bin/git.

## M7 (notes so far)

- Reproduced on clean main, without the author's test: WorkspaceSearchIndex, nativeSearchRuntime and SearchGitProbe tests give 10 failed / 37 passed on Git 2.43.0, 47 passed on 2.56.1.
- Blobless + sparse clone with a missing .gitignore blob: flag and env gave the same exit code and output for all four probe commands on 2.56.1.
- Source of 2.56.1: git.c:204 (flag) sets fetch_if_missing=0 and the variable; common-init.c:49 (variable) sets the same field. Docs say equivalent. Equal on new Git. 2.45.0 same (environment.c:211).
- (One note withheld from this public branch; see the reply to the owner.)
- (One note withheld from this public branch; see the reply to the owner.)
- VcsProcess.ts:350 spreads input.env after the inherited part: passes through.
- Trial M6+M7 patch: 54 passed on both 2.43.0 and 2.56.1. No line overlap with PR #2006 (lines 16-19, 572-594).

## M6 (notes so far)

- Reproduced on clean main with the REAL worker process (checkout/check/m6-worker.mts, Git 2.56.1, 12,000 files): one re-included symlink makes every content search FAIL with reason=protocol; the worker is replaced each time (slot 0 gen 1, slot 1 gen 1, slot 0 gen 2). Worse than the author's claim.
- Clean main 2.56.1: re-included link, `.ignore` that is a link, and `.ignore` over 64 KiB each fail EVERY search during warm-up; 5 of 5 failed even 4 s apart, since a new worker starts cold each time. `.ignore` edited after open: first search fails, then ok. Deleted file: already degrades (ok, truncated). 20-file repo: never fails (warm at once).
- With the trial patch all six scenarios answer (first one truncated=true).
- Clean main on 2.43.0: content search ANSWERS, from fff (git path exits 129 -> Option.none). So M7 does not break content search on old Git, and fixing M7 without M6 would make the M6 failure newly reachable there. Ship together.

## M7 (real worker, variant paths, 50 files)

- Clean main 2.43.0: one symlink in the workspace (repository or plain folder) makes `list` and `search` FAIL every time (finder-search). Without a symlink they work. On 2.56.1 all work. With the trial patch all work on 2.43.0.
- Old Git is supported on purpose: GitVcsDriver.test.ts:2938 (2.34.1, Ubuntu 22.04), GitVcsDriverCore.test.ts:2331 (2.36).
- VERDICT M7: confirmed, HIGH on Git < 2.45. Fix right, with one addition named in the reply to the owner.
- VERDICT M6: confirmed, raise to MEDIUM. Fix right. Must ship with M7.

## M3 / M1: started

## M3 (checkout/check/m3.mts; main vs inspect.trial.ts vs `git diff base...HEAD`)

- Confirmed on clean main, default base (upstream): a branch with NO own commits that is only behind its upstream reports upstream's added file as deleted and its edit as undone, with commits=0. Diverged: same plus own work.
- Trial equals git's three-dot answer when diverged, behind only, after merging base in, criss-cross (2 bases), older commit on same line, base=HEAD. Missing base / blob: same refusal as main.
- Unrelated histories and shallow clone with the fork point cut off: git itself says "no merge base"; trial falls back to the old tip-to-tip answer (no regression, but still reversed, without any sign).
- Only behaviour lost: base = the commit before an amend/rebase no longer gives the small delta between versions, but the whole change since the fork. Returned `base` stays the tip.
- Contract has no comment on `base`; tool text only "Committed changes use base or the branch upstream"; `log` is already base..head. No other caller of WorkDiffResult (server MCP + peer only, no UI).
- VERDICT M3: confirmed, MEDIUM; fix right.

- VERDICT M1: confirmed, MEDIUM; fix right in the NEWER trial file only.

# State at pause (effort xhigh)

## Verdicts

| Finding | Verdict                                                                         | Severity                          | Change to the fix                                                                                                                           |
| ------- | ------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| M7      | confirmed                                                                       | HIGH on Git < 2.45, none on newer | one addition, named in the reply to the owner                                                                                               |
| M6      | confirmed, worse than claimed: the search itself fails each time during warm-up | MEDIUM, narrow trigger            | none; ship in the same PR as M7                                                                                                             |
| M3      | confirmed                                                                       | MEDIUM                            | none in code; say in the PR that `base` now means "since the fork"                                                                          |
| M1      | confirmed                                                                       | MEDIUM                            | use mirror/inspect.trial.ts, not patches/inspect-M1-M3.patch; say in the PR that directory omission counts now cover only the files checked |

Correction to the M7 report: content search during warm-up is not broken on old Git, it falls back to the native index. Listing and file search are what fail.

M7 must not ship without M6: on old Git the M6 failure is hidden today only because the Git path never runs (exit 129).

M1: the two-file patch lacks the overall 20,000-check limit and its entry_limit count; the newer trial has both. No name was shown that main hides for policy reasons in 3,622 random listings.

File overlap: SearchGitProbe.ts is changed by open PR #2006 (lines 16-19, 572-594; no shared lines). WorkspaceInspection.integration.test.ts and tools.ts are changed by open PR #2096; inspect.ts is not.

## Not run, or half checked

1. M6 refusal safety. By reading, every changed answer still refuses before Git runs, and only the reason changes. The script that shows it per path (links leaving the workspace, `..`, .git/config, not re-included) was written in a call that did not run, so it is NOT on disk. Next step: call SearchGitProbe.make directly with one reincludedPaths entry at a time, count Git runs, compare main with the trial.
2. M3 cost of `merge-base` on a long history against the 2.5 s step limit. Next step: fast-import about 150,000 commits and time it.
3. M1/M3 new tests: not confirmed by me to fail on main's inspect.ts, nor run on Git 2.56.1. The existing tests pass unchanged with the trial (4 passed, Git 2.43.0). Next step: run the patch's test file with and without the trial inspect.ts.
4. mirror/probe.trial.ts not compared with the M6/M7 patch I tested. Next step: diff them.

## Worktrees and scripts

- /home/user/wt/check-a: detached at 5470b56eb, all trial edits reverted, nothing to publish.
- /home/user/wt/checkout: my sweep-1 trial changes, seven files, uncommitted, UNFINISHED. Same content in checkout/all-uncommitted-sweep1.patch.
- Scripts in checkout/check/: m6-worker.mts, m3.mts, m1-rand.mts, m1-big.mts, with hooks.mjs. Run as `node --import ./hooks.mjs <script>` on Node 26.
- (One note withheld from this public branch; see the reply to the owner.)
