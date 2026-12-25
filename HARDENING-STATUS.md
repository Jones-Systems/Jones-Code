# Hardening sweep, group `jones-code-clients`, task cloud-48705f1e

Running notes. This branch never gets a pull request. Continues the saved work on
`cloud/harden-20261225-jones-code-clients-server-test-reuse`; finding IDs are the ones used there.
Base: main `044fed1bf`. Effort `xhigh` for the lead and both sub-agents.

`hardening-notes/`: verdicts (`doubt-by-*.md`), notes per sub-agent (`a.md`, `b.md`) and their commits as patches.

## Delivered

- #2113 server test results are reused when an unrelated export is added. Proof repeated on current main:
  both new tests fail on main's code; inputs 37, manifest 47, hosted/workflow/cache 38, wire 5, budget 10 pass;
  strict boundary, lint and format pass; merges cleanly with #2105, #2023, #2087.

## In progress

- Branch `-ci-coverage-and-speed`, not pushed yet: RT-8 (reviewed by the lead, stands; test fails before, passes after)
  and CI-5 (second check by B: stands). CI-3 waits for B's second check.
- A: RT-2, verdicts on WEB-3 and WEB-4, RT-7, RT-3, RT-1, RT-6.
- B: verdicts on CI-3, RT-1, RT-6; then WEB-3, WEB-4, WEB-1, MOB-2, MOB-4.
