# Hardening sweep, group `jones-code-clients`, task cloud-48705f1e

Running notes. This branch never gets a pull request. Continues the saved work on
`cloud/harden-20261225-jones-code-clients-server-test-reuse`; finding IDs are the ones used there.
Base: main `044fed1bf`. Effort `xhigh` for the lead and both sub-agents.

`hardening-notes/`: verdicts (`doubt-by-*.md`), notes per sub-agent (`a.md`, `b.md`) and their commits as patches.

## Delivered

- #2113 server test results are reused when an unrelated export is added. Proof repeated on current main:
  both new tests fail on main's code; inputs 37, manifest 47, hosted/workflow/cache 38, wire 5, budget 10 pass;
  strict boundary, lint and format pass; merges cleanly with #2105, #2023, #2087.

- #2114 three CI fixes on branch `-ci-coverage-and-speed`:
  - RT-8, reviewed by the lead, stands. Test fails on main (21 of 22), passes with the fix.
  - CI-5, second check by B stands. New test fails on main (48 of 49), passes with the fix. A manifest that is not
    JSON keeps its blob id, so a broken fixture cannot disable the image.
  - CI-3, second check by B stands. 22.0 s to 13.0 s, `--strict --json` output identical (551,506 bytes). It shares
    two files with #1932 in other hunks and adds no conflict; the brief names CI-3 for delivery, so it is included.

- #2119 shared client fixes on branch `-shared-clients`, five commits by A, all diffs read by the lead:
  - RT-2 opening the app retries a long outage at once (2 failed, 43 passed before; 45 passed after).
  - RT-7 permission checks go on after four failures. RT-3 every connection check records the server time.
  - RT-1 ended Workstreams and profiles subscriptions are opened again (9 failed before; 68 passed after).
    Second check by B: stands.
  - RT-6 time limits on publish reads only (4 failed, 14 passed before; 18 passed after). B's check: stands with
    that change; decide, policy update and reclaim keep no limit, because the server loses track of a started push.
  - Whole client-runtime suite 3476 passed. No open pull request changes any of the 16 files.

## Report only (file taken, another group's part, or not worth a change now)

- High: CI-1 `scripts/jones/ci/linux-changes.cjs` `changedPaths` (#1993 changes the file). MOB-1
  `DispatcherFailureRecovery.tsx` (#1943, #2087).
- Medium: `apps/server/src/jones/worktreePublish/http.ts`, a decision interrupted when the page closes mid-push
  (server part, not ours). CI-2 `ci.yml`. RT-4 `jones/remoteAdmission/controller.ts:1082`. WEB-2
  `personalNotifications.tsx:136-141,168-170`. MOB-4 in `HomeScreen.tsx:609-617` (#2027).
- Low: CI-4, RT-5, WEB-5 (#2054), MOB-3 (#1993).

## In progress

- B: verdicts on CI-5, CI-3, RT-1 and RT-6 done. Now WEB-3, WEB-4, WEB-1, MOB-2 and MOB-4 (sidebar only).
- A: free. Next: sweep of the client-runtime and shared areas listed as not covered.
- Lead: watches CI of #2113, #2114 and #2119, and reviews B's commits.
