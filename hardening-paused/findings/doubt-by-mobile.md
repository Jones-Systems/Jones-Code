xhigh

# Doubts by MOBILE (cross-check, paused by order of M Jones)

Scratch files are in /tmp/claude-0/s/383164708477/scratchpad/mobile/. Nothing was fixed, committed or pushed.

| Item                                 | Verdict                   |
| ------------------------------------ | ------------------------- |
| Fix eb8a1230a, manifest digest       | STANDS                    |
| Fix eb8a1230a, one retry after a 5xx | STANDS                    |
| CI-1                                 | STANDS                    |
| RT-2                                 | STANDS WITH CHANGES       |
| RT-1                                 | NOT DECIDED               |
| WEB-3                                | NOT DECIDED (not started) |
| WEB-4                                | NOT DECIDED (not started) |

## 1. Fix eb8a1230a: STANDS

**Digest.** Strongest counter-argument: a mocked, computed or type-only import could load through an export entry the digest no longer covers.

- Real tree (pop.mjs): 1,359 server tests, 1,026 eligible. I listed every `@t3tools/*` string in an executed file that names a real export but has no entry in that test's digest. The ones left are service tags, comments and one erased `import("...")` type. No mocked import escapes. I looked at the lines for most of these, not all.
- Fuzz (fuzz.mjs): 400 random export edits (patterns, nulls, arrays, nested and unknown conditions, order, mixed tables) against real Node (import and require) and real Vite 8.4 resolution. 156 kept the same digest and none of those changed what loads. 145 were refused as ineligible.
- Control: with the export entry removed from the digest, 200 edits gave 7 stale results out of 79, so the fuzz can fail.
- The commit's 84 node tests pass.
- Limit: a test that reads a manifest by a path computed at run time used to be covered by accident when it imported from that package. My search found no server test doing this for a workspace package's exports, but the search was by text only.

**Retry.** Strongest counter-argument: it ignores the Worker's `Retry-After: 60` and adds load.

- By reading: only 5xx replies are repeated, once, after 5 to 10 s. The result is still checked against the same SHA-256. The Worker holds a read up to 10 s before refusing it, so the worst case is about 35 s, against running a whole shard fresh. Not measured on real runs.

No change needed.

## 2. CI-1: STANDS

Strongest counter-arguments: a suite could be skipped that the merge needs, or fewer full-scope runs could stop main from replaying results.

- lc-check.cjs on the last 300 merges to main (244 behind main): the first-parent diff lists exactly the same files as the branch's own changes in 300 of 300. No suite that the branch's own changes select was dropped. 173 would run fewer jobs than today's diff selects.
- Every checkout SHA I found in ci.yml is `github.sha`, so the tested tree is the merge commit.
- Replay side effect: 126 of the 300 would change from full to part scope, and a part-scope run needs a base that passed on main. In 77 readable logs of the last 150 main runs there were 27 replays: 25 already part scope, 2 full. Of those 2, one stays full and the other's base run succeeded. So no replay would have been lost in that window. I read the base result as it is now, not as it was at the time.
- Keep the fallback to today's path when the second parent is not the PR head. Keep the stack, default-branch and moved-base checks.

## 3. RT-2: STANDS WITH CHANGES

Strongest counter-argument: the behaviour is intended. PR #1668 says "Preserve the retry count and deadline across failed probes and repeated foreground or resume signals". But docs/internals/connection-runtime.md still says foregrounding wakes a pending retry at once, and the reason given is about flapping sockets, not five-minute waits.

**The proposed one-line fix makes some waits worse.** If the attempt that the wake starts fails, a new full delay begins. RT-2-doubt.test.ts (goes in packages/client-runtime/src/jones/connection/ as rt2x.test.ts), seconds until connected:

| Case                                                   | main | proposed | my variant |
| ------------------------------------------------------ | ---- | -------- | ---------- |
| Server back 5 s after the wake, 10 s left on the timer | 5    | 295      | 5          |
| Same, 60 s left                                        | 55   | 295      | 55         |
| Network ready 2 s after the wake                       | 208  | 298      | 208        |

- Hammering: 360 wakes in an hour against a dead server gave 12 attempts on main, 360 with the proposed fix, 348 with my variant. That is at most about one per wake.
- **Change needed:** a failed attempt that a wake brought forward must not push back the retry it replaced. RT-2-alt.diff does this. With it, the 49 tests in the copied file (existing ones plus mine) and the 32 tests in src/connection pass. It is a trial, not reviewed code.
- Does a phone wake take this path? By reading, yes: mobile sends only `application-active-probe` or `-long`, and both are ignored during a retry wait. But the claim is too wide for iPhone. React Native's iOS timers use wall-clock time, so a wait that ran out in the background should fire on return. The loss is limited to returning before the wait has run out. Android timers use a clock that can stop in deep sleep, so more of the wait can remain there. None of this was tried on a device.

## 4. RT-1: NOT DECIDED

Learned so far, by reading only:

- The mechanism looks real. Each transport subscribes once, `subscriptionFailed` is never cleared, `setEnvironments` skips an unchanged connection, and the server stream ends when one snapshot read fails.
- A single attempt is stated on purpose in the Workstreams transport comment ("The connection supervisor owns reconnects; this adapter makes one attempt"). That is about connections, not about a stream ending on a live one.
- The report says threads and shells already handle "exactly this class". That looks inaccurate: `failedSessionStreamEnd` in jones/sync/sessionResubscribe.ts leaves domain failures to the caller, and `storage_unavailable` is a domain error. So the fix must choose which error codes to retry, and must not retry a permission or other permanent refusal for ever.
- With a delay of 1 to 30 s per stream and a session check, I see no sign it would hammer a server. Not tested.
- I had not rerun its test, checked the full list of error codes, or judged how often the trigger happens.

## 5. WEB-3 and WEB-4: NOT DECIDED

I had only read the reports. No code read, no tests run.

## State at pause

- Worktree /home/user/wt/mobile, branch cloud/harden-20261225-jones-code-clients-mobile, at 72e71b51d. All trial edits were reverted.
- Next steps if resumed:
  1. RT-1: rerun rt1.repro.test.ts, list the errors `workstreamsPersonal.subscribe` and `sidebarProfiles.subscribe` can return, and decide which may be retried.
  2. WEB-3: check whether a saved answer could return to the wrong question or appear as an unsent message.
  3. WEB-4: rerun WEB-4.browser.test.tsx and check the double-add case.
