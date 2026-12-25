xhigh

(Work in progress file: findings are appended as confirmed.)

## CI-1 (high): job selection counts main's own changes as the PR's, so branches behind main run suites they cannot affect

- Claim: `changedPaths` diffs the event's base tip directly against the PR head (`git diff <base.sha> <head.sha>`, two-dot). For a branch behind main this lists every file main changed since the branch point.
- Where: scripts/jones/ci/linux-changes.cjs, `changedPaths`, the `run("git", ["diff", "--no-renames", ..., pr.base.sha, pr.head.sha, "--"])` call.
- Trigger: any PR whose branch is not on the newest main when CI starts. 67 of the 150 most recent narrowed PR runs were behind.
- Consequence: one-file mobile PR (run 51720048010, `work/phone-first-screen-scrolls`) ran Build, 4 web shards, 8 server shards, Desktop, Client Runtime and Release Smoke: 90 of its 110 runner minutes were for files main changed.
- Numbers (real job durations, 150 runs of 25 Dec with an exact diff): 38 runs over-selected; 1,188 of 11,010 runner minutes avoidable (10.8%). Successful runs only: 18 of 84, 881 of 6,991 minutes (12.6%).
- Why narrowing is safe: CI tests github.sha, the merge of head into base. The tested tree differs from its first parent (a main commit) only in `git diff HEAD^1 HEAD`. Checked on 40 real behind-main runs: that diff equals merge-base..head in 40/40. In 9/40 the merge's first parent is newer than the event's base.sha, so today's diff is not even the diff of what is tested. main-tree-replay already diffs `base, sha` this way and already refuses a partial run whose base is not qualified.
- Scripts: scratchpad/ci/lc/{parse,cmp,actual}.mjs, output cmp.json.
- Smallest fix: when the checked-out commit is a two-parent merge whose second parent is pr.head.sha, diff its first parent against it; otherwise keep today's path. The depth-2 checkout already has both commits, so it also saves the recovery fetch.
- Files: scripts/jones/ci/linux-changes.cjs, scripts/jones/ci/selection.node-test.cjs. openprs: linux-changes.cjs #2056 (merged 07:30 today); selection.node-test.cjs #1957 #1959 #1961 #1964 #1967 #1976 (stack; look at which lines).

### Measured notes (not findings yet)

