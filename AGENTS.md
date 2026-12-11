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

## Jones-owned changes

Before adding or changing Jones-specific behavior, follow the
[extraction rules](docs/operations/contributor-guidance.md#keep-jones-changes-separate-from-upstream).
Keep Jones logic and tests in Jones-owned modules, with small recorded hooks
into T3-owned files. This reduces recurring conflicts when importing T3 Code;
it does not eliminate compatibility work. Explain necessary shared-file edits.
Database changes follow the [Jones database boundary](docs/operations/contributor-guidance.md#jones-database-boundary):
never change upstream schema, ledgers or rows; keep Jones metadata in sparse
Jones-owned tables keyed by upstream IDs, without references to upstream tables.

## Boundaries that apply throughout

- Execution belongs to the server environment that owns the workspace:
  its filesystem, provider credentials, processes, and state. A remote client
  must not substitute its own machine's resources. The desktop renderer follows
  this boundary even when the desktop app also hosts a server.
- Clients and servers upgrade independently. Preserve wire compatibility and
  capability negotiation in `packages/contracts`, and preserve decoding and
  replay of persisted events.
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
classifier explicitly selects it out. Main pushes and unknown or complete-stack
changes retain full Linux qualification. Keep the macOS enrollment path gates.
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

## Requests panel on the installed laptop build

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most T3 Code contributions will come from T3 Code itself, often controlled remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the T3 Code instance that the contributor is using.

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = Theo, Julius, and the people building T3 Code. **user** = person driving coding agents in T3 Code. **agent** = coding agent running inside T3 Code.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the developer's real T3 Code database, in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and both mobile clients (`apps/mobile` React Native and `apps/mobile-nitro` Nitro UI). Shared logic lives in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp run -r test`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run check <paths>` (format, lint, type errors and the Effect rules in one pass; without paths it checks the whole workspace in about a minute). Plain `vp lint` and `vp check` fail with an unknown `effecttsgo` plugin: only this script loads the Effect build of Oxlint. Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md) for draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-t3-app` for web, `test-t3-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

`evals/` checks how real models behave with T3 Code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Follow the [documentation rules](docs/operations/contributor-guidance.md#documentation)
before changing or adding documentation.
