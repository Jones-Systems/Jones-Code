# Persistent private Jones hosts

This runbook prepares and validates a host-owned Jones service with a persistent
private Tailscale route. Source support does not install or adopt it on any host.
Approve rollout separately for each host, including its service user, absolute
base directory, exact artifact commit/version, loopback and HTTPS ports, state
backup, interruption window, and recovery. Keep upstream T3 units and state
outside that scope.

## Before rollout

Use the [build artifact procedure](./build-artifacts.md) to select a successful
CLI build for the target platform and verify its exact built commit. PR artifacts can contain a
merge-ref commit rather than the PR head. Retain the artifact directory, including
`ARTIFACT.json`, `SOURCE_COMMIT`, `SHA256SUMS`, and the archive. Select the host's
platform and architecture. These unsigned checksums and descriptors are not
independent signatures; choose a source and build run you trust.

Qualified host adoption accepts the main-push Linux CLI and Mac desktop artifacts,
and the manual main Mac CLI artifact. A Mac desktop DMG is inspected and extracted
into the existing headless wrapper; its native execution still requires Mac evidence.
The older private-artifact setup below accepts CLI archives only.

For each host, record these read-only observations before deployment:

- Current Jones/upstream service identities and their base directories; the
  Jones service cannot be reassigned from another base implicitly.
- The intended base's live server and service state, if any. Do not introduce a
  second server against the same base.
- Listener ownership for the chosen loopback port, and the chosen HTTPS port's
  route ownership. Choose a distinct HTTPS port rather than 443; also avoid the
  upstream desktop's Serve port and development sharing ports.
- A bounded `tailscale serve status --json` capture. Source classifier fixtures
  are inferred from Tailscale's ServeConfig shape, so validate the actual shape
  on every host. Keep the capture in the approved operational record; inspect
  only the relevant mapping and do not publish unrelated routing details.
- Linux linger/user-manager availability, or macOS GUI-login and sleep state.

Use the native updater's consistent recovery generation for routine updates, with
state ownership held during its snapshot and restore. Qualified recovery payloads
are removed after a durable commit or rollback, while small
startup and timing receipts, restore journals and directories remain. Before the
next qualified Install's capacity checks, the launcher retries the immediately
previous committed or rolled-back payload; a safety mismatch refuses Install
and keeps the current server active. Failed generations are never retried; only
an accepted-phase launcher restart without restore evidence releases its copy
before trial. Other failures and older snapshots remain held for explicit recovery. Launcher startup does not sweep terminal
backups. Server Installs do not refresh the launcher; this cleanup behavior
requires a launcher version that implements it. Do not add a second full backup or
exhaustive database scan. For initial rollout or operator recovery, include the
chosen recovery method in the approval. Retain the prior compatible binary, its
provenance, host configuration, service definition, and recovery generation.
Preserve the desktop's profile and saved connections. Private-state access is
a separate effect; this runbook grants none.

## Operator effects and approval

| Phase                                 | Effects covered by the per-host approval                                                                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Artifact placement/staging            | Copy the selected artifact to the approved host path; publish a verified runtime under the chosen base.                                                                                                      |
| Setup                                 | Write host config and the Jones user service; enable/start/reconcile it, potentially interrupting current work.                                                                                              |
| Linux linger                          | Permit `--allow-linger-enable` only when enabling persistent user startup is approved. If administrator recovery is needed, obtain explicit sudo coverage before `sudo loginctl enable-linger SERVICE_USER`. |
| Linux Tailscale permission, if needed | If pairing reports `permission-denied`, obtain explicit sudo coverage before `sudo tailscale set --operator=SERVICE_USER`. Source never runs this command automatically.                                     |
| Pairing                               | Create/reuse the persistent Serve mapping and mint a short-lived one-time pairing secret; expose the secret only to the owner.                                                                               |
| Update/recovery                       | Stop/restart service work, change the runtime, and restore approved compatible state when necessary.                                                                                                         |
| Route removal                         | Remove only the exact recorded claim using the guarded Jones command.                                                                                                                                        |
| Mac pre-login startup                 | A separate owner choice; no LaunchDaemon or automatic-login change is part of this setup. Include any credential, keychain/TCC, admin, or sleep-setting effects in its own approval.                         |

Use the normal service user. The explicit, bound legacy adoption below can preserve
a Jones-owned `t3code.service` user unit. Ordinary setup must not modify that unit
or `com.t3tools.t3code.service`, take over upstream state, kill by
process-name pattern, or use raw `tailscale serve ... off` against a Jones route.
Do not pair against that port with a pre-guard binary. Existing upstream binaries
and `dev-share` remain unguarded and can change it; separate ports reduce overlap
but do not establish ownership.

## Stage and set up

Examples below use shell variables only to keep the exact paths and ports
consistent. Set them to the approved host-local values; `JONES_CLI` is the
extracted artifact's `t3`, with its adjacent runtime files intact.

```sh
JONES_BASE="$HOME/.jones-code"
JONES_ARTIFACT=/absolute/path/to/downloaded-artifact
JONES_COMMIT=EXACT_BUILT_COMMIT
JONES_CLI=/absolute/path/to/extracted-artifact/t3
JONES_PORT=47991
JONES_HTTPS_PORT=8443

"$JONES_CLI" jones host stage-runtime --base-dir "$JONES_BASE" \
  --artifact-dir "$JONES_ARTIFACT" --expect-source-commit "$JONES_COMMIT"

"$JONES_CLI" jones host setup --base-dir "$JONES_BASE" --port "$JONES_PORT" \
  --artifact-dir "$JONES_ARTIFACT" --expect-source-commit "$JONES_COMMIT" \
  --tailscale-serve-port "$JONES_HTTPS_PORT" --dry-run
```