- Blobless fetch (`--filter=blob:none`): depth-1 full checkout is SLOWER (20.5 s vs 16.8 s here), so do not use it there. Depth-0 (Lint only in ci.yml): 85 s -> 19 s here; CI median today 44 s.
- jones-setup-vp is already tight: image restore 9-10 s, mount 3-6 s, setup-vp 5-6 s.
- Main tree replay works: 11 of the last 40 completed main pushes replayed. No permanent miss.
- "Test CI contracts" (50 s) is one test: "real server tests have bounded inputs or run fresh and the manifest fits the Worker" takes 45 s (lead's file).
- Release Smoke: selected in 104 of 150 PR runs (after correcting CI-1); 49 of those ONLY because scripts/jones/boundary/*.json changed (scripts/ci/lc/rs.mjs). Job is 82 s, of which 44 s restores a 2.1 GB pnpm store to install 410 packages in 3-4 s.
- Web shard 3 is slow because three of the four heaviest browser files hash into it (ChatView 136 s, InstallStatusPanel 100 s, personalSidebarPlacement 88 s; browser time per shard 1:~300 2:~270 3:~600 4:~350 s on 2 workers). No single test waits on a long timer. Rebalancing cuts wall time only, not runner minutes.

## CI-2 (medium): three jobs per run still download and unpack the 2.1 GB pnpm store although the node_modules image would do

- Where: .github/workflows/ci.yml `native_enrollment_qualification` (two Linux matrix jobs; shared steps `&native_enrollment_steps`) and `release_smoke`.
- Numbers (median of 18-23 real runs): Native Enrollment ubuntu: "Restore pnpm store" 55 s / 50 s + "Install dependencies on pull request" 21 s / 20 s, to run 11-12 s of tests. Release Smoke: 44 s store + 4 s install, to run 7 s of checks. The image route the nine other jobs use takes 9-10 s restore + 3-6 s mount. Saving about 60 s per enrollment job and 35 s for Release Smoke: ~2.5 runner minutes per full run (about 2%). Jobs also finish sooner and free slots.
- Why they were left out: PR #1818 only says they "keep the original step"; no reason recorded. Install is on Node 26.15.1 in both matrix legs, i.e. exactly what the image holds; only the later setup-node differs.
- Smallest fix: use ./.github/actions/jones-setup-vp for these steps (macOS falls through to `vp install` inside the action). Update the "nine jobs and no others" test and the doc sentence.
- Caveats: ci.yml:2041 is one of the two places in main CI that re-save the x64 pnpm store; the image publisher saves it again only when an install input changes. After this change the store entry is read only by PRs with a changed lockfile, so GitHub may evict it after 7 idle days and such PRs install from the registry. Native enrollment files belong to another group's area; ask before touching.
- openprs ci.yml: #1921 #1957 #1959 #1961 #1964 #1967 #1976 #1978 #1993 #2093 (other lines).

## CI-3 (medium-low): the boundary check spends a third of its time on work with no effect on the result

- Where: scripts/jones/check-boundary.ts `imports` (createSourceFile with setParentNodes=true, then a walk of every AST node) and `owns(name, owned)` (linear scan of all ownership entries for each file and import target).
- Who waits: every agent before each push, and the Lint job on each run (14 s median there).
- Numbers (this machine, same load): 20.5 s wall / 22.7 s CPU before, 13.5 s wall / 15.6 s CPU after. Visited nodes 22.1 M -> 3.3 M. Import lists compared over all 13,471 source files: 0 differences; `--strict --json` output byte-identical.
- Prototype diff: scratchpad/ci/bd/check-boundary-speed.patch (no parent links; walk only subtrees that contain the words import/export/require, whole file when it has a \u escape; ownership lookup by Set on the path and its ancestor directories). Bench: bd/bench.mjs. Remaining cost is TypeScript parsing itself (about 9 s), needed for the parse-error check.
- Files: scripts/jones/check-boundary.ts, scripts/jones/check-boundary.test.ts (existing cases cover it; add one for an escaped `require`). openprs: #1932 changes other hunks of both files (none in `imports`; it does touch checkBoundary at 595 and 672).

## CI-4 (low): a mobile change to the settlement-restore action never runs the server test that loads it

- Where: scripts/jones/ci/linux-changes.cjs `UNDECLARED_PATH_READS` has no entry; scripts/jones/ci/linux-changes.diff.node-test.mjs misses it because its scanner does not see `vi.importActual<{...}>("...")` with a type argument.
- Trigger: a PR that changes only apps/mobile/src/jones/settlementRestore/action.ts (or promisePorts.testkit.ts). apps/server/src/jones/settlementRestore/SettlementRestore.integration.test.ts:870 and :879 load both files. `select()` gives test_server=false, test_mobile=true. The break shows only on main. Same shape: apps/server/src/jones/upstreamPointers.test.ts:15 reads apps/web/src/lib/bootError.ts by path; test_server=false.
- Evidence: scratchpad/ci/bd/lits.mjs (string literals in tests that name a tracked file whose change does not select that suite); all other hits are made-up paths in fixtures.
- Fix: two rows in UNDECLARED_PATH_READS -> ["t3"], and let the scanner accept a type argument. Low cost: those files rarely change.
- Files: linux-changes.cjs, linux-changes.diff.node-test.mjs. openprs: none open on either now.

## CI-5 (high): adding an export to a workspace package.json throws away the node_modules image for the whole run, and for every other PR until main republishes it

- Where: scripts/jones/ci/squashfs-node-modules.mjs `computeKey` (line 149-198): it hashes the Git blob id of every tracked package.json. `exports` cannot change what pnpm installs (workspace packages are symlinks and exports are read from the live file).
- Trigger: any PR that adds a subpath to packages/contracts/package.json or packages/client-runtime/package.json, which most new Jones features do.
- Numbers: 28 of the 209 recent runs missed the image. Setup Vite+ took 77 s per job instead of 24.5 s (median), in about 19 jobs: about 15.5 extra runner minutes per missed run and 52 s more wall time in each job. 14 of the 28 changed only `exports`; 9 more had no install input change at all: main had just taken an exports-only (or other) manifest change and the new image was still queued (04:39 to 05:41 UTC on 25 Dec). 5 were real dependency changes.
- 8 of the 13 image rebuilds on main since 22 Dec were exports-only; each builds and stores another ~1.4 GB in a 10 GB cache.
- Scripts: scratchpad/ci/nmmiss.json, bd/miss.mjs, bd/mainpub.mjs.
- Smallest fix: in computeKey, for workspace manifests outside the copied `file:` directory dependencies, hash the manifest without `exports` instead of its blob id. Same root cause as the lead's server-result fix, different file.
- Files: scripts/jones/ci/squashfs-node-modules.mjs, squashfs-node-modules.node-test.mjs, one doc sentence in contributor-guidance.md. openprs: none on squashfs-node-modules.

- CI-5 fix, prototyped (not applied): scratchpad/ci/bd/image-key.patch. It hashes each workspace manifest without `exports`, read through `git cat-file --batch`; 31-51 ms per key. On real main commits, 8a00614ef, 02c472c5d, 37627d2ad and 3221f2851 have 4 different keys today and one key with the patch. The real dependency merges fd1b8ba96, 8a00614ef and 72e71b51d still change it. Of the 24 missed PR heads, 21 share that one main key, 1 shares fd1b8ba96's key, and 2 (PR #2007, a real dependency change) share 72e71b51d's. The existing 48 tests in squashfs-node-modules.node-test.mjs pass. Missing: a new test (exports only: same key; dependency, bin or name change: different key; manifest inside a copied `file:` module: full contents still count).
- CI-5 CORRECTION to the "9 more" sentence above. Only 3 of those 9 runs (51726927294, 51727309438, 51727394674) asked for an image main had not finished publishing. 5 (51729165737, 51733319801, 51737328193, 51739711419, 51739712822) asked for the older key fcc30248, published 01:09 UTC. 1 (51727334739) asked for 7a92b9c5. In 51729165737 and 51727334739 the one job log I read DID mount the image, although the run's median setup was slow, so those two are unexplained.
- CI-5 UNPROVEN: that fcc30248 was missing because retention pruned it (inferred from times; retention code not checked for this), and the "~1.4 GB in a 10 GB cache" figure (the caches API returns 403).

## State at pause (25 Dec 2026, by order of M Jones)

Doing: item 5 (workflow scan) and the CI-1 fix. My last call, which would have fetched main and edited linux-changes.cjs, did NOT run.

Status of findings (nothing is fixed; no product change is committed anywhere)

- CI-1 (high): confirmed. Fix not written. origin/main has since taken #2056, which touches linux-changes.cjs: re-check the code first.
- CI-2 (medium): confirmed from CI timings; the saving is an estimate.
- CI-3 (medium-low): confirmed, prototype scratchpad/ci/bd/check-boundary-speed.patch; check-boundary.test.ts NOT run against it.
- CI-4 (low): confirmed by reading the test and calling select(). CORRECTION: I did not run openprs on linux-changes.diff.node-test.mjs, and that its scanner misses the call because of the type argument is my reading, not tested. #1993 touches upstreamPointers.test.ts.
- CI-5 (high): confirmed, prototype passes existing tests. See the corrections above.
- None of these has been through another agent's attempt to disprove it.

Half-finished leads (not findings yet)

- .github/workflows/jones-update-qualification.yml, job `preview-changes`: no timeout-minutes, the only such job in the scan of all workflows. Its reach was not checked.
- jones-pr-visuals.yml "Plan PR screenshots": 46 s of a 56 s job is "Fetch exact revisions anonymously" (median of 6). jones-update-qualification "Detect renderer update changes": 48 s median. Same full-history checkout as Lint (44 s). `--filter=blob:none` took 19 s against 85 s here at depth 0; later lazy fetches not tested. File: scripts/jones/ci/anonymous-checkout.sh.
- Jones update qualification costs about 12 runner minutes per PR run (7 of them macOS). Whether its path selection is too wide was not checked.
- Scan found no unpinned third-party action. The continue-on-error steps in ci.yml are cache, timing, seeding and record steps; I did not check each one for a hidden permanent failure. Artifacts without run_attempt in the literal name: formatting-repair (Lint), and two whose name is a step output (server_r2_publisher, check). Collision on re-run not checked.
- jones-nightly-oracle.yml has no concurrency group; effect not checked.
- "Test affected packages": 67-93 s for narrow PRs, 150-246 s for larger ones; the scripts package runs three stages in sequence (54 + 27 + 9 s). No defect found.

Not started: infra/task-cache (all of it), incremental-typecheck, test-scratch, worktree-setup, pr-visuals scripts, dev-runner, ci-test-progress-reporter.ts, cache keys other than the node_modules image, tests that match zero files, selection for patches and .github/actions.

Next steps on resume: 1) deliver CI-5, then CI-1 with a test in selection.node-test.cjs (diff HEAD^1..HEAD when HEAD is the PR merge); 2) run check-boundary.test.ts on the CI-3 patch; 3) infra/task-cache; 4) the leads above.

Worktree /home/user/wt/ci, branch cloud/harden-20261225-jones-code-clients-ci at 72e71b51d, no commits of mine, not pushed. The two patches exist only in the scratchpad.
SECURITY: nothing exploitable found.
