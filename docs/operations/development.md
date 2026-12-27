# Development

## First checkout

### Project checkouts and task worktrees

A registered project's `workspaceRoot` is its persistent checkout folder on
that environment. Jones Code uses it for repository discovery and Git operations
that create separate task worktrees. A thread's `worktreePath` is its working
checkout; settling or retiring that thread does not retire the project folder.
Several project registrations can refer to checkouts of the same repository.

Choose a durable project folder, such as `~/Projects/<repository>`, outside
temporary or disposable test directories. A linked worktree is also valid as
a project folder, but that registration makes it persistent even when its
name or location resembles an old task. Retain its Git common directory too:
the checkout's `.git` file can point to a separate repository store.

For a dedicated linked checkout used as a project folder, record that purpose
with `git worktree lock --reason "Registered Jones Code project checkout"`.
The lock prevents ordinary Git worktree removal. Release it only after the
project has a verified replacement folder and no retained consumer needs the
old path; it does not protect against direct filesystem deletion.

Before cleanup, inspect current native project registrations on the affected
environment and compare canonical paths, including aliases and project folders
inside a candidate directory. Keep referenced folders regardless of their
original thread's state. Automatic cleanup protects registered project folders;
manual and external cleanup must preserve the same dependencies. Missing or
incomplete binding evidence is a reason to retain the candidate.

If a project folder is missing, the next turn started in that project tries to
recreate it at the same path from facts recorded while it existed: a worktree
of its Git common directory on its recorded branch, or a clone of its recorded
origin or repository identity. The thread notice says what it used or why it
failed; recovery never writes over an existing path. Facts are recorded when a
turn starts in the project, so a folder deleted before any such turn on a
build with this recovery has nothing recorded. To restore by hand, verify the
surviving repository's origin, retained branch and commit before restoring a
dedicated checkout. Update the
project through the native project service and read back its folder and
repository identity; verify native worktree discovery succeeds. Preserve
existing thread bindings and reconcile their separate checkout paths before
resuming them. An empty replacement directory does not restore a Git checkout.

### Setup

