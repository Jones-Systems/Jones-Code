# Doubt pass by RUNTIME (branch base main 72e71b51d). Scripts: /tmp/claude-0/s/383164708477/scratchpad/runtime/ci

## CI-1: STANDS (consumers side), with three conditions on the fix

Question asked: could a partial run now let main replay a tree whose other suites were never run on that base? No. The opposite: today's rule can, and the fix closes that.

- Why the consumers hold: the marker's base is already the merge's real first parent (main-tree-replay.cjs `buildTestedTreeMarker`, `base = commit.parents[0]`), not the event's base.sha. A `part` marker replays only when that exact base has a passed main `Check` (existing test "a narrowed pull request run replays only on a base that already passed Check on main", 13 refusal cases). So tested tree = qualified base + `HEAD^1..HEAD`; selecting from that same delta makes the two agree.
- Strongest counter-argument tried: today's over-selection hides a gap, so narrowing exposes one. Result: I ran the real classifier on the real merge commits of 158 PR runs (fetched by SHA; real.cjs). 158/158 are two-parent merges with parent 2 = PR head, 0 empty deltas, 0 runs where the new list has a file or suite that today's lacks, 44 narrower. In 38/158 the first parent is NOT the event's base.sha.
- Those 38 matter: today's diff is then not the diff of what was tested. Proof with the real `changedPaths` on a real repo (e2e.cjs, case A): main changes a web file (M1 = event base.sha) and reverts it (M2 = merge's first parent); the PR carries the same web change plus a server change. Today selects only the server suite; the tested merge changes the web file too; the marker says `part` on M2 and main would replay with Test Web never run. Fix selects both. Not seen in the 158 real runs, so call it latent.
- Result cache: unaffected. `server_cache_eligible` depends on repository identity only; `server_cache_pilot` uses `files.includes(driver)` and gets more exact; R2 manifest already picks its base this way (server-result-manifest.mjs:637-656 `checkoutBaseSha`), so there is precedent. Archive keys use PR number + fingerprint, not the selection. Rerun after main moved keeps `files: null` + eligible (ran it).
- Cost not in the claim: a `full` marker needs no qualified base, a `part` one does, and 95 of the last 200 main runs were cancelled. 10 of 158 runs flip full -> part and might lose their replay. Small: of the last 70 finished main pushes 23 replayed, only 1 of them with full scope; only 2 were refused for an unqualified base.
- Conditions for the fix:
  1. Diff `HEAD^1` against `HEAD` (the merge), not against `HEAD^2`: `HEAD^1..HEAD^2` lists main's changes again (sim.sh shows it). The wording "diff its first parent against it" is right only if "it" is the merge.
  2. Put it after the metadata/stack/moved-base checks, read the parents in a try, and fall back to today's diff when HEAD is not that merge. Keep "empty -> full fallback" (PR change already on main gives an empty delta; tested).
  3. Tests: with such a patch (patched/scripts/jones/ci/linux-changes.cjs) selection + linux-changes.diff + main-tree-replay tests are 43 pass, 1 fail: "exact PR diffs include both rename sides..." asserts `calls[2]`; the extra git call shifts the index. Adjust that index, add a behind-main case and case A. Without the try, 3 tests fail. Update the `reason` text too: it still prints base.sha..head.sha.

## NEW, found while doubting CI-1: RT-8 (low, latent, not caused by CI-1): a `full` marker does not mean the package batch was full

- Where: scripts/jones/ci/main-tree-replay.cjs:22-32 (`SCOPE_GATES` has no test_packages), :101 (scope), :390 (replay sets `test_packages = "[]"`).
- Trigger: a PR touching e.g. packages/shared/src/git.ts and native/resource-monitor/src/main.rs selects every gate but 30 of 36 package suites. Marker says `full`, so main replays WITHOUT asking whether the base is qualified, and drops the package batch.
- Proof: e2e.cjs case B: marker full, no main run of the base at all -> replay true, main test_packages `[]`; @t3tools/contracts, @t3tools/task-cache, oxlint-plugin, effect-acp, effect-codex-app-server, secret-provider-core ran nowhere for that tree/base.
- Not seen in 158 real runs (0 with old or new selection), nightly oracle bounds it to a day. Smallest fix: scope is `full` only if `test_packages` also equals the whole batch. Same files as CI-1's neighbour, two lines plus one test; changing a CI control script means full qualification of that PR anyway, so it could ride with CI-1.

