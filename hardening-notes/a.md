xhigh
(sub-agent A, shared client packages; worktree /home/user/wt/a. Typecheck needs `node scripts/jones/tsrs/patch.ts` once per worktree, because the install skipped scripts.)

## RT-2: FIXED, commit "fix(client-runtime): opening the app retries a long outage at once"

- Files: `packages/client-runtime/src/connection/supervisor.ts` (already a recorded hook), test in `src/jones/connection/betterRouteRecovery.test.ts`, one sentence corrected in `docs/internals/connection-runtime.md`. No open PR changes any of them; #2105 does not touch them.
- Change: a wake ends a retry wait longer than 30 s. The time of the retry that an early attempt replaced is remembered (monotonic clock); while it is still ahead, a failed attempt neither climbs the ladder nor moves it. Applies to network changes too, which had the same push-back on main.
- Differs from the saved RT-2-alt.diff: that one still climbed the ladder on every wake, so after two wakes during a 64 s delay the next pause was 300 s instead of 128 s. Fixed here, test covers it. No flag needed.
- Before (main): 2 failed / 43 passed ("attempt" stays 6, expected 7). One-line fix: 2 failed (retryAt 198000 instead of 126000). Saved trial: 2 failed (retryAt 426000 instead of 254000). After: 45 passed. Output: scratch a/rt2-*.txt.
- Case table repeated with the final code: server back 5 s after the wake with 10 / 60 s left: 5 / 55 s (same as no wake, main 5 / 55, one-line fix 295 / 295). 360 wakes in an hour on a dead server: 348 attempts, at most about one per wake.
- Checks: 427 tests in src/connection, src/jones/connection, src/rpc, src/jones/shellSync, stories, routing benchmark, threads-sync; format, lint, client-runtime typecheck, strict boundary (exit 0), test budget OK.
- Not covered: no device or browser. If the network needs longer than the first attempt after a wake and sends no network event (tailnet or VPN), the old wait still applies (208 s in the test), until the next wake or the planned retry.

## WEB-3 and WEB-4: verdicts in doubt-by-a.md (WEB-3 stands with changes, WEB-4 stands)

## RT-7: done, commit 882d70729b
- Files: `packages/client-runtime/src/state/session.ts`, test in `src/state/session.test.ts` ("keeps asking for permissions while the host is failing").
- Before: new test fails (never settles again after the 15 s retry; a/rt7-before.txt). After: 36 tests in 7 files pass, the saved reproduction included (a/rt7-after.txt); web 33 and mobile 53 permission tests pass. Lint 0, typecheck 0 (run together with RT-3).
- Retries now 2, 5, 15, 16, 32, 60, 60 ... s, only for transient failures, only while the connection is up and something shows the state (idle 5 min ends it).

## RT-3: done, see next commit after 882d70729b
- Files: `packages/client-runtime/src/rpc/session.ts` (`probe`), test in `src/jones/rpc/sessionStreamIsolation.test.ts` ("a probe reads the host's clock again").
- Before: expected 600000 to be 0 (a/rt3-before.txt). After: 368 tests in 36 files pass (rpc, connection, clock, all stories; a/rt3-after.txt). Lint 0, typecheck 0.

## RT-1: done, commit 7ebb74745e (after B's verdict)
- New helper `keepSubscribed` in `packages/client-runtime/src/jones/sync/sessionResubscribe.ts` (1, 2, 4 ... 30 s; back to 1 s after 30 s open; an `EnvironmentAuthorizationError` ends it; stopping clears the timer). Used by the Workstreams controller and by the sidebar profiles transport. Workstreams transport also reports a clean end. No socket is opened, writes stay single.
- Tests: `jones/sync/sessionResubscribe.test.ts` (3), `workstreams/personal/controller.test.ts` (3), `sidebarProfiles/controller.test.ts` (2), all in existing files.
- Before (old controller and transports): 9 failed, 59 passed, the 4 saved reproductions and 5 new tests (a/rt1-before.txt). After: 68 passed (a/rt1-after.txt).
- Also: web unit tests for workstreams, profiles and state 322 passed; web browser tests with the real controller 119 passed in 4 files (a/rt1-browser.txt); mobile workstreams 12 passed. Lint 0, typecheck 0.
- Known: the "Couldn't sync" notice can flash for about 1 s on a single failure; it stayed for good before.
- Not tested: a real server with a failing database, a phone.

## RT-6: done for the reads, commit a661da17d2 (after B's verdict: decisions get no limit)
- `packages/client-runtime/src/jones/worktreePublish/http.ts`: list and policy 15 s (plus `waitMs`), inspection 120 s, error `network_error`/0. Decide, update policy and reclaim: no limit on purpose, with a test that pins it.
- Test in the existing `src/jones/remoteAdmission/index.test.ts`, because the browser test of the publish page is in open pull requests.
- Before: 4 failed, 14 passed (a/rt6-before.txt). After: 18 passed; whole remoteAdmission folder 36 (a/rt6-after.txt). Publish page browser test 2 passed.
- Open: a stuck decision still keeps Approve/Deny disabled on that card until the socket fails or the page is reloaded. Needs the server fix from B's verdict first.

## Final checks on a661da17d2
- Strict boundary 0, test budget 0 and 0, whole `packages/client-runtime` suite: 346 files, 3476 passed, 1 skipped (a/final-client-runtime.txt). Lint and format of all changed files clean, typecheck 0.

All five items done. Worktree clean, no background job, nothing pushed.