Install `vp` using the [root README](../../README.md#install-vp). The checkout
requires Node `26.15.1` and declares `pnpm@12.14.0`; Bun is optional.
For an authorized dependency install and development run, use the repository root:

```sh
vp i
vp run dev
```

The automatic `t3.json` Setup Worktree action runs `node scripts/setup-worktree.ts`
in lightweight mode: it links the main checkout's gitignored `.env` and
`infra/relay/.env` when present, preserving real destination files. It does not
install dependencies or warm caches. Linking configuration is still an effect;
confirm the applicable scope before invoking it and do not print file contents.

For an authorized install, use `node scripts/setup-worktree.ts --install` with
`T3CODE_PROJECT_ROOT` set to the main checkout. Add `--warm` to warm the web cache
after that invocation's successful frozen-lockfile install, or select the manual
**Install and Warm Worktree** action. `--warm` alone is rejected.

Before installation and again before warming, setup measures the worktree's
actual filesystem and requires at least 40 GiB available: a provisional 30 GiB
reserve plus 10 GiB estimated additional peak allocation. Existing outputs
already reduce availability. `--reserve-gib` and `--peak-gib` accept integer
values at least 30 and 10 respectively; smaller or malformed values are rejected.
Unknown or insufficient capacity stops the next producer without deleting
anything. This snapshot is not a storage reservation. Separately configured
shared package stores are not resolved or measured by this check. Dependency
outputs and warmed caches remain reusable worktree outputs; this action does
not authorize cleanup of them or shared stores.

Setup records its PID in `.t3/setup-running`, then replaces that marker with
`setup-done` or `setup-failed`. In lightweight mode, done confirms configuration
linking only. For an install or warm, completion waits for the producer's output
to close, including after cancellation; failures retain a bounded output tail.
The cross-filesystem pnpm store warning runs only after an actual successful
install. A first development start can also warm the web dependency cache.

Startup logs record issuance without printing pairing credentials or QR codes,
including when stdout is a terminal or redirected. For manual access, explicitly
request a link in a separate terminal using the base directory printed by the
runner:

```sh
node apps/server/src/bin.ts pair --base-dir <printed-base-directory>
```

Keep this command's credential-bearing output private; do not redirect it into
service logs. Give its pairing URL to the authorized tester. The bare origin
does not authenticate a new browser. `vp run dev --browser` instead opens the
startup pairing URL automatically without printing it.
[Standing local app testing permission](./contributor-guidance.md#local-app-testing-permission)
covers isolated synthetic verification; agents must not consume the user's
pairing token.

See [Dev container](./01_devcontainer.md) for VS Code and Codespaces setup.

When `vp` or `pnpm` is not on PATH, as in most agent shells, setup prints where
this host has them: `vp` in an installed checkout's `node_modules/.bin`, and
`pnpm` in the copy Vite+ downloaded. Extend `PATH` for that shell only. A
checkout's own `vp` needs `pnpm` on PATH for `vp i`.

### Updating dependencies and verifying test scratch cleanup

Updating source does not synchronize `node_modules`. A global `vp` can delegate
to the checkout's installed VitePlus, so updating the global tool alone does not
replace an older local Vitest. After updating source, use the supported Node and
pnpm versions above and run an authorized `vp install --frozen-lockfile` before
verification. Apply the same storage admission described above when installing
without the setup helper.

The development host's pnpm configuration sets `minimumReleaseAge: 30240`
(21 days). A frozen install refuses a locked version published more recently
(`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`, which lists only the first few)
unless `pnpm-workspace.yaml` lists that exact `name@version` under
`minimumReleaseAgeExclude`. CI has no such policy, so its Lint job runs
`scripts/jones/ci/release-age.mjs`. It fails a pull request that locks an
unexcluded young version or leaves a stale, wildcard or versionless exclusion,
and reads the npm registry only when the lock gained entries or an exclusion
was dropped. After an upgrade, or when an install fails this way, run
`node scripts/jones/ci/release-age.mjs --all --write` and commit the
regenerated block; it adds young versions and drops aged-out and stale ones.
It rebinds a `pnpm-workspace.yaml` hash in
`scripts/jones/boundary/resolutions.json` only when that hash approved the file
as it was before the write. Other hashes stay stale for boundary review, and
the command says so.
Exclusions expire on their own once a version is old enough. Do not lower the
host policy, even for one command.

From the repository root, verify the actual installed Vitest cleanup behavior:

```sh
node --test --test-concurrency=1 scripts/jones/test-scratch/vitest-cleanup.node-test.mjs
```

This serial regression observes temporary transformed modules during both a
passing and a deliberately failing fixture, then checks removal after close
and process exit. Its unique fixtures live in disk-backed `node_modules` and
are removed after owned consumers close. A source PR does not update other
checkouts' dependencies or remove older temporary data.

### Managed server bundles

The server package's `build:bundle` command owns the audited checked-in default
pack profile and accepts no arguments. Configuration/output overrides and watch
flags are rejected before configuration or bundling starts. Executable pack
modes use `build:exe`. Full `build` retains its outer owner and invokes the
explicit internal pack operation, without enrolling a second bundle owner.

The shared Jones pack profile declares the normal output/clean root. Changes to
configured cleanup, copy or output roots require matching ownership declarations
and route tests. Direct `vp pack` remains available as an unmanaged invocation.
A managed native result does not prove descendant absence: unresolved duties
retain their exact id/root/path independently of optional completion capture.

## Choosing a dev process

Use `vp run dev` for server and web, or `vp run dev:desktop` for the Electron client.
`dev:server` and `dev:web` start those processes separately.
See the [mobile README](../../apps/mobile/README.md) for native builds and Metro.

Flags go directly after the task name, for example
`vp run dev --home-dir /absolute/task-owned/t3-home`.
Use an isolated, task-owned directory with a defined lifetime and cleanup owner.
The [standing testing permission](./contributor-guidance.md#local-app-testing-permission)
covers `--browser` for isolated synthetic verification.

To stop a worktree's dev stack when its thread settles, import the **Dev** action from
`t3.json` in Settings > Projects > Actions and start it through the action menu or its
keybinding. Its `stopOnSettle` option lets T3 stop the terminal and its child processes.
Running `vp run dev` through an agent's own shell tool does not attach it to this lifecycle.

### Preview lifetime and cleanup

The workflow launching a task-owned preview owns its cleanup on completion,
failure, and cancellation. Register the cleanup path before launch. Keep a
launch receipt with the task and cleanup owner, host, worktree/revision, isolated
state directory, PID and process-start identity, ports, and graceful stop method.
Record the process group or service and any separately owned terminal groups;
stopping a server does not prove its terminals or watch supervisors have exited.
Keep this working receipt outside the checkout, without credentials.

Reuse an appropriate owned preview when its source and configuration still match
the task. Stop a superseded instance after its replacement is verified, unless
both have a recorded continuing purpose. Detached launch makes this ownership
more important: the dev runner's child cleanup does not observe agent-task
completion.

At interruption, handoff, and completion, reconcile every launched or retained
preview. Record either verified shutdown or a continuing retention duty:

- For shutdown, freshly verify the captured process identities and ownership,
  stop the owned runtime gracefully, and read back that its listeners, watch
  supervisors, and owned terminals are gone. Report uncertain or failed cleanup.
- For retention, name the concrete inspection or resume purpose, cleanup owner,
  and end condition or next review point. A handoff must explicitly transfer
  that duty; "available for resume" alone is not a complete disposition.

Preserving dirty source, synthetic state, or qualification evidence does not
require keeping its servers running. Classify those files separately before
removal. A merged PR, completed thread, old process, or absent client connection
does not itself authorize stopping another task's retained preview. A retention
end condition calls for reconciliation, not an automatic sweep.

### State and ports

The state-home precedence is an explicit `--home-dir`, then a linked worktree's
gitignored `.t3`, then ambient `T3CODE_HOME`. Without an override, a linked
worktree uses `<worktree>/.t3/userdata`; the main checkout defaults to
`~/.t3/dev/userdata`.

An explicit `--home-dir` bypasses worktree isolation. Confirm its resolved
destination before starting a process, including when reusing an existing
launch command. Never run a development server against live `~/.t3/userdata`.
Reading or copying private state also requires exact authorization.
Follow [test data](#test-data) for isolated fixtures and snapshots.

Development startup does not inspect or copy the live seed database by default.
After authorization for that source and destination, `--seed` or
`T3CODE_DEV_SEED=1` opts in to seeding an empty linked worktree's `.t3` from
`~/.t3/userdata/statev2.sqlite`. `--no-seed` overrides an environment opt-in;
`T3CODE_DEV_SEED=0` also disables seeding when no flag overrides it. A worktree
with either `statev2.sqlite` or `state.sqlite` keeps its existing data. A
separately selected `--home-dir` is not auto-seeded. For isolated synthetic
verification, leave seeding disabled; an isolated destination alone does not
authorize reading the live source.

Read ports and the selected base directory from `[dev-runner]` output.
Worktrees derive stable port preferences from their paths, but occupied ports
can shift them. `T3CODE_PORT_OFFSET` or `T3CODE_DEV_INSTANCE` can select a
different preference when needed.

Track the process you start and stop it by its captured PID. If recovering its
identity from a listening port on Linux, confirm the port owner with
`ss -H -ltnp` and verify `/proc/<pid>/cwd` is the task worktree before stopping
it. A matching name, path, or worktree string is not process ownership.
Never use pattern-based kills or stop another task's server.

### Test data

Prefer synthetic fixtures or a sanitized dataset already authorized for the
task. Use enough representative state to exercise the behavior; an empty
database may miss the relevant case.

Real data, including `~/.t3/userdata` and `~/.t3/dev`, requires explicit
authorization for the exact source and read or copy operation. Agree on the
isolated destination, necessary data, permitted use, retention, and cleanup
before accessing it. Authorization for a database snapshot does not include
credentials, secrets, settings, or unrelated files.

For an authorized SQLite snapshot:

1. Choose a fresh destination under the task-owned T3 home, normally
   `<worktree>/.t3/userdata/statev2.sqlite`. Verify that the destination and its
   parents are isolated from live state and that no server is using them.
   If the destination already exists, stop and reconcile ownership; do not
   remove `statev2.sqlite*` or other state unconditionally.
2. Open the approved source read-only and use SQLite's online backup API or
   `VACUUM INTO` to create a consistent snapshot at the fresh destination.
   `VACUUM INTO` requires a destination file that does not already exist.
   Do not copy a live SQLite file with `cp`, including its WAL or SHM siblings
   as a substitute for a consistent snapshot.
3. Close the source connection and validate the copied V2 database locally.
   The server uses `statev2.sqlite`; a V1 `state.sqlite` copy is not a substitute.
   Run the test server only against the isolated copy.
4. Copy additional files only when the flow requires them and their access
   and copying are separately authorized. In particular, do not bring
   `secrets` or `settings.json` merely to make the copy look complete.
5. Copy data into the sandbox; never symlink runtime state to the source and
   never write test state back. Keep copied private data out of commits,
   logs, screenshots, PR attachments, and other output unless that output
   is separately authorized. Clean up only the exact task-owned destination
   under its agreed lifecycle.

The setup action's configuration symlinks are a separate, explicitly scoped
effect; they are not permission to symlink test state or reuse live credentials.

### Sharing and remote debugging

`vp run dev --share` changes this machine's Tailscale Serve configuration to
publish the web port. It can clear an existing mapping for that port before
creating its own, and the mapping can outlive the process. Obtain authorization
covering the exact shared route and its cleanup before running it. Do not
manually change Tailscale routes as a workaround.

Wait for the runner's actual share result. Sharing can fail while the server
continues locally; a running process does not prove tailnet access. After the
server is ready, use the explicit `pair --base-dir <printed-base-directory>`
command above to print a pairing URL for the recorded web origin. Give the
authorized tester that URL through the approved private channel. Do not open
or consume the user's pairing token, or put it in commits, PRs, service logs,
or public output. A browser already holding the reusable dev cookie can use
the bare origin.

The runner attempts to remove its mapping on exit, but cleanup can fail and
overlapping runs can affect the same mapping. Verify cleanup through the
authorized route and report any remaining or unknown effect. Do not claim
removal from process exit alone or perform an unapproved manual cleanup.

If an authorized tester consumed a normal one-time token and needs another,
repeat the explicit pairing command for the same authorized isolated base
directory. It grants standard client scopes. Startup browser auto-open carries
administrative scopes needed for Connections settings; manual `pair` accepts
repeated `--scope` flags when additional scopes are intended. Explicit scopes
replace the default set, so include every required scope. See
[environment authentication](../internals/environment-auth.md) for the scope
model.

Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset for browser development.
Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known` through the browser's
origin, so local and remote browsers reach the owning environment.
The dev runner manages desktop's deliberate loopback URLs; do not apply the
browser configuration to the desktop renderer. `--share` is unsupported for
`dev:desktop`; use an authorized browser development run for sharing.

Shared runs enable bundled dev to avoid a network round trip for each import level.
`T3CODE_BUNDLED_DEV=0` opts out when debugging bundler differences. Two reload traps matter
when changing this setup:

- The web entry must dynamically import the app so React refresh initializes before application
  chunks. Static imports can work on first load and fail after a route split.
- Bundled dev rebuilds Tailwind through watched files. Its ordinary Vite hot-update hook expects
  a server/module graph that Rolldown does not provide.
- The app and its routes are lazy chunks, built on first request. A plugin pre-bundles the
  startup chain when the server starts. Renaming or moving a startup route or the app entry
  silently drops it from that list.

The workarounds live in the [web entry](../../apps/web/src/bootstrap.ts),
[Tailwind plugin](../../apps/web/vite/tailwind.ts), and
[startup warmup](../../apps/web/vite/warmBundledDev.ts).

`vp run dev --share --built` skips the Vite dev server. It runs `vp build --watch` for the web
app, and the backend serves `apps/web/dist` on the same tailnet URL and pairing flow. Use it when
someone tests over a slow link or only needs to use the app: loads are production size, and the
first load does not wait for dev bundling. There is no HMR. After an edit, wait for the
`built in` line (about 6 s), then reload. Until the first build exists, the URL shows a page that
reloads by itself. The license manifest is not generated in this mode. `--built` requires
`--share` and the `dev` mode.

#### Reusable dev credential

Configure or reuse this credential only when the task authorizes the exact
configuration access and change. This procedure does not grant permission to
read existing `.env` values, copy credentials, or start a shared server.
Browser verification is covered separately by [standing local app testing
permission](./contributor-guidance.md#local-app-testing-permission); credential
configuration still needs exact authorization.

Use this only on a hostname where you trust every service. Browsers send cookies to all ports
on that hostname. Any service you visit there can receive the reusable admin credential,
including services unrelated to T3 Code. If you run untrusted services on that hostname, keep
normal per-environment pairing instead.

To use one browser profile across web dev worktrees on the same hostname, generate one fixed
value once:

```sh
openssl rand -hex 32
```

Put that value in the main checkout's gitignored `.env`:

```dotenv
T3CODE_DEV_AUTH_TOKEN=<the value generated above>
```

The `t3.json` Setup Worktree action links that file to each worktree's `.env`. The dev runner reads repository env files at startup. `.env.local` and inherited process
environment values override `.env`, so no per-worktree export is needed after setup.

For a manual worktree or launcher without that link, export the same fixed value instead:

```sh
export T3CODE_DEV_AUTH_TOKEN="<the value generated above>"
```

Do not generate a new value at startup. For an authorized shared run, start or
restart `vp run dev --share --browser` after configuration. Browser auto-open
passes the reusable startup credential directly to the browser on the server
host; startup logs never print it. After pairing, later web dev servers on the
same hostname accept that browser profile's shared cookie across ports. The
cookie expires after 30 days. Reload an old tab if its URL now serves a
replacement environment. For a remote browser or unavailable auto-open, the
explicit pairing command above creates an ordinary one-time link; it does not
print the reusable dev credential or establish cross-environment cookie reuse.

The token and startup pairing URLs are reusable administrative secrets. Never put them in a
commit, pull request, or public output. Every server still seeds its own auth database record at
startup and keeps its own SQLite data, signing key, and revocation state. Desktop and non-dev
servers ignore the value. See [environment authentication](../internals/environment-auth.md#reusable-dev-credential)
for the security model.

## Checks

On a MacBook, delegate tests to a linked environment or use GitHub CI.
The [test guard](../../scripts/jones/laptop-test-guard.ts) checks the macOS
product name before Vitest or Playwright starts. If that probe is unavailable,
the guard lets the run proceed. A Mac user can also create
`~/.config/jones-code/block-local-tests` to block runs independently of the probe.
CI bypasses the guard. The [agent testing rules](../../AGENTS.md) still apply.

For an explicitly approved single non-browser test, prefix
`vp test run path/to/file.test.ts` with `JONES_ALLOW_LAPTOP_TESTS=1`.
Use a literal file path and no extra flags. Vitest treats paths as substring
filters, so the guard rejects ambiguous names. Only the owner should use
`JONES_ALLOW_LAPTOP_TESTS=all` for a manual run. Keep overrides local to one command.

For local `vp test run`, the [worker default](../../scripts/jones/ci/local-vitest-workers.ts)
is one worker on macOS and half the available cores on other platforms, rounded
down to at least one. It applies to named files at the root and to direct web,
desktop, client-runtime and mobile-nitro runs. When `VITEST_POOL_ID` is set, the
helper configures one worker before checking any opt-outs, including CI and
`VITEST_MAX_WORKERS`.
Other runs share one decision across configs. Root runs that load `apps/mobile`
(including broad discovery), GitHub-hosted Actions, and CI outside macOS keep
their existing defaults. Self-hosted macOS CI uses the serial default.
Host wrappers can export `VITEST_MAX_WORKERS` to set their own limit, and users
can pass `--maxWorkers=2` to choose a limit for one run.

`vp run check:changed` runs CI's fast checks for your branch's changes: format and lint of the
changed files, `knip:check` when code or a manifest changes, the generated GraphQL checks, typecheck
of the affected packages and their dependents, and the test files beside the changed files. It maps
files to packages using the Linux CI classifier. It compares against the merge base with
`origin/main`, or with a ref you pass. For standalone Node suites, it runs the tests assigned
directly to required CI or its workspace package test scripts. Suites with a fixture-owning
runner follow the [test runner inventory](./test-runners.md). CI also runs the full test suites
and the jobs listed in the summary.

For provider lifecycle, thread admission, or selection hooks, also run the affected Jones
integration commands from [the maintained check recipes](../../scripts/jones/boundary/checks.json)
(`jones-provider-core-reliability`, plus the affected provider retirement and selection groups)
at the implementation checkpoint and before publication. Keep the changed-file checks for quick
iteration; `check:changed` does not automatically consume those integration recipes. Await the
specific run or effect's completion in asynchronous tests; a worker drain alone does not join
work already claimed by another daemon lane.

While you iterate, run single checks:

```sh
vp test run <files>
vp exec effect-tsgo vp lint <files>
vp run --filter <package> typecheck
```

Plain `vp lint` and `vp check` stop with `Unknown plugin: 'effecttsgo'`: only the
Effect build of Oxlint has the plugin that the lint config names.

`vp test run` finds only Vitest files. See [test runners](./test-runners.md) for the filename,
command and CI step of each other kind of test.

In `apps/web`, a test that renders React or touches the DOM is named `*.browser.test.{ts,tsx}`
and runs in headless Chromium with the React Compiler on, like the app. There is no jsdom; other
`*.test.ts` files run in Node.

TypeScript workspace commands run the verified official Effect-patched TSRS
launcher. Root `typecheck` and `tc` first run uncached compiler admission, then
Vite+'s cached recursive checks. The `typescript` catalog entry remains
`npm:@tsc-rs/typescript@0.8.0` for editors and the pinned local fallback on
unsupported hosts. Marketing keeps `astro check` for Astro files. See the
[compiler guide](../internals/typecheck-compiler.md) for provenance, rationale,
platform limits and installation repair. Candidate adoption remains subject to
[complete qualification](https://github.com/Jones-Systems/Jones-Code/issues/711).

For repeated local checks on supported TSRS hosts, use
`pnpm typecheck:incremental packages/shared apps/server` (or `--all` for exact
verified-launcher workspace scripts). This opt-in command retains native state
while running TypeScript and Effect checks every time. It excludes Vite task
entrypoints, the root recursive command and Astro. Retained mode supports the
repository base config and qualified Expo base; `--fresh` bypasses retention
for other config inheritance. The v2 namespace lives under this worktree's
`node_modules/.cache/jones/incremental-typecheck/v2`, with the dependency-cache
lifetime. Legacy v1 is ignored and preserved with an exact-path notice.
Interrupted runs clean their owned files after process exit; crash residue is
ignored and counted toward admission, without automatic reclamation. Admission
and accepted payload limits are not a hard concurrent disk quota. Unsupported
hosts use regular `typecheck`, whose local fallback includes Effect diagnostics.

Use `vp run lint:mobile` for native mobile changes. CI owns the full suite; see
[ci.yml](../../.github/workflows/ci.yml) for its current jobs.

### Unused code

`vp run knip:check` checks unused files and dependencies across the repo and, at the same time,
unused runtime exports in `apps/server`, `apps/desktop`, `apps/web`, and every internal package under
`packages/`. CI enforces both checks.
Exported types and Effect schemas are allowed without consumers. The schema preprocessor
recognizes schema types, including aliases and schema classes; functions that create or decode
schemas remain checked. Canonical Effect service construction APIs stay exported with an explicit
`@public` annotation, which Knip recognizes. Completely unused files remain checked too.
Named exports in web UI component modules are kept as complete component sets. Knip ignores
unused exports in `apps/web/src/components/ui/*.tsx`, while still reporting an entire unused file.
Use `vp run knip --workspace apps/web` to audit one workspace, including exports,
or `vp run knip:production --workspace apps/web` to find code kept alive only by tests.
The full export audit still has findings and is not a repo-wide CI gate. Extend the
export check's workspace selectors as more workspaces become clean. Review callers before
deleting code; production mode can also report development scripts and test fixtures.
Runtime-discovered entrypoints and dependency exceptions belong in [knip.jsonc](../../knip.jsonc).

### Server parallelism qualification

Run the synthetic pool harness only on a host admitted for the repository's
supported Node/native dependencies and storage budget. It writes disposable state,
never live userdata. The source changes alone are not qualification evidence.

Create a command manifest using `scripts/jones/serverParallelism/source-command.mjs`
for the absolute source `apps/server/src/bin.ts`, or `artifact-command.mjs` for an
actual bundled Node, Electron Node-mode or SEA installed layout. The latter takes
`<bundle|electron|sea> <absolute executable> <absolute entry or -> <absolute manifest>`.
Each manifest binds the hidden command and actual build identity; the harness
reconstructs the production minimal child environment rather than accepting secrets.

Invoke `qualify.mjs <manifest> <absolute report> <laptop|vps> [baseline-report]` for
each profile/runtime form. It runs three steady combined reader/writer/control and
productive-native windows with at least 500 acquisitions, then overflow and churn.
Reports retain aggregate process samples and explicit missing capabilities.
A passing source test or idle PID is not proof of N-way productive CPU overlap.
No baseline means writer/throughput regression acceptance remains unknown. A failed
retirement retains its exact scratch/journal for owner reconciliation; successful
retirement permits the invoking harness to remove its own fixture.

The baseline and candidate measure the same thing: both flush the fixture
before the first window, pace writer transactions by compute progress across
the window, and run the same periodic process sampler. Churn is compared with
the baseline's capped windows, a per-key LRU at the candidate's total residency
cap. The uncapped windows run afterwards without eviction and are not a
comparator. A churn comparison missing a reference working set stays unknown.

Every profile runs a second unchanged baseline as an A/A calibration. It is
scored as if it were the candidate and reported as ineligible evidence. Its
writer and churn comparisons must pass for qualification. By owner decision,
the loop p99 comparison is informational: it is reported for the candidate and
the calibration, with per-window counts, but gates neither. When a comparison
fails its own A/A in a run, the candidate's result for it is `inconclusive`,
which never passes and is reported apart from failures.

Reports also score alternative statistic forms at the unchanged ratios: writer
p95 as median window or pooled over every transaction, churn duration as the
median of its three passes, and churn latency p99 alone. These forms are report
only. Adopting one is an owner decision.

The manual `scope: calibration` dispatch runs six unchanged Linux baselines per
profile and scores all 30 ordered pairings in `calibration-matrix-<profile>.json`.
Each statistic's recommendation is the first form, current form first, that
passes at least 19 of 20 pairings as a rate. An incomplete matrix is
inconclusive. The scope is ineligible and gates nothing.

The advisory `Server parallel qualification` workflow defaults to bounded
`source-evidence`: two unchanged baselines and one real source run for each
profile, including churn and shutdown. It also runs matching-build and
wrong-build dispatch checks. Its aggregate gates on that scope, including its
own cleanup, and reports full-matrix predicates as unknown. These reports
cannot qualify the full matrix.

Hosted macOS builds a read-only thread census from the checked-out source.
Each qualification compares the first census with the stack sampler before
using it. An unavailable first reference permits one new comparison when both
census reads identify the same process and its threads stayed unchanged or
only gained recognized watchers. The first failure stays in generation
evidence. An unverified comparison or a later unavailable census uses the
stack sampler. The report records the comparison, each read's method, and
the check that rejected malformed census output.

After reviewing those prerequisites, select `scope: full` on the workflow's
manual dispatch to exercise source, bundle, Electron and SEA on both platforms.
Missing or failed cells remain explicit; a narrower diagnostic scope never
substitutes for full performance qualification.

Set `JONES_SP_COMMAND_MANIFEST` to the qualified manifest when running
`nativeProcess.integration.test.ts`; absent manifests produce explicit skips.
Run the native file separately for each of the four runtime forms. Its parent-loss
case kills only its captured fixture parent, then proves child absence through the
same conservative OS probe as restart admission. Source/bundle/Linux checks do not
substitute for Electron/SEA/macOS packaging evidence.

`snapshot.mjs <absolute report> [thread-count]` measures shell capture through the
file-backed SQLite reader, deferred decode, schema projection, synchronous JSON
encoding and asynchronous WebSocket deflate separately. Each window measures
compression with a fresh context. The synthetic database lives in scoped scratch.
Only measured contiguous encoding or qualified decode/projection/loop attribution
activates a snapshot-offload follow-up. A payload-size guess does not activate it.

## Desktop artifacts

Local artifact builds are unsigned by default and write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
```

Jones Code builds macOS artifacts for Apple Silicon (`arm64`) only. Linux artifacts
support `x64` and `arm64`. Windows and Intel or universal Mac builds are unsupported
and are rejected before packaging starts. Use `--keep-stage` to retain packaging
files for inspection. Run `vp run dist:desktop:artifact --help` for other options.

### Linux AppImage prerequisites

Build on Linux because the browser-secret helper links against the host's libsecret. Install
C/C++ build tools, libsecret development headers, pkg-config, and ImageMagick.
Bytecode preparation also runs packaged Electron and requires GTK, NSS, ALSA, and GBM runtime libraries.
Install Rust 1.95 or newer through [rustup](https://rust-lang.org/install), using the stable
toolchain as release CI does.

Ubuntu 24.04 and Debian 13:

```sh
sudo apt-get update
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1
```

On Ubuntu 22.04 and Debian 12, use `libgtk-3-0` and `libasound2` instead of the `t64` packages.

Fedora:

```sh
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm
```

Arch Linux:

```sh
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

The C toolchain, pkg-config, and libsecret headers are also needed for Linux desktop development.

### macOS DMG prerequisites

Install the Xcode Command Line Tools with `xcode-select --install` and install Rust.
Add the Apple Silicon Rust target if it is not already installed:

```sh
rustup target add aarch64-apple-darwin
```

### Signing and passkeys

Follow the [Jones macOS signing guide](./macos-signing.md) for signing identity and verification.
For local signed builds and passkeys, see the [Connect setup](./02_connect-setup.md#desktop-passkeys).

## Publishing UI variations

When M Jones asks to try Jones Code UI changes or compare UI variations in his running app without rebuilding desktop, build `apps/web` on an eligible build host (with `VITE_HTTP_URL` and `VITE_WS_URL` unset) and publish the built `dist` output into `~/.t3/ui-variations/<slug>/` (outside `~/.t3/userdata`) instead of asking him to type paths or URLs into **View → Use Custom Frontend…**:

```sh
node scripts/jones/publish-ui-variation.ts \
  --source apps/web/dist \
  --id <short-kebab-slug> \
  --name "<Clear Display Name>" \
  --description "<One-line summary of what changed>" \
  --branch <branch-name> \
  --commit <ui-source-sha> \
  --anchor-commit <installed-desktop-sha> \
  --source-label "PR #<number>"
```

Metadata and lifecycle rules:

- **Fill out metadata clearly.** Always supply `--id` (short, stable kebab-case slug), `--name` (readable title shown in the switcher), `--description` (concise plain-language summary of the visible change), `--branch`, `--commit`, and `--source-label` (for example `PR #1713` or `Variation A`).
- **Keep the two commits distinct.** Use the target desktop package’s full `jonesSource.sha` for `--anchor-commit` and the renderer revision for `--commit` (written as both `sourceCommit` and the older `commit`). Omit the anchor for an untargeted build. The desktop records the installed commit when selecting it. Never infer the target from the build checkout.
- **Reuse the same `--id` on updates.** Republishing into an existing slug automatically preserves the original `createdAt` in `variation.json` and advances `updatedAt`. Because Jones Code sorts variations by `createdAt` (newest created first), list order stays stable while the green unseen-update dot alerts the owner that the variation has new changes to view.
- **Clean up after merge or abandonment.** Removing a published variation once its PR has merged into `main` (or once the owner rejects/abandons that variation) is part of task closeout so `~/.t3/ui-variations/` does not accumulate stale builds:

```sh
node scripts/jones/publish-ui-variation.ts --remove <short-kebab-slug>
```

- **Roll back with** `node scripts/jones/publish-ui-variation.ts --rollback <slug>`, then reselect the variation. The publisher keeps one hidden previous build per ID and checks file integrity before swapping. This detects missing or changed files, not runtime errors. Use `--remove` to retire both copies. If interrupted during a swap, inspect the hidden `.publishing-<slug>` directory for displaced files before recovery.

Avoid removing a variation the owner is testing. Published builds omit source maps by default. Desktop keeps the selected copy until you switch, reselect or restart. See [UI variations](../user/ui-variations.md).
