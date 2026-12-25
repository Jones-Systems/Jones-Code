# Doubt pass by CI (main dc0a3d765)

## RT-8: STANDS, latent, low. With one correction and a smaller fix than proposed.

- Reproduced on current main with the real classifier: packages/shared/src/git.ts + native/resource-monitor/src/main.rs turns every SCOPE_GATES gate on, selects 30 of 36 packages, and `requiresFullQualification` is false, so replay is not refused for another reason. The marker reads `full`.
- Counter-arguments tried: (1) the packages left out do not depend on the PR's files, so their result is the base's result. True, but a `full` marker is exactly the case where main never asks whether the base passed. (2) `test_web_install_rehearsal` is also missing from SCOPE_GATES: harmless, because it is only selected when the web suite is not, and the web suite contains it. (3) "The nightly oracle bounds it to a day": WRONG. jones-nightly-oracle.yml runs only the 8 server shards. The bound is the next main push that does not replay.
- The proposed fix (scope is full only if test_packages is the whole batch) cannot be written where the marker is made: the Check job checks out scripts/jones/ci only, so it cannot read the workspace, and ci.yml is taken.
- Fix instead, one line on the main side: when the replayed run's scope is `full`, main keeps its package batch in the Test job (which runs on main anyway). No new marker format, so there is no old-marker question. Cost: about 150-250 s in one job for a full-scope replay (1 of the last 23 replays).
- FIXED, commit 5b3c7fe959 on cloud/harden-20261225-jones-code-clients-ci: main-tree-replay.cjs one line, one test (failed before: test_packages '[]' instead of 36 names; after: main-tree-replay + check-results + selection 63 of 63 pass), one doc sentence in "Replaying a qualified tree on main".
