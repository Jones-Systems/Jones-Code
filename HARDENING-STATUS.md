# Hardening status: group jones-code-remote, second run

Working notes for the overseer. This branch never gets a pull request. Newest section first.
The first run's notes stay on `cloud/harden-20261225-jones-code-remote-paused`; IDs such as A-G1 come from there.

## 2026-12-25, C-F1 delivered, L-1 found

- **C-F1, fixed in #2117.** Confirmed again on `044fed1bf7` and at the head of #2105 with the real Electron 44.13.3 for Linux. The lead re-ran the new test on its own: it fails with `main`'s `stageStorage.ts` and passes with the fix. Old builds had the same fault and are fixed in the same change. A Mac whose two slots are both stuck today cannot download the fix by itself.
- **L-1, new, high, being second-checked by A.** `serviceLauncher.ts` `backupDatabaseOnce` (about lines 1151-1290): the backup made for a paired update copies the database file and then its `-wal` file, without a read transaction and without checking that the file stayed the same. The unpaired path right below does protect itself. A `t3` command that writes and closes during the copy moves its changes into the main file halfway through. In 3 of 3 runs with a 1.2 GB database the update was then rolled back onto a database that fails `integrity_check`; the run without a writer was fine. #2105 and #1979 do not fix it. No open pull request changes the file.
- **Clean on reading:** the Jones changes in `infra/relay/src`, `infra/state-key`, and `peerTransport/{LinkedMessageOrigin,RequestContextSender,LinkedRequestContext}.ts`.

| Item                                             | Agent | Branch topic           | State                      |
| ------------------------------------------------ | ----- | ---------------------- | -------------------------- |
| C-F1 Mac server download slots never freed       | B     | `mac-server-slots`     | #2117 open, CI running     |
| A-G1 startup fails on one refused notice         | A     | `startup-notice`       | confirmed, fix in progress |
| D-P2, D-P4, D-P3 (small part), switch, D-P1      | B     | `laptop-updates`       | started                    |
| L-1, then B-B1, B-B2, C-F2, C-F4                 | A     | `launcher-slow-starts` | waiting                    |
| C-F3 launcher handover on Macs                   | -     | report only            | -                          |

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
