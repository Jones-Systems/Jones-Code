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
