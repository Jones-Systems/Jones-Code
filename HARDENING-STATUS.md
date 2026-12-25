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

## In progress

- A: RT-2 is fixed and committed locally. Next: verdicts on WEB-3 and WEB-4, RT-7, RT-3, RT-1, RT-6.
- B: verdicts on CI-5 and CI-3 done. Next: RT-1, RT-6, then WEB-3, WEB-4, WEB-1, MOB-2, MOB-4.
- Lead: `infra/task-cache` Worker source read up to Savings.ts, nothing found. Then the leads at the end of the old `ci-1.md`.