Staging checks repository `Jones-Systems/Jones-Code`, the expected source commit,
platform/architecture, archive checksum, and executable version. It records an
extracted-entry checksum for subsequent cached-runtime validation. Existing
version directories without matching provenance are refused and preserved;
removal or replacement needs a separate exact operational decision.

The running setup CLI must match the artifact version because service reconcile
pins that CLI's package version. `stage-runtime` can stage a different version,
but staging alone does not switch the active service. Execute the matching
artifact CLI for setup; do not use an arbitrary source CLI to provision it.

`jones host setup` uses a verified private-artifact cache, including preview
artifacts. It validates the cached executable before service changes and never
downloads a replacement. Ordinary `service install` retains the source-qualified
preview restrictions. A desktop-owned home or a runtime with qualified update
receipts must use its qualified activation procedure; private setup does not
replace those receipts or take over that home.

Review the printed plan. Under the approved rollout, rerun setup without
`--dry-run`. Add `--allow-linger-enable` only with coverage for that effect.
Setup writes the fixed loopback configuration, explicitly disables server-owned
Serve, and starts/reconciles the Jones service. It records the HTTPS port and
prints a pairing command without executing it. Later setup preserves the
recorded HTTPS port when omitted; a first setup otherwise defaults to 443, so
always pass the separate approved port explicitly.

Linux uses `jones-code.service` and needs lingering to start at boot and survive
logout. macOS uses `com.jones-systems.jones-code.service` in the GUI user domain.
`installed-awaiting-gui-login` means installed but not running; validate again
at GUI login. This does not provide pre-login boot execution.

## Adopt a qualified launcher

This source command is a separate, per-host approved operation. It preserves the
selected home (including a Jones-owned `~/.t3`), environment ID, database and active
server version. The launcher artifact can be newer than the active server. It does
not upgrade the database or switch the active server to the launcher version.

Retain each exact Actions ZIP as `github-artifact.zip` beside its extracted
`ARTIFACT.json` and archive. Adoption checks the run ID and attempt, canonical
repository, main source/tree, accepted workflow/event, successful main CI, artifact
name and ZIP digest through read-only `gh api` calls. It compares the metadata
inside the authenticated ZIP with the local metadata, then verifies the archive
hash. A local `.jones-provenance.json` or checksum alone cannot enroll a runtime.
The CLI uses gh's ordinary authentication; it does not read an application token.

```sh
"$JONES_CLI" jones host adopt --base-dir "$JONES_BASE" \
  --active-artifact-dir /approved/current-artifact --active-source-commit CURRENT_SOURCE_SHA \
  --launcher-artifact-dir /approved/launcher-artifact --launcher-source-commit LAUNCHER_SOURCE_SHA \
  --dry-run
```

Dry-run verifies and prints exact paths, artifact generations, service contents,
stop/restart commands and readback effects without creating files. Review that
plan as the host operation envelope before repeating the command without
`--dry-run`. Linux appends `zzzz-jones-qualified-launcher.conf`, preserving the
existing unit and environment. It refuses unowned ExecStart overrides unless
`--supersede-execstart` explicitly authorizes the higher-priority drop-in. It
preserves every existing drop-in and refuses unknown or later-sorting precedence.
Mac replaces only the existing launch agent's ProgramArguments, preserving its
environment and other plist settings.

Both verified runtimes receive qualified receipts. An occupied cache is preserved
and must exactly match the extracted artifact before a receipt is appended. Service
state must already decode and contain no pending update. The closed legacy mode
below handles one explicitly bound task handoff; other unknown schemas are refused. A
`jones-host-adoption.json` receipt records pending intent before runtime or service
changes. If any effect or final readback is uncertain, it remains pending and
blocks a blind retry. Inspect and reconcile the exact failed effect under the
operational approval; the command neither deletes nor rolls back native state.

Success requires the restarted service's observed launcher, retained server version
and environment ID, plus `runtime/jones-update-capability.json` bound to the new
server PID with `qualifiedLauncher` and `capability.install` both true. No token
store is accessed for that readback. Source tests use synthetic state and command
adapters; they do not prove an installed host's adoption.

### Refresh an old launcher

Server updates never replace the launcher. When the running one is too old to undo an
update safely, **Install** refuses, names its version and changes nothing. A version it
cannot identify is refused too. Refresh only the launcher, keep the server version and
database, then choose **Install** again. How depends on the service:

- `jones-code.service` (systemd user unit) or `com.jones-systems.jones-code.service`
  (launchd): run `jones host adopt` as above, with the refused build as the launcher
  artifact and the installed build as the active artifact.
