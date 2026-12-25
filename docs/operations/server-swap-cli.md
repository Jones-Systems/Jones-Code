# Switch servers between Jones Code and T3 Code

The server-swap CLI switches an explicitly selected server runtime and service
configuration while preserving its data directory and environment identity. It
supports Jones → T3, T3 → Jones, and Jones → Jones. Different payloads with the
same version string require direct executable configurations in distinct runtime
directories; the native version-keyed launcher cannot represent that pair.
Use normal T3 updates for ordinary T3 → T3 updates.

The CLI accepts pre-staged, exact artifacts. It does not download `latest`, infer
database compatibility, or switch the laptop application. A version can be
selected only when the service layout and an exact-pair compatibility
qualification are available. Unknown compatibility fails before service stop.

## Run it

Source execution requires Node 24.13.1 or newer and the workspace dependencies
installed with the repository-pinned package manager. The CLI reads actual host
platform and architecture through the canonical shared HostProcess references
and Effect; callers cannot substitute plan, environment or build-host values.
From this source checkout:

```sh
node apps/server-swap-cli/cli.cjs --help
node apps/server-swap-cli/cli.cjs plan /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs apply /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs status /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs reconcile /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs resume /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs rollback /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs restore /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs set-aside /absolute/host-plan.json
node apps/server-swap-cli/cli.cjs keep /absolute/host-plan.json
```

`plan` and `apply` refuse while the server is still running when the disk lacks
room for the backup and for putting it back, when a later step could not prove
that nothing else is writing the state, or when the state folders are not on one
file system with `home`, because the backup could then never be put back. A
refusal leaves no transaction behind and says what to fix.

On Linux that proof is a read lease on every state file, held while the backup
is copied and released before any server starts. The kernel grants one only when
no process of any user has the file open for writing, so processes whose open
files Linux hides, such as `ssh-agent`, no longer matter. Leases need a local
file system, `/usr/bin/perl` (Debian and Ubuntu always include it, in
`perl-base`), and `fs.leases-enable=1`, which is the default. To test them,
`plan` and `apply` briefly create and remove a `.server-swap-lease-*` directory
beside the state files. An empty one left by a crash can be deleted. If Perl or
the setting goes missing after the stop, the refusal says how to put it back.
macOS uses `lsof` instead.

Use an independent terminal or SSH session, outside the server being stopped.
The CLI rejects running inside that service's process ownership. Pause active
work before applying a plan. Source and synthetic tests do not authorize a live
switchover; the operator must approve the exact services, artifacts and private
backup inputs. No credentials are enrolled. Elevation is never inferred: an
approved system-unit plan may explicitly select `service.elevation:
"sudo-noninteractive"` for bounded configuration and systemctl operations.

## Prepare one host

Preparation is a two-stage file workflow. Supply explicit host/service metadata
and staged paths, then obtain compatibility evidence for the returned binding:

```sh
server-swap prepare /absolute/request.json /absolute/preparation.json
# Obtain external qualification for the reported bindingDigest.
server-swap finalize /absolute/preparation.json /absolute/qualification.json /absolute/host-plan.json
server-swap plan /absolute/host-plan.json
```

Both output paths must be new. `prepare` hashes and inventories staged inputs;
its output is not an executable plan. `finalize` checks the external qualification
and unchanged staged artifacts, then returns the final plan's SHA-256 `digest`
for the fleet manifest's `planDigest`. Neither command stops services or reads
the live database. Native preflight remains the separate `plan` command.

A request uses the plan metadata described below with these simplifications:
`source.config`, `source.executable`, `target.config`, and `target.executable`
are absolute path strings; each `payload` contains only `root`. Optional
`runtimeState.source`, `runtimeState.target`, `service.fragment`, and entries in
`service.dropIns` are also absolute path strings. Omit `qualification`; optional
`stateFiles` adds to the standard paired state-file list. No host identity,
service configuration or compatibility conclusion is guessed.

For example, after staging the files (replace all host-specific values):

