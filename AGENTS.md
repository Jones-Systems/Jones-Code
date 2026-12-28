# Jones Code

Jones Code is a standalone T3-derived repository. A Node server runs provider
CLIs and serves web, desktop, and mobile clients. Contributions here follow the
local guidance below; upstream product claims and maintainer identities do not
describe this repository.

## Start here

Before source writes, verify the repository, physical worktree, branch, HEAD,
status, task scope, and Git owner against the assignment. Use the declared
non-main task branch in an isolated linked worktree. Follow
[development state and ports](docs/operations/development.md#state-and-ports)
for runtime isolation. Stop on `main` or `master`, detached HEAD, stale identity,
unowned changes, overlapping write scope, or an unknown prior effect. Preserve
unrelated work. One owner controls Git mutations in each physical worktree.

Read [contributor guidance](docs/operations/contributor-guidance.md) when a
contribution touches behavior, tests, documentation, or a pull request. It owns
coverage, implementation conventions, verification, documentation, and PR
practice. Read [development](docs/operations/development.md) before setup,
starting a development process, using test data, or sharing a development server.

Source changes do not update an installed application, adopt a runtime, publish
a release, or authorize deployment. Report source and operational results
separately.

## Engineering craft here

- Keep Jones logic and tests in Jones-owned modules to ease T3 imports. Use
  small, recorded hooks in T3-owned files. Explain shared-file edits.
- Preserve upstream tests. Record boundary changes and run
  `node scripts/jones/check-boundary.ts --strict`. Use `jones_` for new Jones
  tables, indexes and triggers. Preserve released names.
- Clients and servers upgrade independently. Keep wire compatibility and
  capability negotiation in `packages/contracts`. Preserve stored event decoding
  and replay, legacy projection decoders, and `t3-*` compatibility names.
- Test affected replay and hydration failures. Exercise changed renderer flows
  in the Browser panel.

## Jones-owned changes

Before adding or changing Jones-specific behavior, follow the
[extraction rules](docs/operations/contributor-guidance.md#keep-jones-changes-separate-from-upstream).
Database changes follow the [Jones database boundary](docs/operations/contributor-guidance.md#jones-database-boundary):
never change upstream schema, ledgers or rows; keep Jones metadata in sparse
Jones-owned tables keyed by upstream IDs, without references to upstream tables.

### Settings ship with CLI access

A new Jones Code setting, toggle or saved choice ships with a way for agents to
read and change it from the CLI, in the same PR. Save it as a server setting
marked `read_write` in `AgentSettingsPolicy.ts`, which gives it `t3 settings`
and the MCP settings tools, or give it its own command. A choice saved only on
one device is out of the CLI's reach, so it counts as leaving CLI access out.

Leave CLI access out only where it would be substantially dangerous or
irresponsible, such as credentials or an agent approving its own permissions.
Ask M Jones first, every time, and say why. Never leave it out silently. The
[steps](docs/operations/contributor-guidance.md#give-settings-cli-access) are in
contributor guidance.

## Boundaries that apply throughout

- Execution belongs to the server environment that owns the workspace:
  its filesystem, provider credentials, processes, and state. A remote client
  must not substitute its own machine's resources. The desktop renderer follows
  this boundary even when the desktop app also hosts a server.
- For an affected behavior, check applicable clients, provider adapters, MCP
  and scheduled-task access, entry points, reverse states, and connection modes.
  Use the contribution checklist before calling the change complete.
- Keep registered project checkouts and their Git common directories. A
  project's `workspaceRoot` remains a dependency for creating task worktrees,
  including when that root is itself a linked worktree under `.t3/worktrees`.
  Before checkout retirement, check current project bindings and canonical
  paths; a merged branch, settled thread, or idle process state does not make
  a project root disposable. Follow [project checkout retention](docs/operations/development.md#project-checkouts-and-task-worktrees)
  when establishing or repairing a project folder.
- Never kill by name or path pattern: no `pkill -f`, `pgrep | kill`, or PID
  selection from a matching process name, path, or worktree string. Stop only
  a process this task owns, using its captured spawn PID or its confirmed
  listening-port owner after verifying the process's worktree.
- Never start a development server against live `~/.t3/userdata`, open that
  state read-write, or clean it up. Reading or copying private state requires
  exact authorization; its presence on this machine is not permission.
- M Jones grants standing read-only permission to inspect `~/.t3/userdata/logs/`
  and desktop app logs without asking per task. Redact secrets and tokens in
  reports. Modifying, truncating, or deleting logs and accessing any other
  private state under `~/.t3/userdata`, databases, or credentials still require
  explicit authorization.
- M Jones grants standing browser and computer-use permission for behavioral
  testing of owner-built local apps, including Jones Code and T3 Code. Do not
  ask again per task; follow [local app testing permission](docs/operations/contributor-guidance.md#local-app-testing-permission)
  for isolated test state and protected-effect boundaries.
- Keep `VITE_HTTP_URL` and `VITE_WS_URL` unset for browser development.
  The dev runner owns desktop's loopback configuration.
- Do not commit implementation plans, research notes, or agent scratch.
  Keep temporary working material outside the worktree with an explicit
  lifetime and cleanup owner.
- Use focused checks. Do not run repository-wide checks unless the owner asks.
  Do not invoke automated PR review services or reviewer bots for Jones-Systems
  pull requests.
- On a MacBook, do not run automated tests, Vitest browser suites
  (`chrome-headless-shell`), or heavy builds locally: call `t3_environment_links`
  and delegate the execution lane with an explicit `target.environmentId`
  (Mac mini first, then VPS or Test Server), or push focused changes and let
  GitHub CI verify.
- Lint with `vp exec effect-tsgo vp lint <files>`; plain `vp lint` stops with
  `Unknown plugin: 'effecttsgo'`. If `vp` is not on PATH, use
  `node_modules/.bin/vp` of an installed worktree;
  `node scripts/setup-worktree.ts` prints one.
- These instructions do not authorize credential access, shared route changes,
  process termination outside the task, privileged operations, release, or
  deployment. Ordinary PR publication and merge follow the contract below.

## Load architecture guidance when it applies

- For environment ownership, orchestration, contracts, persisted events, or
  checkpoints, read the [architecture overview](docs/internals/overview.md).
  Preserve the pure decider, recorded intent before reactor side effects,
  durable command receipts, and the distinction between provider completion
  and settled checkpoint work.
- For shared domain terminology, read the
  [glossary](docs/internals/glossary.md). A runtime test receipt is distinct
  from a durable command receipt.
- For provider identity or launch/recovery changes, read
  [provider constraints](docs/internals/providers.md).
  Requested configuration is not observed identity; absent evidence stays
  unknown or unavailable.
- For connection, request scheduling, concurrency limits, retry, authentication
  renewal, subscription, or cache changes,
  read [connection runtime](docs/internals/connection-runtime.md). Preserve one
  transport retry owner and distinguish transport health from data freshness.
- Before adding server code, read
  [Effect services](docs/internals/effect-services.md). Keep capabilities in
  domain services and transports thin. Use `.repos/effect-smol/LLMS.md` for
  Effect library guidance when needed; vendored references are read-only.

## Pull request merge qualification

Ordinary scoped implementation includes PR publication, current-head CI repair
and watching, and qualifying merge unless the owner sets an earlier finish line
or review hold. Do not ask separately for each covered delivery step. Follow
[the standing delivery and merge contract](docs/operations/contributor-guidance.md#standing-delivery-and-merge-contract)
for `Jones-Systems/Jones-Code` targeting `main` with normal merge commits.
Release, deployment, sudo, branch/worktree deletion, and bypasses are excluded.

Ordinary PR merges require the required `Check` job to pass on the current
head; other checks are advisory and never hold a merge. `Check` rejects failed
classifiers and unexplained skips; a job may skip only when its successful
classifier explicitly selects it out. Unknown or complete-stack changes retain
full Linux qualification. Main pushes do too, with one owner-approved exception:
a canonical `push` to `main` whose exact tree already passed a same-repository
PR `Check` replays that run instead of repeating the Linux suites, backed by the
nightly uncached serial oracle. Moved trees, `workflow_dispatch` and any doubt
keep full qualification. See
[main tree replay](docs/operations/contributor-guidance.md#replaying-a-qualified-tree-on-main).
Keep the macOS enrollment path gates.
Native E2E and artifact workflows are advisory and use their declared nightly,
label, manual or packaging-path triggers. Every retained test must run on a
suitable trigger. See
[required and advisory checks](docs/operations/contributor-guidance.md#required-and-advisory-checks).
For an atomically selected, contiguous complete stack, follow the standing
[atomic stack qualification policy](docs/operations/contributor-guidance.md#atomic-stack-qualification).
A qualified current top may cover lower failures repaired higher in that group;
record their repair evidence instead of making every intermediate layer green
or requesting a new exception for each eligible stack. Broken prefixes cannot
merge independently. Merge authority, required reviews and thread resolution
still apply; the policy does not authorize bypasses or ruleset changes.

## Test data

Follow [test data](docs/operations/development.md#test-data) for synthetic
fixtures and explicitly authorized, isolated snapshots.

## UI variations for owner preview

When M Jones asks to try Jones Code UI changes or compare UI variations in his
running app, publish built `apps/web` outputs into `~/.t3/ui-variations/<slug>/`
with `node scripts/jones/publish-ui-variation.ts` instead of asking him to paste
folder paths or URLs into **View → Use Custom Frontend…**. Follow
[publishing UI variations](docs/operations/development.md#publishing-ui-variations)
for metadata conventions (`--id`, `--name`, `--description`, `--branch`,
`--commit`, `--source-label`), reusing the same `--id` when pushing updates
(which preserves `createdAt` ordering and lights the unseen-update dot), and
removing the variation (`--remove <slug>`) after its PR merges or is abandoned.

## Documentation

Follow the [documentation rules](docs/operations/contributor-guidance.md#documentation)
before changing or adding documentation.