- A Mac that kept `com.t3tools.t3code.service`: if only the running launcher is older than the
  installed build, run `jones host signed-build restart-launcher`, which
  [restarts that label](../internals/server-updates.md#moving-the-launcher). To use a launcher
  newer than the installed build, follow the next item.
- A system unit with a `runtime/jones-system-adoption.json` receipt, or that Mac: no command
  does this, because adoption refuses a second time. It is a separately approved change to the service definition.
  Keep the old definition for undo, stop the service, change only the launcher's version
  in its program path, and start it again.

Then check that `runtime/jones-launcher-capability.json` has the new `launcherVersion`,
and that its `launcherPid` is the service's running process. `t3 update` refuses Jones
builds. `t3 service install` can add a second service beside one with another name.

### Exact pre-publisher private setup compatibility

Ordinary adoption has one closed exception for the authenticated Linux x64 artifact
at source `d3e6f8e843a0477542380a4ec0d9ae02a1084053`, tree
`250db17dd136cef960e9bb8e054acadb41fba03d`. It requires
`--accept-unattested-child-capability` during the reviewed dry-run and apply.
Other sources, trees and platforms retain the ordinary child capability requirement.
A version string alone never selects this exception.

Run both the old matching artifact's genuine private setup and the qualified
adoption commands with `umask 0077`. Payload qualification compares executable
permission bits, so both extractions must use the same mask. Adoption requires an
owner-only `.jones-provenance.json` and checks its actual metadata. It authenticates
all nine provenance fields against
the Actions artifact and executable bytes, and requires the exact old root layout.
The native pending receipt records the file's exact preimage and a new exclusive
evidence archive under `runtime/jones-adoption`, outside the selected version root.
After comparing the occupied payload with the authenticated archive, adoption
preserves provenance with a same-filesystem rename into the owned 0700 archive,
syncs both directories, and checks the preserved bytes and inode before adding the
canonical qualified receipt. It rechecks layout, evidence and running child identity
before stopping. Unexpected entries, metadata, changed evidence or an occupied
archive fail closed. No database content is hashed, copied or migrated by this step.

The old startup preflight proves protocol and version compatibility only. The
explicit layout check precedes effects and stop; real runtime readiness is observed
after restart. Success requires the actual launcher receipt bound to its live PID,
new child PID and both artifact versions. Any child capability receipt on this
pre-publisher path blocks completion. The adoption receipt reports
`attestation:"launcher-only"`, `attestationBasis:"pre-publisher-child"` and an
unattested child capability, never `capability.install:true`. The normal API update
gate remains independent.

`jones host status` may print private provenance as `unverified` after the archive
move. That display does not authenticate qualified adoption. Use the qualified
runtime receipt, preserved archive, and native launcher/runtime readback as evidence.
An interrupted move leaves the pending receipt and available evidence intact and
blocks replay. Reconciliation or any manual restoration needs a separate exact
approval; adoption never deletes evidence or restores it automatically.

### Bound legacy direct-serve bootstrap

For a Jones-owned Linux user unit running `t3 serve` directly, the additional mode
accepts only `jones.task-tunnel-handoff/1` with the exact seven fields, the retained
tunnel purpose, `nativeProtocol3State:false`, matching top-level and update
operation IDs, and task `update.status:"pending"`. That marker is distinct from a
native pending update. Bind its exact SHA-256 and operation ID, the original unit
SHA-256, and the task-owned drop-in 50 SHA-256. Genuine native pending updates,
unknown fields, staged selections, interrupted restores and native authority
state block bootstrap. The empty, owner-owned 0700 authority directory created by
ordinary server startup is preserved; other contents, permissions or ownership
require reconciliation. The separate `runtime/native-store-authority` path
remains a bootstrap blocker whenever it exists.

```sh
"$JONES_CLI" jones host adopt --base-dir "$JONES_BASE" \
  --active-artifact-dir /approved/current-artifact --active-source-commit CURRENT_SOURCE_SHA \
  --launcher-artifact-dir /approved/launcher-artifact --launcher-source-commit LAUNCHER_SOURCE_SHA \
  --legacy-direct-serve --service-unit t3code.service \
  --service-unit-sha256 APPROVED_UNIT_SHA256 \
  --task-operation-id APPROVED_OPERATION_ID --task-handoff-sha256 APPROVED_HANDOFF_SHA256 \
  --task-dropin 50-jones-code-transition.conf=APPROVED_TASK_DROPIN_SHA256 \
  --preserve-dropin 20-openrouter.conf --preserve-dropin 30-github-cli-path.conf \
  --preserve-dropin 40-agent-mail-token.conf --accept-unattested-child-capability \
  --dry-run
```

Use only the approved host's actual names and hashes. Earlier preserved drop-ins
are observed by metadata without opening credential contents. The task drop-in
parser accepts only its public service directives and maps its explicit loopback
host, port and home into launcher environment values. The effective user fragment,
live direct child PID, executable path, authenticated archive executable bytes,
descriptor environment/version and runtime port must agree. A private provenance
file in the active cache blocks the older PR239 child's qualified layout; adoption
preserves it and refuses instead of deleting it.

After the reviewed dry-run and separate host approval, the applied command records
pending intent, enrolls both runtimes, compares the new launcher's read-only pending
migration IDs, stops the selected user unit, and exclusively archives exact handoff
and task drop-in bytes under `runtime/jones-adoption`. It syncs and reads back those
files before comparing and replacing service state with protocol 4 and the retained
active version. The original unit and all original drop-ins remain intact. Migration
IDs must agree after startup; adoption does not execute migrations or restore state.

The owner-only `runtime/jones-launcher-capability.json` must bind the systemd
MainPID, new child PID, launcher version, retained child version and supported
protocols. With explicit unattested-child acceptance, an absent child capability
receipt permits `attestation:"launcher-only"`; it leaves child Install unattested.
A present stale or invalid child receipt blocks completion. Only a valid child
receipt permits observed `capability.install:true`. Any uncertain effect keeps the
pending adoption receipt and recovery archive and refuses another attempt.

Dry-run prints recovery instructions for separate review: compare the adopted
state and owned launcher drop-in, overwrite only that owned drop-in with the
archived direct-serve ExecStart, compare and restore the archived task state, reload
and restart the same user unit, then verify retained version, home, port and
environment. No recovery is performed automatically. A later launcher-only
continuation must retain the same unit and task preimage bindings and explicit
unattested acceptance, while omitting `--legacy-direct-serve` because service state
is then native.

### Exact system-unit adoption

`jones host adopt-system` adopts one existing system unit that runs the exact
authenticated pre-publisher private setup build directly as its service user.
It keeps the unit's owner, service user, `NoNewPrivileges=yes`, `KillMode`,
slice, resource limits and every existing unit file. It adds only the owned
`zzzz-jones-qualified-launcher.conf` drop-in, which selects a qualified launcher
that supervises the same retained version. It does not move the service to a
user unit, change the database, run migrations or claim child Install. Other
active builds, homes with native service state or an adoption record, and
already-owned drop-ins are refused.

Completed system adoption remains bound by the existing
`runtime/jones-system-adoption.json` receipt. Service status targets its exact
system unit. Install, repair, reinstall, restart and uninstall through the user
service commands refuse with an external administrator prerequisite; they never
create or remove a competing user unit. Routine qualified child updates continue
through the existing launcher without privileged unit writes. A damaged, pending,
partial or contradictory receipt requires reconciliation, not deletion or a
fallback to user-service setup.

The recognized priority policy is the exact unit's `90-jones-priority.conf`, a
root:root regular file with mode `0644` containing exactly `[Service]\nNice=-15\n`.
Adoption validates effective `Nice=-15` when this policy is present; bound service
status requires the policy. Both reject later readable `Nice` directives, extra effective drop-ins from another scope, and any drop-in sorting
after the owned launcher drop-in. This includes a later environment-only file;
its settings need explicit reconciliation before adoption. An older completed
receipt may predate this independently installed priority file. Only that exact,
validated policy can be added without changing the original preimage binding;
every other preimage file must still match. Status checks the owned launcher
file's root ownership, mode and canonical path without reading its protected
contents; the receipt and effective launcher command bind the runtime selection.
It does not rehash a root-only launcher file. An external CLI outside the service
cgroup cannot infer a missing receipt from the unit name alone. Restore a missing
binding through explicit administrator reconciliation rather than using ordinary
user-service setup.

The unit's effective `ExecStart` must run the retained executable as `serve`
with only `--host`, `--port`, `--base-dir` and `--mode`. The one other accepted
form is the historical `start` with those flags, `--mode web`, and
`--no-browser DIR` last, where `DIR` is exactly the unit's effective
`WorkingDirectory`. The dry-run and the worker both refuse any other flag, a
repeated flag, a boolean value instead of DIR after `--no-browser`, and a missing, extra, non-canonical
or different directory. Adoption does not keep running `start`: the launcher
runs the retained version as `serve` from the unchanged `WorkingDirectory`. That
startup is headless and does not bootstrap a project from that directory
automatically. Existing projects and state are not changed, and the plan states
this transition.

Root effects go through the closed worker
[`systemServiceControl.pl`](../../apps/server/src/jones/hostService/systemServiceControl.pl),
installed root-owned at `/usr/local/libexec/jones-code/jones-system-service-control`
with the root-owned policy `/etc/jones-code/system-service.policy`. The policy
fixes the unit, service user, UID, GID, home, slice and retained executable. The
worker accepts only `inspect`, `stop`, `install-launcher`, `start` and
`archive-launcher`, each with the expected unit digest and owned drop-in state.
Its unit digest covers the fragment and every other drop-in by owner, mode and
SHA-256. It reports metadata and digests, never unit contents, Environment values
or a command line. It renders the owned drop-in itself from the policy home, the
launcher version and the host, port and mode of the retained command.
No sudoers rule grants it: the owner authenticates sudo for the session that
runs the apply, and the CLI reaches the worker only with `sudo -n`. Normal
Download and Install never use it.

The dry-run is read-only: it creates no lock, record, scratch, permission change
or cache, and needs no sudo. It prints the plan, its SHA-256, the owned drop-in
text, the observed state of the root bootstrap and the bootstrap manifest.
Installing that bootstrap is a separate, one-time, approved root operation. It
covers the worker bytes from the qualified source, bound by
`SYSTEM_SERVICE_CONTROL_SHA256`, and the rendered policy. Adoption installs
neither and refuses to apply until both are present exactly. Every unit file must be readable by the service user, so that
the dry-run can bind it.

```sh
"$JONES_CLI" jones host adopt-system --base-dir "$JONES_BASE" \
  --system-unit APPROVED_UNIT --port APPROVED_PORT \
  --retained-executable /approved/retained/t3 \
  --active-artifact-dir /approved/current-artifact --active-source-commit CURRENT_SOURCE_SHA \
  --launcher-artifact-dir /approved/launcher-artifact --launcher-source-commit LAUNCHER_SOURCE_SHA \
  --accept-unattested-child-capability --dry-run
```

Apply repeats the command with `--approved-plan-sha256 REVIEWED_PLAN_SHA256`
instead of `--dry-run`, after the owner has authenticated sudo in that terminal.
It derives the plan again and stops unless the digest matches. It then records
each phase in `runtime/jones-system-adoption.json` before acting:

1. Compares the worker's inspection with the plan.
2. Changes an owned 0775 `runtime` directory to 0755 when the plan says so. The
   launcher requires that nothing else can write it; `versions` and the rest of
   the home are unchanged. Every later record carries `runtimeMode`: `applied`
   is `false` before the attempt, missing while the change or its readback is
   unsettled, and `true` once read back on the same directory.
3. Enrolls both authenticated runtimes. The full retained payload must equal the
   extracted archive.
4. Reads the launcher's pending migration IDs without writing them.
5. Rechecks the unit, process birth, executable, cgroup, descriptor, database
   inode and environment.
6. Stops the unit through the worker. Before stopping, the worker refuses a
   unit with a queued job, or whose cgroup it could not read afterwards: a
   path outside the policy slice and unit, no unified cgroup hierarchy, or a
   missing, unreadable or malformed `cgroup.events`. That check shows only
   that the later proof is possible; the running cgroup may still be
   populated. The stop completes only when systemd reports exactly
   `inactive`/`dead` or `failed`/`failed`, with no main process, queued job
   or cgroup, twice with the same state, and the cgroup the unit ran in, with
   every descendant, is unpopulated or gone. A retained server that exits
   with a nonzero status during the stop may leave `failed`/`failed`; that
   state is admitted only with this proof. The worker never resets a failed
   unit or changes its exit-status settings, so systemd's recorded result
   stays until the later start replaces it. Any other state leaves the stop
   `unknown`, and an inspection alone never counts as proof that the unit
   stopped.
7. Acquires the server's lifetime exclusive transaction on
   `userdata/server-owner.sqlite`. A busy lock or a known live legacy owner keeps
   the unit stopped. The lock file is never unlinked.
8. Creates `service-state.json` exclusively with protocol 4 and the retained
   version, then installs the owned drop-in while holding state ownership.
9. Releases state ownership before starting the unit. Each worker operation
   requires the same exact stopped state again, as systemd reports it at
   that moment; installation must read its terminal pair back unchanged after
   the reload. Only the stop examines the cgroup the unit ran in.

The record becomes `applied` only after the launcher and the retained child are
observed under the unit's cgroup, together with the launcher capability receipt,
the same environment, database inode, unit digest and migration IDs. The child is expected to
publish no capability receipt, so the record says `attestation:"launcher-only"`
and `childCapability:"unattested"`. Whether the retained child offers Download
and Install is observed afterwards through its own update capability; a
`bootstrap-required` result is a gap to report, not a reason to retry.

A failure whose effects are all known leaves the record `partial` at its
recorded phase. That does not mean nothing changed: the permission correction
and runtimes enrolled before that phase remain, and a failure while `enrolling`
can leave only some of them. An uncertain permission change, stop, state
creation, launcher installation, start or readback leaves it `unknown`.
Neither is retried, reversed or restarted automatically, and a record of either
kind blocks a second adoption, including one written by an earlier release:
adoption refuses any existing record, and no newer release resumes, rewrites
or clears it. The root worker never writes these records. If state ownership
cannot be acquired after the stop, the unit stays stopped. The retained executable
directory, every original unit file and the database are preserved. Recovery,
including archiving the owned drop-in with `archive-launcher`, needs its own
approved plan.

## Pair and validate

Under the route and pairing approval, compare the recorded HTTPS port and
loopback target with the live Serve configuration. Use the matching Jones CLI.

```sh
"$JONES_CLI" jones host status --base-dir "$JONES_BASE" --json
tailscale serve status --json
```

Proceed only for an [absent or exact mapping](../../packages/tailscale/src/jones/serveOwnership.ts).
Stop on a conflict, unknown ownership or a missing claim. An unreachable URL
or 502 does not release a port. The [pair command](../../apps/server/src/cli/pair.ts)
can reuse an answering URL or [repoint a dead loopback target](../../packages/tailscale/src/tailscale.ts).
It can issue a pairing link before HTTPS answers. Keep the link private.

```sh
"$JONES_CLI" pair --base-dir "$JONES_BASE" --tailscale \
  --tailscale-serve-port "$JONES_HTTPS_PORT"
"$JONES_CLI" jones host status --base-dir "$JONES_BASE" --json
```

Before using the link, validate the runtime, Jones unit, fixed loopback port
and live environment ID in status. Check that the mapping is exact and the
HTTPS descriptor matches that ID. Another writer can race the pairing command.
If the result is uncertain, inspect it before retrying or clearing any route.
The route persists in tailscaled across server restarts and client disconnects.

These checks prove the host side only. For a new pairing, open the link on the
intended desktop, web or mobile client. From the actual laptop,
verify the saved connection reaches that same environment and can submit work.
Then close the laptop connection for the intended interval (for example, four
hours), confirm host work progressed, and reconnect to current state. Record
Linux boot-without-login coverage separately from Mac GUI-login coverage.
Host sleep, logout, reboot, updates, and service restart can still interrupt
provider work. No source test establishes these operational postconditions.

## Replace a persistent macOS host

For an independent environment, use [fresh setup](#stage-and-set-up) with an
empty base and pair it separately. To keep the existing environment, **never
serve both copies, even briefly**. [Clients and peers](../internals/remote.md#identity-is-independent-of-the-route)
can accept either copy with the same ID and valid credentials. Each copy has
its own [database lock](../../apps/server/src/serverOwnership.ts), so writes
diverge. Both [managed tunnels](../../apps/server/src/cloud/ManagedEndpointRuntime.ts)
can also start with the same connector token.

Obtain [approval](#operator-effects-and-approval) for both Macs, the downtime,
private transfer, service and route changes, verification and rollback. Keep
the service and desktop off on the replacement, including at first login after
Migration Assistant. If both copies might already have served at once, isolate
both and reconcile their histories before proceeding.

### Identify the service and the state to move

On the old Mac, run `"$JONES_CLI" jones host status --base-dir "$JONES_BASE" --json`.
Record the live environment ID, version, ports and Serve URL. Check the loaded
job and its `T3CODE_HOME` against the exact base and service user. Keep job
details private. The [Jones label](../../apps/server/src/jones/hostService/identity.ts) is
`com.jones-systems.jones-code.service`. A [previously adopted job](../../apps/server/src/jones/hostService/adoption.ts)
can retain `com.t3tools.t3code.service`. [Host status](../../apps/server/src/jones/hostService/HostService.ts)
checks the Jones label and reports the other plist under `foreignUpstreamUnit`.
Confirm legacy ownership from the adoption record and loaded job. Stop if both
target this base, ownership is unclear, or an update or adoption is unsettled.

Preserve the entire [base](../../apps/server/src/config.ts) in one offline
copy, including the runtime, receipts and configuration. Check that the copy
includes all of the following.

- `userdata/environment-id` and any [recovery file](../../apps/server/src/environment/ServerEnvironment.ts).
- `userdata/statev2.sqlite` with its sidecars, [sessions](../../apps/server/src/persistence/AuthSessions.ts)
  and [outgoing peer records](../../apps/server/src/peer/PeerLinks.ts).
- The private [`userdata/secrets/`](../../apps/server/src/auth/ServerSecretStore.ts)
  directory with [server](../../apps/server/src/auth/SessionStore.ts),
  [MCP OAuth](../../apps/server/src/auth/McpOAuth.ts) and [asset](../../apps/server/src/assets/AssetSigner.ts)
  signing keys, peer tokens, and any [cloud key pair](../../apps/server/src/cloud/environmentKeys.ts)
  and [relay and tunnel credentials](../../apps/server/src/cloud/CloudLink.ts).

Check the [native authority location](../../apps/server/src/environment/nativeStoreAuthorityPersistence.ts)
separately. It defaults to `native-store-authority/` under the base. If
`T3CODE_NATIVE_AUTHORITY_STATE_DIR` points elsewhere, account for that exact
directory in the approved transfer before starting. Never initialize missing
authority to make the copy work.

Do not infer a store from the legacy path
`~/.t3-native-authority/v1/<hash>/native-store-authority-coordinator-v1.sqlite`.
The [earlier writer](https://github.com/Jones-Systems/Jones-Code/blob/1f487224694c106c922a971ea784916a4074f522/apps/server/src/environment/nativeStoreAuthorityPersistence.ts#L62-L80)
used `native-store-authority-v1.json` and a lock. The [later SQLite lock](https://github.com/Jones-Systems/Jones-Code/blob/cb481b9e727d6a4f4595528bcdc758b49d675c84/apps/server/src/environment/nativeStoreAuthorityPersistence.ts#L63-L82)
is `native-store-authority-v1.lock.sqlite`. Neither defines that hash.
Treat missing, inaccessible, symlinked, conflicting or unsupported evidence as
[unknown](https://github.com/Jones-Systems/Jones-Code/issues/973). Leave these
directories untouched until the writer and binding are proved. Age and absence
from a current store list cannot establish that they are unused.

### Cut over once

1. Drain work and pause scheduled starts. Renew inbound links now or after
   cutover. An authenticated call can [extend a session](../../apps/server/src/auth/EnvironmentAuth.ts)
   in the [target database](../../apps/server/src/auth/SessionStore.ts). A renewal
   on the old Mac after the final copy would be lost. Keep clients and peers
   disconnected during the move.
2. On the old Mac as the service user, set `DOMAIN=gui/$(id -u)`, `LABEL` to
   the verified label and `PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"`.
   Run `launchctl disable "$DOMAIN/$LABEL"` then
   [`launchctl bootout --wait "$DOMAIN/$LABEL"`](../../apps/server/src/cloud/bootService.ts).
   Check the [persistent disable](https://keith.github.io/xcode-man-pages/launchctl.1.html)
   with `launchctl print-disabled "$DOMAIN"` and the job's absence with
   `launchctl print "$DOMAIN/$LABEL"`. Verify that the launcher, server,
   listener and managed connector have all stopped. Keep the agent disabled
   and prevent other writers, including desktop and CLI, from reopening the
   base. If any effect is uncertain, stop here.
3. Withdraw the old Serve route using the [guarded removal procedure](#update-and-recovery).
   A host without a [recorded claim](../../apps/server/src/jones/hostService/HostServiceConfig.ts)
   needs a separately approved route handoff for removal and restoration.
   Confirm the old route is gone. Make the final offline transfer to
   the same absolute paths, preserving owners, modes, links and the exact
   [LaunchAgent plist](../../apps/server/src/cloud/bootService.ts) outside the base.
   Keep the original intact for rollback. Verify the copy and compatible
   executable before allowing any startup.
4. On the replacement, set the same variables for its service user and verify
   the GUI domain, label and plist. With no job loaded and the port free, run
   `launchctl enable "$DOMAIN/$LABEL"` then `launchctl bootstrap "$DOMAIN" "$PLIST"`.
   Loading the job can start it immediately. **Do not run `jones host setup`
   or `jones host adopt` on the copied home.** [Setup](../../apps/server/src/jones/hostService/privateRuntime.ts)
   targets a private installation and can refuse qualified homes. [Adoption](../../apps/server/src/jones/hostService/adoption.ts)
   requires a matching live server and its legacy Mac mode rejects a prior receipt.
5. Repeat host status and verify the loaded job, version and port. Read
   `GET /.well-known/t3/environment` on `http://127.0.0.1:$JONES_PORT` and
   require the original `environmentId`. The [machine name](https://tailscale.com/docs/concepts/machine-names)
   and [Serve mapping](https://tailscale.com/docs/features/tailscale-serve)
   belong to Tailscale. Assign the old name only after the old Mac releases
   it, or use the replacement's new name. [Recreate the mapping](#pair-and-validate)
   on the approved HTTPS port under the recorded claim or use the approved
   legacy handoff from step 3. Verify the exact target and require the same
   ID at the Serve URL's descriptor from a client. If the URL changed, update
   [saved routes](../user/remote-access.md#reach-one-machine-several-ways) and
   [peer links](../user/remote-access.md#link-another-environment).
6. Reconnect a saved client and check current state. If configured, verify
   [T3 Connect](../user/t3-connect-troubleshooting.md) through the new tunnel.
   Test each link in its own direction. [Reachable](../../apps/server/src/peer/PeerLinks.ts)
   checks the descriptor only. Confirm an approved authenticated read, such as
   [`t3_project_list`](../../apps/server/src/mcp/toolkits/project/tools.ts) with
   the peer's `environmentId` and `limit: 1`. Resume work only after verification.

### Roll back without splitting state

Keep work paused. Disable and stop the replacement as in steps 2–3, withdraw
its route and verify the connector is down. If the replacement never ran, use
the intact original. Otherwise preserve both copies and reconcile all changes,
including session renewals and revocations. Transfer the approved current
generation back offline with its compatible runtime before restarting. Never
merge database files or silently discard newer writes. If the authoritative
generation is uncertain, keep both stopped. Repeat steps 4–6 on the old Mac
with its original plist and Tailscale name. Reverse any route changes and
verify the descriptors, client and peers with only the old Mac serving.

## Update and recovery

After native updater adoption, use the connected server's Update button. The
launcher retains the prior binary and its consistent recovery generation, tries
a filesystem clone first, and records fallback copy cost. Routine updates trust
upstream migrations; added checks target Jones migrations and their interactions.
No full integrity or historical-content scan is required. Preserve old recovery
generations. Operator setup remains a separate approved recovery or initial-rollout
path using the exact artifact, existing base and ports. Expect interruption.
Jones runtime installation, `t3 update`, and
remote self-update refuse the default upstream origin. An explicitly configured
`T3CODE_RELEASE_BASE_URL` permits checksum-checked network installation without
Jones provenance; prefer local staging. Cached reuse without matching provenance
is refused. A client update offer is not a verified Jones release.
To put the Laptop and these hosts on one build, follow
[update the fleet to one build](./fleet-update.md).

Before a snapshot, restart recovery or rollback, the launcher acquires an
exclusive SQLite transaction on `userdata/server-owner.sqlite`, matching the
server's lifetime ownership. It waits for the captured old or trial child to exit
before acquiring that lock, and releases it before starting the next server.
A busy lock or a known live pre-lock server reports `state-dir-owned`. The
launcher never restores over another owner, and the ownership file is never
unlinked, including after a crash. When the supervised server exits 78 because
another server, typically the desktop app, holds the home, the launcher releases
its serving claim and polls the lock. After two consecutive free probes, about a
minute at the default 30-second interval, it starts the selected server again,
whatever update record is retained. A held `intervening-writer` recovery waits
for the other server the same way and then repeats its read-only compatibility
check before serving. A refused compatibility check still holds; no other record
waits for an operator or a service restart.

If the refused server was an Install's trial child, the launcher records that
attempt as failed with reason `state-dir-owned`, keeps its snapshot, and resumes
the previous server under the same rule; it attempts no rollback, because the
trial never opened any state. Do not retry Install yet: the failed attempt blocks
admission until it is settled with `failed-operation-unsettled`. Once the previous
server is serving, use Reconcile. It settles the attempt as a failure with no
effect, removes the snapshot, and lets the next Install proceed, provided the
snapshot directory holds no trial, retained-state, trial-end or restore marker;
otherwise it refuses and leaves everything in place. An earlier launcher instead
parked indefinitely after exit 78 when its update record was qualified, and
refused to reconcile this reason. Restarting the service starts its server again,
and refreshing the launcher to a version with this recovery makes both automatic.

A compatible launcher lets Download keep its verified payload in private
storage. Each service home can hold two private allocations, typically the
ready build and its incoming replacement. Preparation reserves a slot and
checks disk space before fetching an archive. A replacement keeps the ready
build available while it verifies the incoming build. Cleanup releases a slot
after the worker and its native effects have stopped, the exact allocation is
unreferenced, and its removal is durable. Pending installs or unresolved
cleanup can pause new downloads; installing the ready build frees a slot.
A published candidate whose trial fails keeps counting against the limit while
its selection still names it, and while its version is active or the rollback
target. Otherwise its slot is released once the trial ends. Releasing that slot
frees only the accounting: the failed build stays in the shared version cache.
Only the current version's selection can hold a slot; a selection left by an
earlier version is retired when its stage is removed. A replacement still in
progress holds both of its builds.

Install publishes the selected private payload into the shared version cache
after the launcher durably accepts the exact handle and stops the old server.
An older launcher uses the shared cache and limits new staging allocations
until it can account for earlier ones. Cleanup frees such a slot once its
download has ended, no install is pending, no current selection or replacement
names its version, and its version is not the rollback target; unreadable
evidence keeps it. Shared versions remain available to other installers,
launchers, and rollback. The staging cleanup only removes private update
allocations.

When both slots are taken, the refused download names each build and what
holds it. It suggests installing only when a ready build exists.

### Old installed builds

Every update leaves its build in `runtime/versions`. The launcher checks these
builds when it starts and after each committed update, then writes
`runtime/jones-runtime-retention-plan.json` with the builds nothing uses, their
size, and why every other build stays. Under the default **Install retention**
setting, Propose, it stops there. Review the plan, then set **Settings →
Maintenance → Install retention** to Retire for that computer. The next launcher start or
committed update removes the builds the check lists at that time. Set it back to
Propose to stop. A server update alone does not refresh the launcher, so a host
whose launcher predates this check removes nothing under either setting.

A build stays while it is any of these:

- the running build, the one it replaced, or part of an unsettled update;
- downloaded, reserved or selected for an install by the running or rollback
  build;
- the launcher, its handoff or saved definition, or named by an unfinished host
  setup;
- named by a systemd unit, LaunchAgent, LaunchDaemon, command link or wrapper;
- the program of a running process;
- installed less than a day ago, or not a complete build this user owns.

If any of those cannot be read, every build stays and `unknown` in the plan says
why. The same applies while an update is installing and in a folder the desktop
app manages. The check does not read shell aliases, cron jobs or scripts outside
the usual command folders. Run `t3` through its command link instead of naming a
version there.

Removal moves a build to `runtime/jones-retired-builds`, checks running
processes again, and only then deletes it. A build moved by an interrupted check
goes back at the next check. An interrupted deletion finishes at a later check,
under Retire only. If the plan cannot be saved, for example on a full disk, no
build is moved. Removed builds are not kept elsewhere; downloading the
version again is the way back.

### Publication and Install recovery

Publication waits up to 5 seconds for another updater's runtime lock. If it
still cannot publish, the launcher records the cause and exits. The service
manager restarts it, and restart recovery records the Install as failed with no
effect and starts the previous server, so Install can be retried. The server is
down for that wait plus the restart delay: 5 seconds under systemd or launchd,
and up to 1 minute on Windows. An earlier launcher instead left the old server
running but unable to start work, with the failure recorded as
`stage-promotion-failed`. Once that host's launcher is refreshed to a version
with this recovery, Reconcile settles the record as a failure with no effect,
and Install can proceed. A server update alone does not refresh the launcher.

Install still validates the exact staged source, candidate startup gate, database
migration compatibility and snapshot capacity before accepting or stopping the
active child. Clone is preferred; unsupported cloning falls back to a checked
copy. Recovery restores the database and paired settings before durably recording
the terminal rollback result. A completed attempt's recovery payload and transient migrated
state are then removed. Its directory and small startup/timing receipts remain,
so existing candidates can reserve resume and duplicate dispatch stays blocked.
Cleanup failure keeps the durable outcome and any remaining files; unknown commit
or restore effects preserve recovery bytes.
Older retained snapshots are not removed by this source change.

The server abandons a launcher exchange after 30 seconds. The launcher refuses
an Install with `request-expired` once 25 seconds have passed since the request
arrived; at readiness it rolls back with `prepared-exchange-expired` before
writing the pointer. Captured child termination still escalates from SIGTERM to
SIGKILL after the grace period and waits for exit.

Normal Download and Install require no observer helper, root socket, lease probe,
sudo, password or terminal. This source change does not remove any previously
installed host files or alter running services. Exact system-unit adoption still
uses its approved worker and policy, described
[above](#exact-system-unit-adoption).

Inspect first after an interrupted setup or pairing operation:

```sh
"$JONES_CLI" jones host status --base-dir "$JONES_BASE" --json
tailscale serve status --json
"$JONES_CLI" service status --base-dir "$JONES_BASE"
```

Do not blindly reinstall, uninstall, delete a cache, or retry an uncertain route
write. Reconcile the observed service/config/runtime against the approved plan.
For a known installed service needing repair, use its printed instructions;
rerun the matching artifact CLI's `jones host setup` with the retained base and
ports to repair a private preview service.
`service restart --base-dir "$JONES_BASE"` interrupts work. Only use the verified
matching Jones CLI and include those effects in approval.

A state-compatible rollback needs both the retained prior Jones artifact and the
pre-change state snapshot. Stop the service under the recovery approval with
`service uninstall --base-dir "$JONES_BASE"`, confirm it is stopped, restore the
exact approved state/configuration snapshot, and run the prior artifact's CLI
setup with the retained ports. There is no `setup --allow-downgrade` option.
Do not infer that selecting an older binary alone can roll back migrated state.

For approved route removal, preview and then execute the guarded command:

```sh
"$JONES_CLI" jones host route-remove --base-dir "$JONES_BASE" --dry-run
"$JONES_CLI" jones host route-remove --base-dir "$JONES_BASE"
```

Removal requires the exact recorded HTTPS port and loopback target. It reads
back absence after the effect. A timeout, remaining mapping, conflict, or unknown
readback needs status inspection before any further operation. Service uninstall
leaves the route; route removal leaves the service. Validate each separately.

## SSH fallback limit

SSH persistence still releases only the local forward on disconnect. Its default
server discovery is `~/.t3`, and its Node-free helper download still resolves
upstream `pingdotgg/t3code`. It can install a helper before reusing a host server;
it does not provision a verified Jones runtime or discover the custom base here.
Use direct private pairing for these hosts. Clients and DeviceHub SSH media keep
their existing protocols; this setup adds no new connection type.