```json
{
  "schema": "server-swap-plan/1",
  "id": "jones-to-t3-001",
  "host": "exact-hostname",
  "uid": 1000,
  "platform": "linux",
  "arch": "x64",
  "home": "/home/operator/.t3",
  "stateDir": "/home/operator/swap-state",
  "environmentId": "exact-existing-environment-id",
  "descriptorUrl": "http://127.0.0.1:3773/.well-known/t3/environment",
  "service": {
    "manager": "systemd-user",
    "name": "t3-code.service",
    "configPath": "/home/operator/.config/systemd/user/t3-code.service"
  },
  "source": {
    "distribution": "jones",
    "version": "1.2.3",
    "config": "/home/operator/staged/source.service",
    "executable": "/home/operator/staged/jones/t3",
    "argv": ["/home/operator/staged/jones/t3", "--no-browser"],
    "payload": { "root": "/home/operator/staged/jones" }
  },
  "target": {
    "distribution": "t3",
    "version": "1.3.0",
    "config": "/home/operator/staged/target.service",
    "executable": "/home/operator/staged/t3/t3",
    "argv": ["/home/operator/staged/t3/t3", "--no-browser"],
    "payload": { "root": "/home/operator/staged/t3" }
  }
}
```

Stage complete old and new runtime payloads in distinct directories. Keep the
old runtime, native configuration and current data available. Include required
web assets and dependencies, not just an executable. Artifact digests and exact
configuration bytes are part of the plan; changed inputs invalidate it.

The plan uses schema `server-swap-plan/1` and binds:

- A unique `id`, exact `host` hostname, `uid`, `platform` and `arch`.
- Canonical absolute `home`, separate private `stateDir`, `environmentId`, and
  loopback `descriptorUrl` ending in `/.well-known/t3/environment`.
- `service`: `manager` (`systemd-user`, `systemd-system`, or `launchd`), `name`,
  and exact `configPath`. launchd also requires `domain`, such as `gui/501`.
  For a selected systemd override, bind the base unit as `fragment: {path,
  sha256}` and list every loaded override in `dropIns: [{path, sha256}]` in
  effective order. `configPath` identifies the one override being replaced;
  its source hash must match the source configuration artifact.
- `source` and `target`: `distribution` (`jones` or `t3`), exact `version`,
  `config: {path, sha256}`, `executable: {path, sha256}`, exact service `argv`,
  and `payload: {root, files: [{path, sha256}]}`. Payload file paths are relative
  to the payload root; the complete inventory is checked.
- `qualification: {path, sha256}` and explicit `stateFiles` relative to `home`.
  Include all applicable databases, WAL/SHM companions, settings, identity and
  runtime files. A state file's absence is recorded rather than invented.
- Optional bounded `timeoutMs`.

When either release starts through `__service-launcher`, the plan must also bind
the exact old and new `runtime/service-state.json` artifacts through
`runtimeState`. This prevents a replacement launcher from selecting the old active
version, and shows when a server has updated itself during a swap. `prepare`,
`plan` and `apply` refuse a plan without it, before anything stops. Both
executables then belong in `runtime/versions/<version>/t3` under `home`. A swap
that an earlier version of the tool began without `runtimeState` can still be
closed with the printed commands.
A pending native update is a blocker; the CLI does not erase its transaction.
Complete source and target version directories must already be staged.

The qualification schema is `server-swap-qualification/1`. Its `bindingDigest`
binds the exact pair and host inputs. Each of `migrations`, `events`, `settings`
and `clients` must contain `status: "passed"`, a substantive `summary`, and a
digest-bound `evidence: {path, sha256}`. These are externally produced qualification
results, not a claim the CLI established compatibility merely by hashing files.
Never manufacture passing evidence to bypass an unknown version pair.

The `prepare` response provides the canonical `bindingDigest` needed by the
qualification producer. Qualification paths/digests are excluded from that binding to
avoid a circular digest. The raw final plan's SHA-256 is the operation identity
reported by the CLI and pinned by the fleet manifest.

