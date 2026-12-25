# Hardening status: group jones-code-remote, second run

Working notes for the overseer. This branch never gets a pull request. Newest section first.
The first run's notes stay on `cloud/harden-20261225-jones-code-remote-paused`; IDs such as A-G1 come from there.

## 2026-12-25, start

- **Base:** `main` at `044fed1bf7`. Effort: lead `xhigh`.
- **Team:** the lead plus two sub-agents, each in its own worktree. A has the server (startup, launcher, slow starts); B has Mac server slots and laptop updates.
- **Rule for every finding:** first try to disprove it, check it on the head of #2105 too, then fix it with a test that fails before and passes after.
- **Open pull requests:** 114. The files the planned fixes need are free, except `ObservationHooks.ts` (#1988). GitHub lists many extra files for #1993 because its base branch is old; measured against `main` it changes 22.

| Item                                             | Agent | Branch topic          | State    |
| ------------------------------------------------ | ----- | --------------------- | -------- |
| A-G1 startup fails on one refused notice         | A     | `startup-notice`      | checking |
| C-F1 Mac server download slots never freed       | B     | `mac-server-slots`    | checking |
| D-P2, D-P4, D-P3 (small part), switch, D-P1      | B     | `laptop-updates`      | waiting  |
| B-B1, B-B2, C-F2, C-F4 slow starts and launcher  | A     | `launcher-slow-starts` | waiting  |
| C-F3 launcher handover on Macs                   | -     | report only           | -        |
