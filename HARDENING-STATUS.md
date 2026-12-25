# Hardening status: group jones-code-remote, second run

Working notes for the overseer. This branch never gets a pull request. Newest section first.
The first run's notes stay on `cloud/harden-20261225-jones-code-remote-paused`; IDs such as A-G1 come from there.

## 2026-12-25, finished: all four pull requests merged

- #2117, #2120, #2121 and #2125 are merged. No finished work is left without a pull request.
- **Still open, re-run on `main` at `e370425056`** with the first group's saved tests. All three still fail, and no open pull request changes the files marked free:
  - A-I1 (medium-high): a screened request whose caller disconnects stays "dispatching". `RemoteAdmissionIntake.ts:519-631`, free.
  - A-F1 (medium): a follow-up that the other computer refused stays pending and blocks later ones. `FollowUp.ts:243` and `:598-700`, free.
  - A-C2 (medium): a linked launch that was refused stays unconfirmed and is asked about without end. `OriginStore.ts:21-26` free, `Forwarding.ts:762` held by #2072.
- **Still open, by reading or earlier proof:** one refused row stops the later rows (`ObservationHooks.ts:408`, free now that #1988 is closed); C-F3 (`launcherPointer.ts:417-419`, needs a real Mac); `materializeHelper` (`jonesNativeStartup.ts:52-59`, held by #1993 and #2074); C-F5, C-F6 and SW-1 (low).
- `main` now has a rescue tool for a laptop update cut off during its install (`scripts/jones/updates/rescue-laptop-update.py`). It does not release a cut download or copy, so that owner decision is still open.

## 2026-12-25, three merged, #2125 updated

- #2117, #2120 and #2121 are merged.
- #2125 failed `Lint` and `Typecheck` only on a mobile test error in the older `main` it was tested with. The current `main` is now merged into its branch with a normal merge commit. Our change is the same line for line. On the merged branch: 194 tests in the five affected files pass, and so do lint, formatting, the server and mobile type checks, the strict boundary check and the test budget.
- Nothing finished is left without a pull request.

## 2026-12-25, all four pull requests open

- **#2125 (launcher)** holds L-1, B-B1, B-B2, C-F2, C-F4 and a new one, PF-1. Agent B tried to break the first three commits and they held: 90 aimed copies of a 240 MB database left 32 torn with the old code and none with the new.
- **PF-1 (new, medium, fixed in #2125):** `retainHandoff` in `launcherPointer.ts` and `durableCreate` in `qualifiedRuntime.ts` left half a receipt under its final name after a full disk. Half a handoff receipt stopped the service on every start. The lead re-ran both new tests: they fail with `main`'s code and pass with the fix.
- **Left out, safe today:** a `-wal` or `-shm` file that disappears just before it is copied stops the update before its trial. Install still allows 30 seconds in the launcher (`serviceLauncher.ts:252`) and in the client (`serviceLauncherClient.ts:595`); both would have to change together.
- All four branches merge together cleanly. The strict boundary check and the test budget pass on that merge.

| Pull request | Branch topic           | Holds                                       | State      |
| ------------ | ---------------------- | ------------------------------------------- | ---------- |
| #2117        | `mac-server-slots`     | C-F1                                        | merged     |
| #2120        | `startup-notice`       | A-G1                                        | merged     |
| #2121        | `laptop-updates`       | D-P2, D-P4, D-P3 (small part), switch, D-P1 | merged     |
| #2125        | `launcher-slow-starts` | L-1, B-B1, B-B2, C-F2, C-F4, PF-1           | merged     |

## 2026-12-25, launcher fixes ready, last sweep done

- **C-F2 and C-F4 confirmed and fixed** on the launcher branch, with L-1, B-B1 and B-B2. The lead re-ran its three test files: 9 fail with `main`'s code, 142 pass with the fixes. Agent B is checking the first three commits before the pull request opens.
- **C-F2, effect to know about:** a host with `--launcher-pointer` whose launcher is behind restarts its service one extra time after its next update, as `docs/internals/launcher-handoff.md` intends.
- **Last sweep:** the update files the first run never reached (install doctor, closeout, copies, recovery of a stage, diagnostics, qualification, capability, source relation, admission, `cli/update.ts`, `servicePreflight.ts`, update continuity). One low finding, so sweeping stops here.
- **SW-1 (low, reproduced, not fixed):** `t3 jones install doctor --export-fixture` always refuses when a plan or linked computer is labelled exactly `mini`, `vps`, `test` or `host`, or the Mac user name is `jones` or `install`. The leak check in `installDoctorFleet.ts` (1337-1354) finds those words in text the export writes itself. Nothing leaks and installs are unaffected. #1979 and #2105 change this file but not this code.

## 2026-12-25, startup and laptop fixes delivered

- **A-G1, fixed in #2120.** Confirmed with the real orchestrator. Reached when the thread's provider account was removed, or when the thread moved after the turn that started the task was rewound. A plain move is refused while the task is open, so it does not reach it. The refused notice stays saved. Left for `ObservationHooks.ts` (#1988): one refused row still stops the rows after it in the same pass.
- **Laptop updates, fixed in #2121:** D-P2 (full disk), D-P4 (interrupted download), the small part of D-P3 (an admitted copy finishes after a quit), the background download switch, and D-P1 (slow start). The lead re-ran the tests: 7 fail with `main`'s code and all pass with the fix.
- **D-P1 was fixed another way than planned.** Moving the work to the delayed cleanup would have stopped it for good, because the helper refuses to remove anything while the backend runs.
- **L-1 confirmed** with the real `t3 auth pairing create`: it writes the database while the launcher holds the stopped-server lock. Fixed on the local launcher branch, together with B-B1 and B-B2. B is now trying to break those three commits.
- **Same full-disk fault as D-P2, not fixed:** `materializeHelper` in `apps/desktop/src/jones/updates/jonesNativeStartup.ts` (about line 50). Open pull requests change that file.

| Item                                        | Agent | Branch topic           | State                              |
| ------------------------------------------- | ----- | ---------------------- | ---------------------------------- |
| C-F1                                        | B     | `mac-server-slots`     | #2117 open, CI running             |
| A-G1                                        | A     | `startup-notice`       | #2120 open, CI running             |
| D-P2, D-P4, D-P3 (small part), switch, D-P1 | B     | `laptop-updates`       | #2121 open, CI running             |
| L-1, B-B1, B-B2                             | A     | `launcher-slow-starts` | fixed locally, second check by B   |
| C-F2, C-F4                                  | A     | `launcher-slow-starts` | in progress                        |
| C-F3 launcher handover on Macs              | -     | report only            | -                                  |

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