## WEB-1: NOT DECIDED (leaning STANDS WITH CHANGES)

Read, not run, unless stated:

- The idle cost claim was not disproved. The clock feeds only two things in useThreadStatusFilter.ts: snooze expiry and the activity window. Pinned uses it only through snooze expiry. "Woke" depends on snooze expiry too. Row times and "just now" labels have their own `useNowMinute` in SidebarThreadRow.tsx.
- Activity window (off by default, smallest unit one minute): a minute clock keeps a thread in the window up to 60 s too long. Looks acceptable.
- Weak point: the claim "precise snooze wakes already arrive through statusWakeAt" is not always true. `scheduleSnoozeWake` (Sidebar.tsx:5862-5869) fires 50 ms AFTER the wake time. The effect at Sidebar.tsx:754-762 depends on `scopedThreads`; if any thread changes inside those 50 ms (or while the page is busy), cleanup cancels the timer, the effect runs again with Date.now() past the wake, `nextThreadStatusWakeAt` skips it, and `statusWakeAt` never moves. Today the second clock repairs that within 1 s; with the minute clock it could take up to 60 s. Same for a thread that arrives with a snooze that ended earlier in the current minute.
- Who would notice: a question snoozed with "ask me later" (classified `input`) or a snoozed working thread: missing from the Input/Working filter, the counts and the profile marks. A finished thread does not matter, because it becomes "woke", which counts as nothing.
- Possible change to the fix: also take `snoozeWakeClock` (Sidebar.tsx, `useSnoozeWakeClock([...threads, ...workstreams])`, already computed there) into the `now` passed to the filters, e.g. the later of `statusWakeAt` and `snoozeWakeClock`. Not tried.
- NOT PROVED: this race is from reading. My only run of the test (race 20 ms, unpatched second clock) printed "NOT shown 15 s after the wake", but that is a fault in my fixture, not evidence: it used a finished thread with the Done filter, which never shows a woken thread. No run with the minute clock was made.

## WEB-2: NOT DECIDED (nothing checked beyond reading web-1.md)

Still to check: whether the reload is deliberate; `router.navigate` from the notices in a pop-out window, on desktop hash routes and in the hosted web app.

## CI-2: NOT DECIDED (nothing checked beyond reading ci-1.md)

Still to check: whether the image route changes what Native Enrollment and Release Smoke prove (install scripts, native modules, Node version).

## Later entries in ci-1.md

None after CI-2 when last read (about 07:55 UTC). Re-read on resume.

## State at pause

Paused on the coordinator's instruction. Finished: CI-1, and RT-8 found on the way. Next steps on resume:

1. WEB-1: in runtime/web/SnoozeWakeTmp.browser.test.tsx change the snoozed fixture to a pending question asked before the snooze (`hasPendingUserInput: true`, `pendingUserInputAt: at`, drop `lastVisitedAt`) and the stored filter from "done" to "input". Copy to apps/web/src/components/, run with VITE_RACE=20 and VITE_RACE=-1 (no update), first on main, then with web/WEB-1.patch, then with snoozeWakeClock added. First confirm the main + VITE_RACE=-1 run shows the thread, otherwise the fixture is still wrong.
2. WEB-2, then CI-2, then re-read ci-1.md.
   Files: runtime/ci/{real.cjs,e2e.cjs,sim.sh,scope.cjs,full.cjs,merges.tsv,mainlogs/,patched/} for CI-1 and RT-8; runtime/repros/ for RT-1 to RT-7; runtime/web/SnoozeWakeTmp.browser.test.tsx for WEB-1.
   Worktree /home/user/wt/runtime: no tracked file changed; one untracked temporary test, apps/web/src/components/SnoozeWakeTmp.browser.test.tsx (same as the scratchpad copy). Do not commit it; it throws on purpose.