Native configuration validation is deliberately strict. Unsupported launch
wrappers or service directives are rejected, not silently rewritten. Existing
privileged system services require separately authorized noninteractive sudo
when that option is selected. The worker itself stays under the data owner's
account; running the whole CLI as another user will not satisfy the plan's
user identity. Unlisted or unsupported drop-ins fail closed.

## Run the remote fleet

Install the standalone worker outside each managed runtime and stage each plan
on its own host. Use existing trusted SSH aliases. The worker keeps its journal,
launch receipt, backups and output on that host; SSH carries bounded status only.

Create a `server-swap-fleet/v1` manifest in the intended order, normally test
server, VPS, then Mac Mini:

```json
{
  "schema": "server-swap-fleet/v1",
  "targets": [
    {
      "id": "test",
      "ssh": "existing-test-alias",
      "worker": "/absolute/tools/server-swap",
      "plan": "/absolute/plans/test.json",
      "planDigest": "<64 lowercase hexadecimal characters from plan>"
    }
  ]
}
```

```sh
server-swap fleet plan /absolute/fleet.json
server-swap fleet apply /absolute/fleet.json
server-swap fleet status /absolute/fleet.json
server-swap fleet resume /absolute/fleet.json
server-swap fleet run /absolute/fleet.json 900000 2000
```

`run` performs the ordered fleet in one foreground command: launch one host,
observe its journal, verify its commit, then advance. The example sets a
15-minute overall deadline and two-second polling interval. The deadline must
be 1 second–30 minutes; polling must be 100 milliseconds–30 seconds and within
the deadline. Every SSH call is capped by the remaining deadline. Unknown
outcomes, failed-before-start, recovery-required, rolled-back, changed plan digests
and deadline expiry stop progression and return exit code 2. Invalid input returns
exit code 1. Output names the stopping host and repeats that host's own reason
and advice, whose commands run on that host; the laptop handoff stays pending.
All hosts are revalidated after the final host finishes.

The controller deadline or interruption does not stop detached host workers.
Rerun the same `fleet run` command to observe existing journals and launch claims;
it never deletes a claim to retry an uncertain launch. An interrupted local
transaction may require explicit `reconcile` and `resume` on its host before
the fleet can continue. Do not run recovery concurrently with its worker.

`apply` starts at most one unfinished host. `resume` observes the host journal
and advances to the next host only after the preceding host is committed. Run
it again at the next checkpoint, or use foreground `run`; there is no hidden
background fleet scheduler.
The detached host worker continues independently of SSH. Its launch is claimed
once before spawning, so a lost response does not cause a second swap. A crash
between the durable launch claim and a proved spawn remains unknown and needs
operator reconciliation; the CLI does not delete that claim and guess. If the
host's `status` is still `not-started` and no worker is running, run `apply` for
that plan on the host. A refused preflight makes no claim.

When every remote target is committed, the CLI gives the manual laptop handoff.
Quit the current laptop application, launch the selected matching application,
and verify its local environment and remote Connections. A server commit does
not prove provider sessions resumed or the laptop connected successfully.

## Interruption and recovery

Every consequential phase records durable intent before execution. Status and
reconciliation distinguish successful commit, incomplete work, unknown outcome,
and recovery required. Do not start a new plan to bypass an unresolved operation.
Persistent service/home ownership prevents another plan ID or state directory
from bypassing that rule after a process exits. Local status marks a saved commit
as `committed-unverified`; reconciliation establishes current runtime identity.
Fleet status revalidates that identity before offering the laptop handoff.

`rollback` is the way back from an interrupted or failed swap. Run it directly;
it needs no `reconcile` first and can be repeated if it is interrupted itself.
Every refusal, and `status` in its `next` field, prints the exact command to run
next, including the ones to type by hand. They carry the tool's full path, so
they work from any folder. Read that first; this table is the overview:

| Situation                                           | What to do                                                      |
| --------------------------------------------------- | --------------------------------------------------------------- |
| Server stopped, data untouched                      | `rollback`; to continue instead, `reconcile`, then `resume`     |
| Previous server running again, also after a restart | `rollback` closes the swap and keeps it                         |
| New server running, also after a restart or by hand | `reconcile` keeps it and installs its configuration             |
| The server has updated itself since                 | `keep` leaves it running and closes the swap                    |
| New server keeps failing to start                   | Stop it with the printed command, then `rollback`               |
| Previous server came back, wrote data and went down | Start it with the printed command, then `rollback`              |
| New server wrote data and went down                 | Start it again, then `reconcile`; or `restore`, then `rollback` |
| New server made a database the plan does not list   | `restore`, or `set-aside` without a backup; then `rollback`     |
| `restore` stopped partway                           | `restore` again, then `rollback`                                |
| A server used the data after `restore` began        | `restore` refuses and names `keep` and `set-aside`              |
| Journal or owner file missing or damaged            | `rollback`, or `reconcile` if the new server runs               |
| Swap finished, but its server is down               | Start it with the printed command, then repeat the command      |
| Worker launched, but `status` stays `not-started`   | Read the printed `worker.log`, then `apply` on that host        |

Rollback never stops a server, never copies data back and never deletes a backup.
It restores the previous configuration and starts the previous release only when
the service is stopped, no process can write the state, the release matches its
inventory, and every state file is exactly as that release left it. Merely
reading the database does not count as a change. If any of these cannot be
proved, it starts nothing and says why.

A server that updates itself during an unfinished swap runs a version that is
neither release of the plan. Its files do not show which release it came from, so
`rollback` and `reconcile` refuse and name that version. `keep` checks that it is
what runs, changes nothing and closes the swap as `kept`. A fleet run stops at
that host. Only a launcher reads the file that names that version. When the
installed configuration starts a release without a launcher, or one of the two
releases is proved to be what runs, that decides instead: `reconcile` keeps the
new server and `rollback` the previous one, with a copy of the replaced version
file in the plan's folder.

The tool can tell which release is installed, but not which one wrote the data.
Where it asks, for example "If only the previous release has used the data",
check before choosing: starting an old release on data a newer one changed can
damage it. If the new release was installed by hand before the stop was recorded,
used, and then replaced by the previous configuration again, the tool cannot
notice.

An unfinished backup has no receipt; it is renamed to `backup.incomplete-*` and
never used. A swap closed by `reconcile` without a complete backup says
`backup: "missing"`. A completely full disk needs a few kilobytes freed first,
because each step is recorded before it runs. After `rolled-back`, use a new plan
ID for the next attempt.

After target startup may have written data, the CLI never puts back an old
database or starts an old binary against advanced state on its own. When a
complete backup exists, the refusal offers `restore`, which:

1. Refuses unless the server is stopped and no process can write the state, and
   records which files are there now. Only those may be moved.
2. Copies what it needs from the backup to a new
   `.server-swap-<id>-restore-<time>` folder in `home`. Without room for that,
   it says how much is missing.
3. Lists every state file again, including any `-wal`, `-shm` or `-journal` and
   any database the plan does not list. It moves each database that differs, or
   whose `-wal` is gone or empty, into `replaced` in that folder with everything
   beside it, and links the copies into place. Around every move it checks that
   the server is stopped and that the files are still the recorded ones.
4. Runs SQLite's integrity check, compares every file with the backup, and only
   then answers `restored`, naming the folder that holds the replaced files.

It overwrites and deletes none of those files, never touches
`userdata/environment-id`, and does not change which release starts next; that is
up to `rollback`. If it is cut short, `rollback` and `reconcile` refuse until
`restore` has been run again, which uses the copies the first run finished. If
the integrity check fails, the database was already damaged when the previous
server stopped; `restore` says so and exits with code 2.

`restore` moves only what was there when it first began, however early it was cut
short. If a server has used the data since then, or since a `rollback` began to
bring the previous server back, that may be the only copy of someone's work. So
`restore` moves nothing, names those files, the replaced ones and the backup, and
leaves the choice to a person:

- `keep` leaves what is there now in place. It moves nothing and ends the
  interrupted restore, so `rollback` or `reconcile` can close the swap. It refuses
  while a file from the backup is missing, or while a process still writes to a
  file that was set aside. A missing `server-runtime.json` does not count: a
  server deletes it whenever it stops cleanly.
- `set-aside` moves everything that differs from the backup to `replaced` in a new
  folder of the same kind. `restore` can then put the backup back. While a file
  from the backup is missing, it also moves what is in the place of an earlier
  folder's files, even if that matches the backup, so that folder can come back.
  When there is nothing to move, or it is gone before the move, it says so and
  names the next command.

A database and its `-wal`, `-shm` and `-journal` files belong together only as one
attempt set them aside. When a file is missing, `keep` therefore lists every
folder that holds something, with the time of the attempt and its files, and
offers no command that brings single files back. To have one of them back, stop
the server, and run `set-aside` first if `keep` names files in `home` that are in
its place. Then move everything in that one folder to the same place in `home`, and
run `keep`. Never combine files from two folders: SQLite then shows older data or
loses newer writes. `keep`, `restore` and `set-aside` refuse when they can see
that this happened, which they can only while the files still have a name in
their folders too. They cannot recognize files that were moved from two folders.

When only `settings.json` or `keybindings.json` is missing, `restore` and `keep`
can both refuse, because a server has used the data since. Putting that file back
by hand and running `keep` ends it. A new file is enough: `{}` for
`settings.json`, `[]` for `keybindings.json`. The server then uses its defaults.

Without a complete backup, `set-aside` moves only databases the plan does not
list. It then refuses to move a `-wal`, `-shm` or `-journal` of a database the
plan lists: that file holds part of the database, and only the release that wrote
it can finish that write.

A missing or damaged journal is described from the ownership files, which say
whether this plan still holds the server, since when, and whether a `restore` was
under way. `rollback` and `reconcile` then go on with the same checks as before; a
damaged journal is kept as `journal.json.damaged-*`. A damaged ownership file is
kept the same way, and a plan that has already stopped the server goes on. A plan
that has not cannot tell whether another swap holds the server, so it refuses and
names the file. Without a complete backup
nothing shows how the previous server left its data any more, so `rollback` starts
nothing and names both choices. `resume` refuses, because the step it stopped at is
no longer known.

Backups are retained; this CLI has no cleanup or delete command.

## Package and check

Run the focused package tests serially:

```sh
node --test --test-concurrency=1 apps/server-swap-cli/*.test.cjs
```

Build on the target OS/architecture using Node 26.15.1 or newer. The single
executable embeds the building runtime, so the build rejects Node 26 releases
before 26.15.1, which CVE-2026-143945 affects, and any version it cannot parse:

```sh
node apps/server-swap-cli/build.cjs /absolute/new-artifacts/server-swap
```

The build uses Node SEA and ad hoc signs the macOS arm64 artifact. Build-only
esbuild 0.28.2 compiles the HostProcess bridge and its complete shared/Effect
dependency graph into one factory inside the existing CommonJS loader. Only
Node builtins may remain external; sidecar outputs and unresolved dependencies
fail packaging. The resulting single executable needs no external Node,
node_modules, source checkout or bridge sidecar. Existing output is never
overwritten. Build natively for Linux x86_64 and macOS arm64.

Linux arm64 source remains available. A Node SEA regression introduced in
26.9.0 affects kernels with 16 KiB or 64 KiB pages, depending on the Node version
([Node issue 67048](https://github.com/nodejs/node/issues/67048)). Node 26.8.2
predates the reported regression but is below the 26.15.1 build floor; this
package has not qualified Linux arm64.
The application server archive's Linux arm64 page check does not cover it. Packaging
and synthetic manager tests are distinct from live fleet qualification and
exact-version data compatibility evidence.
