# Server updates

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime
selected by systemd, launchd, or Task Scheduler. It is the only runtime writer of durable service
state. Server children request updates over inherited IPC; they never rewrite
their service definition or select their own replacement. Local service commands
may replace the launcher and state, optionally deferring the restart. Foreground
CLI processes do not self-update.

The [host and system adoption receipts](../operations/persistent-hosts.md) retain
the launcher and child identity observed during adoption. A later qualified update
can leave those versions, PIDs and capability observations historical. The system
adoption receipt still identifies the unit it owns. To check the running build,
compare the effective service definition and the durable active selection with a
fresh server identity and a capability receipt bound to the current child PID.

Both writers serialize state and unit writes through
[file leases](../../apps/server/src/cloud/serviceSelectionLock.ts). The installer
takes the state lease before the unit lease; the launcher never holds both, so a
unit failure cannot block a durable commit. Manager stop/start commands run outside
both leases, since stopping a launcher that waits on a lease would deadlock. A
running launcher refuses further updates once a local command changes its selection.
A protocol-3 launcher takes no lease, so a local command can still race its updates.

Jones update checks require a qualified runtime receipt. Download additionally
requires a managed launcher advertising qualified staging and its current version;
having a receipt or a systemd/launchd unit alone is insufficient. Install requires
qualified activation support, a matching environment identity, and reconciled staging.

Exact-version installs keep restarts independent of npm cache eviction or a moving
release tag. Installation and preflight happen in staging before publishing an
immutable runtime. Preflight checks the launcher protocol because a target that
needs new rollback guarantees cannot safely run under an older launcher. A remote
update replaces only the child, so upgrading the launcher requires a local service
update with a restart. Every installed launcher is therefore one protocol behind
after a bump, and a target that refuses the previous protocol stops remote updates
for every existing service. Refuse it only when the child cannot work under it.
Protocol 4 changed the launcher alone, so its runtime still runs under protocol 3.
The server names its launcher's protocol to preflight, not its own, since the two differ
after the first such update.

A client can stage the target early with `stageOnly`, which installs and preflights the
runtime and restarts nothing. "Update everything" does this while provider installs run,
because a restart would kill them. A server without the `serverUpdateStaging` capability
ignores the flag and runs the whole update, so send it only to a server that advertises it.

After a commit or rollback the launcher points the unit at the selected runtime and
reloads the manager, so the next service start runs that version's launcher; the
protocol check is what makes that safe. Each start after a finished update retries this, because
a previous reload may have failed, and leaves a unit naming a newer runtime or another
T3 home alone. A protocol-3 launcher does none of this: its unit keeps naming the
runtime that installed it. Until a deferred local upgrade restarts, systemd (before
daemon-reload) and launchd (before bootstrap) can respawn the old launcher, which
rejects the state the new installer wrote.

On macOS the launch agent runs a copy of `t3` in `runtime/service-launcher`, so its program
path never changes. A Jones Mac runtime's `t3` is a script that opens `Jones Code.app` in its
own folder, so [linkLauncherApp](../../apps/server/src/jones/cloud/launcherPointer.ts) links the
active runtime's app beside the copy. Without the link, the next login cannot start the service.
The 0.1.17 launcher does not add it and keeps running after updates, so each managed server
adds it at startup too.

Task Scheduler tracks only the console host it started, not the launcher. `schtasks /End`
kills that host and nothing else; the launcher takes its closed console as SIGTERM. The task
reads as stopped at once, and `/Run` then starts a second launcher beside the first, so a
Windows launcher holds a lock file for as long as it runs. A replacement waits for that lock,
and the CLI treats its release as the stop having finished.

Task Scheduler also runs its own copy of the task, and registering one enables it. So every
write of the task file registers it, including an install that defers its restart. The CLI
disables the task under the unit lease, and a registration under that lease keeps a disabled
task disabled, so the repeating trigger cannot restart a service the CLI is holding stopped.

## Commit boundary

The launcher durably records the pending update before acknowledging it, then
stops the old child and starts the target as a trial. Service-state writes use
same-directory replacement with file and directory fsync. Invalid state stops
startup rather than guessing which runtime to boot.

The trial must finish migrations, acquire dependencies, bind HTTP, and park every
long-running root at the activation gate before reporting `prepared`. The launcher
then commits the target version durably and replies `committed`. Only then may the
child release its gates, accept commands, and publish ready. Keep fallible startup
acquisitions before this boundary. A listener alone does not prove the runtime is
ready to commit.

A failed or timed-out trial returns to the old version. After commit, the target
is authoritative and the service manager's ordinary restart policy applies.

The retained migration plan lists the upstream and Jones migrations that were
pending when preflight checked the selected target. Committed and rolled-back
records can both carry nonzero counts. The counts describe the attempted build
at preflight time. Check the live database's migration ledgers for current state.

The qualified trial's startup receipt keeps `resumeHeld: true` as evidence that
the child was parked when it reported `prepared`. The launcher records the
committed selection before sending the bound `committed` grant over IPC. Use
the child's matching `resume-dispatched.json` reservation as evidence that it
accepted the grant, and the ready signal for the current runtime's readiness.
The reservation records a dispatch claim. Individual resumptions have their own
outcomes.

The prepared deadline is long because migrations can scale with the database
and block the trial's main thread, so it cannot report progress. A missed
deadline restores the snapshot, and the retry pays the same cost again. A
crashed trial is caught when it exits; the deadline bounds only a stuck one.
Client update waits must outlast the deadline, or a slow update shows as failed.

## Database rollback

Before stopping the old child, the launcher refuses an update whose snapshot will
not fit on disk, so a full disk does not cause an outage. After the captured old child exits, the launcher holds the same exclusive transaction
on `userdata/server-owner.sqlite` that servers hold for their lifetime. A busy
lock, or a known live legacy owner, refuses recovery before changing state. The
launcher snapshots SQLite's main file, WAL, and shared-memory file, plus the five
startup identity/settings files. It releases ownership before spawning the trial.
This makes trial migrations reversible without down migrations. The snapshot is made once per update and survives launcher restarts;
replacing it during a retry could capture changes from the failed trial.

Rollback awaits the captured trial's exit and acquires state ownership before
restoring. A durable restore marker makes an interrupted restore finish before
either version boots. After durable commit and its IPC acknowledgement, or after
restoration and the terminal rollback state are durable, the launcher removes that
attempt's exact recovery payload files, keeping every directory, restore journal,
receipt and unknown entry. Cleanup failures preserve the durable result. Before
the next qualified Install's capacity checks, the launcher retries only the
immediately previous committed or rolled-back generation. An unsafe binding,
file identity or incomplete restore journal refuses that Install while the current
server remains active. Completed rollback journals remain valid after live WAL
or settings files rotate. Startup does not clean terminal qualified generations,
and older retained snapshots remain operator-owned.

An uncertain pointer write, failed restore or failed terminal write preserves
recovery bytes. Failed generations are never retried; the sole qualified failure
cleanup is an accepted-phase launcher restart, before the candidate could run,
with no restore evidence. State-ownership and post-restore failures stay held.
The shared ownership file is never unlinked.
Attachments and other files outside SQLite and the paired startup files are outside
this rollback boundary. Qualified at-most-once resume reservations remain at
`runtime/db-backup/<update-id>/resume-dispatched.json`. Keeping that directory lets
existing candidates reserve resume after commit; the guard still blocks replay
after recovery payload cleanup. Launcher, qualified-update and startup-gate protocols remain 4, 1 and 1.

Recovery policy is negotiated independently of staging and operation support.
The target measures its own database, WAL, SHM and required startup settings,
with distinct copy and strict-clone capacity budgets. A short-lived preflight
binds the environment, installed source, current version and staged handle;
capacity is a snapshot, not a reservation. Both the install adapter and native
launcher/helper revalidate before handoff. Clone proof must come from the native
primitive on the target volume, never from APFS naming or `cp -c` success. A
`clone-required` request cannot fall back to copying if that proof or syscall
later fails. First installation with no existing state claims no backup. The
requested policy remains separate from the method observed in the bound recovery
receipt; neither the policy nor a platform label proves that a clone occurred.

## Client acknowledgement

An accepted update is still pending. Clients correlate the launcher's update ID
with the ready event after reconnecting, then check the outcome and target version.
A reconnect alone cannot distinguish successful replacement from rollback. Older
servers without an update ID retain version-only correlation.

Fleet installs use a caller-supplied UUID and an exact source selection. A launcher
must advertise `updateOperationsProtocol: 1` before accepting that ID. It durably
reserves the ID with the staged handle, source pair, environment, database, and
version pair before acknowledging native acceptance. Repeating the same binding
reads its retained operation; reusing the ID for another binding is rejected.
The launcher archives a terminal receipt before a later operation replaces its
service-state entry. These Jones receipts live under `runtime/jones-update-operations`,
outside the database rollback pair.

An absent reservation and absent matching service state permit submission with the
same ID. Only the request that reserved an operation can accept it, and the launcher
runs requests one at a time, so a reservation that service state does not name and
that has no outcome belongs to a request that ended, or a launcher that is gone,
without accepting it. The launcher records such an operation as `rejected`: before
it answers the refusing request, before another request or stage retirement, and at
startup. A rejected operation never starts and does not block the next one. Receipts
are published whole, through an exclusive hard link from a temporary file. A failed
outcome without a valid no-effect settlement blocks further replacement. A
malformed or unreadable receipt store also refuses replacement. The launcher validates
the complete retained operation history with bounded per-entry memory rather than
limiting the number of terminal receipts.
Readback of an operation and observation of the currently installed source are
separate checks.

A timeout or missing reply proves nothing about a handoff: the launcher can still
be finishing the reservation's durability writes when the server stops waiting.
After a failed handoff the server therefore asks the launcher. A launcher that
advertises `updateOutcomeProtocol: 1` answers `reconcile-update` in IPC order, after
every earlier request from that server, so an operation it never reserved can no
longer be accepted by any of them. It answers `accepted` when its state names the
operation or holds its terminal outcome, `rejected` for a recorded or newly
recorded rejection or an unreserved operation, and `unknown` otherwise. The server
asks again on `unknown`, backing off to every 30 seconds, until the process exits.
Under an older launcher only acceptance or a refusal it sent can be proven, so an
unanswered handoff stays held until the process exits. A proven rejection clears
the attempt's continuation markers and allows another Install.

Desktop updates have a separate two-phase handoff because installing the app stops
its bundled backend. Preparation returns a token while the connection is alive;
the client commits that token only after receiving it. Otherwise backend shutdown
could lose the only successful RPC result. The client must then observe the
prepared version after reconnecting. If installation fails, desktop restarts the
stopped backends and replays the failure for the same token.

## Settling failed attempts

A failed attempt remains failed. A digest-bound `launcher-recorded` or
`legacy-reconciled` no-effect settlement can permit a **new** attempt; it never
reuses the old ID or rewrites its outcome. Settlement and bounded, redacted cause
evidence live beside the [operation ledger](../../apps/server/src/jones/updates/launcherOperation.ts),
so older receipt readers and historical `reconciliation.state` retain their
meaning. A rolled-back trial and an unknown handoff are not no-effect evidence.

A trial child that another server's ownership refuses (`state-dir-owned`, exit 78)
exits before it opens any state, so it is a pre-trial failure too. The launcher
records the attempt as failed, writes an `ownership` cause, keeps the snapshot,
and resumes the previous server once the other owner leaves; it never restores.
Reconcile settles it by the evidence rules below, and refuses while the snapshot
directory holds a trial, retained-state, trial-end or restore marker. The receipt
keeps the `launcher-restarted` evidence schema, so the cause names the refusal.
`intervening-writer` is not settleable: another writer's state stays held.

For a proved pre-trial failure, launcher recovery records the failed outcome,
removes only its owned pre-trial recovery payload, publishes settlement, then
records native failure. Interrupted recovery repeats these steps idempotently
under the same ownership checks. Restore evidence or uncertain state keeps the
attempt held; settlement is not a shortcut around rollback.

The client offers **Reconcile** only for an unsettled attempt with an ID and a
launcher advertising `updateSettlementProtocol: 1`. The
[reconciliation endpoint](../../apps/server/src/jones/updates/http.ts),
`/api/jones-updates/reconcile`, requires `orchestration:operate`; its typed refusals distinguish missing records,
changed active state, trial or restore evidence, and failure to save settlement.
Without launcher support, the client recommends a launcher refresh rather than
performing one. Retired attempts use the separate operator-only
`/api/jones-updates/record-retired` endpoint requiring `environment:maintain`, not the normal UI. Its
`retired-exception` tombstone binds the retained retirement evidence and reserves
the old ID permanently. Readback preserves the retired operation's accepted-failure
identity after the current update changes, without authorizing a retry. Deleting a
receipt would destroy that replay protection.

## Admission fence

A process that hands off to an update must not start provider work that the
stopped process then loses. The event sink checks the
[fence](../../apps/server/src/jones/updates/UpdateAdmissionFence.ts) inside the
transaction that records a process-bound effect, or a run that prepares a
workspace, so every origin passes it; an open fence reads one reference and never
waits. An installation raises it just before its final quiet check, which runs on
the SQLite writer: a transaction admitted before the fence rose holds the writer,
so the check sees its work. Until the launcher accepts, new work withdraws an
automatic activation and leaves its stage ready; a manual Install refuses it
instead. From the handoff on, new work is refused with a message to send it again,
and nothing is recorded, so the same command id is accepted later. A failure or
cancellation before the handoff, or a refusal the launcher sent, reopens admission
and restarts the queued runs it held. After any other failed or cancelled handoff,
admission stays closed until the launcher proves the outcome: rejection reopens it,
and acceptance keeps it closed until the process exits.

A scheduled task's message is held rather than refused, because the scheduler
records any dispatch failure as a failed run and drops an accepted webhook delivery
with it. A held dispatch records nothing, and stays held while a handoff's outcome is
unknown. It continues under its command id when admission reopens, and the restart
after an accepted handoff interrupts it from outside, which leaves the delivery's
pending record for the next server.

## Following hosts

An enrolled service host follows the laptop's committed source. The renderer
relays the repository, commit and tree only from native committed publication;
the host verifies the tree against the repository's commit. Its report is bound
to the enrollment ID under `runtime/jones-fleet`, so re-enrollment discards it
and an ordinary follower can finish while the laptop sleeps. Missing tree or
native commit evidence holds publication. `JonesUpdater` enforces the follower
ceiling behind HTTP check, download, exact download, Install, fleet staging and
activation; hiding a button is not the control. A host ahead of the laptop holds
rather than downgrading.

The host retires an unrelated unaccepted stage before preparing the committed
source. Each retirement adds a permanent launcher revocation receipt; validating
that history uses bounded per-entry memory but still visits the retained history.
Both the campaign driver and native fleet store now require a committed Laptop
campaign with its committed generation before staging **or** activation, including
on non-followers. A prepared campaign is insufficient. Install plans additionally
require the native health proof described below before any selected host download.

Laptop rollout targets are excluded from legacy campaigns and leader publication
by durable native dispositions, retained after Done and restart. Enrollment is unchanged.
Before a selected enrolled host downloads, a target-owned, enrollment-bound
manual-review directive must be confirmed. Legacy leader writes preserve it;
it suppresses ordinary following of the leader at issue and of the plan target.
A later different published leader source restores ordinary following. An
unselected enrolled host is not implicitly a plan member. Builds outside a plan
retain the ordinary follower path.

The retained directive's target and issue time describe the manual review that
was requested. The last enrolled Laptop publication has its own source and
publication time, which can advance while the directive is retained. The host's
policy uses the leader recorded at issue. The status payload exposes the directive
target and time alongside the last reported publication.

A server-only plan for the verified running Laptop generation adds no disposition
for that source. It holds publication and legacy campaign dispatch for its
selected hosts and hosts with outstanding recovery. The renderer must opt into
honoring those holds. Older renderers receive a withheld publication result
while a hold applies. Existing Laptop rollout dispositions still govern their
sources.

A Laptop that a manual install activated publishes only with ordinary-recovery
proof: its exact launched receipt, the live desktop owner and the same ready
backend run. When that proof is missing, Laptop evidence carries
`ordinaryRecoveryUnproved`, a bounded code naming the first failed check, and an
`unproved` withheld publication message repeats it. The code is diagnostic only
and grants no proof.

Ordinary automatic activation waits for 10 minutes without client input, at least
15 minutes since the previous automatic activation, and no work a restart would
cut. Its time is recorded before dispatch and its final check runs under the
admission fence. A message-answerable request survives restart; a live or
non-resumable approval holds activation until its provider adapter can establish
that it rebinds to the resumed session. These automatic rules do not authorize a
plan-target Install, which is separately reviewed.

## Unattended overnight installs

Off by default. The [server setting](../../packages/contracts/src/jones/unattendedUpdates.ts)
`unattendedUpdates` holds a window and an explicit time zone, because a server's own
clock is often UTC. Each host judges only its own setting, window and work. The
[rules](../../apps/server/src/jones/unattendedUpdates/policy.ts) are pure; change their
values there.

A following host keeps its ordinary rule. Its overnight rules apply only while its own
window is open and can only add a way to start, so clients and laptops that predate the
setting see the blocker kinds they already decode.

Work is counted in agents: runs, queued runs and native subagents. A tool call inside a
running turn belongs to its agent and does not block. Restart continuation resumes the
same native conversation and ignores such calls itself; blocking on them would rule out
almost every running agent. The call's process and output are lost, so the resumed agent
has to check what took effect. Terminals, native background tasks and subagents, live
approvals, provider requests in flight and any run continuation would not resume still
block. A queued run blocks on a laptop, whose restart leaves the queue held, and not on a
host, whose planned update carries it over.

Only the server a desktop app hosts starts a laptop install. It uses the ordinary check,
download and install, and creates no install plan: a plan would withhold the publication
that followers wait for. An install someone confirms still runs without the admission
fence. An unattended one raises the fence, checks the rules again under it, and withdraws
if work arrived. The fence stays closed until the desktop restarts or reports a failure.

The desktop holds the commit to
[its own guards](../../apps/desktop/src/jones/unattendedInstall/guards.ts): AC power, fully
awake, an unlocked login keychain, no open plan, an admissible recovery preflight, and one
Developer ID bundle ID and Team on both builds. An answer it cannot get counts as a
refusal. Ad-hoc builds never pass, because each has a new identity and macOS would ask for
approvals again with nobody there. The keychain check turns interaction off in its own
process first; `security show-keychain-info` can open a dialog, so do not use it here. Nor does it
run `/usr/bin/python3`, a stub that offers to install the developer tools where they are missing.

A build gets one unattended attempt, saved before the commit in
`runtime/jones-unattended` rather than in the database, which a rollback restores.
Withdrawing before the commit does not spend it. The same record keeps the last window's
skip reasons for `t3_install_status`.

A failed build can stay staged, which would hide every newer one. The pass then asks the
desktop to replace it through background preparation's
[recorded replacement](../../apps/desktop/src/jones/updates/backgroundPreparation.ts), on or
off, and sends every attempted source so none is selected again. It replaces only a stage it
selected itself, which the record names. A stage handle identifies a build, not a download, so
the desktop also keeps a build someone discarded and then downloaded again. A claimed install,
an open plan or a refused native discard keeps the stage and becomes the skip reason.

## Mac hosts and the signed build

Main publishes two Mac builds of each commit. `artifact-desktop-mac.yml` is signed ad hoc;
`jones-desktop-signing.yml` is the [production build](../operations/macos-signing.md), signed
with Developer ID and notarized. macOS ties its permissions to the signing identity. An ad-hoc
build has a new identity each time, so its permissions do not carry over; the signed build keeps
one identity. The installed build's receipt names its workflow, and
[that decides](../../apps/server/src/jones/cloud/qualifiedRuntime.ts) what the host takes next:

- An ad-hoc host looks for ad-hoc builds. It takes a signed one only with a one-time approval.
- A signed host looks for signed builds and never takes an ad-hoc one again. Staging, recovery,
  adoption of a launcher and the launcher itself each refuse it. No setting turns this off.

Staging checks the copied app, not only the artifact's claims: bundle identifier, Developer ID
requirement, Team, stapled ticket and Gatekeeper's verdict. The
[check](../../apps/server/src/jones/cloud/macBuild.ts) avoids `xcrun stapler`, because a headless
Mac without developer tools answers it with an install dialog. After staging, the payload hash
protects the verified copy.

A follower compares commits and trees, never workflow runs. The laptop and the host can
therefore run builds of one commit that came from different workflows.

The [approval](../../apps/server/src/jones/cloud/signedMacMove.ts) names one commit, lasts two
hours and belongs to the installed build it was given on. The first install that the launcher
accepts spends it, whatever the outcome, so a failed move cannot repeat itself overnight.

### Rolling back across the move

The first signed install is an ordinary paired update. If its trial fails, the launcher restores
the retained ad-hoc build with its database, the approval is spent, and the host follows ad-hoc
builds as before. Once it commits, later rollbacks return to the previous signed build. Going back
to ad-hoc after that is exceptional recovery by the owner, not an update.

### Moving the launcher

An update replaces the server and repoints the launch agent, but the launcher process keeps
running the code and the app it started with. This matters twice. A launcher from before this
support cannot read a signed build's receipt and refuses it, so the launcher has to restart onto a
newer ad-hoc build **before** the move. After the move it is still the ad-hoc app until it
restarts again. The launcher states what it accepts as `signedMacBuildProtocol` in its capability
receipt, and the approval command refuses without it.

`t3 service restart` manages only the Jones label. `signed-build restart-launcher` restarts
whichever label serves the home, and keeps it. It refuses when the next start would not open the
active build, or when that build fails its signature.

### Supervised move of a service host

Run these on the Mac with its installed `t3`, such as
`"$BASE/runtime/service-launcher/t3" jones host signed-build status --base-dir "$BASE"`.
`status` changes nothing and names the next step. `approve` and `restart-launcher` accept
`--dry-run`. Each restart ends running work on that Mac.

1. Install an ad-hoc build that has these commands, as an ordinary update.
2. Run `restart-launcher`. `status` then shows that the launcher accepts the signed build.
3. Choose a newer main commit whose signed artifact exists. Run
   `approve --source-commit <full SHA>` before the laptop installs that commit. Otherwise a
   follower can download the ad-hoc build of it first, and the move has to wait for a later commit.
4. Install that commit on the laptop if the host follows it. Then check, download and install on
   the host.
5. Confirm with `status` that the server runs the signed build and its signature is valid.
6. Run `restart-launcher` again. `status` then reports the signed build for the launcher too.
7. Grant macOS permissions once more. The new identity does not inherit the old ones.

Stop if `status` reports an invalid signature, a pending update or two launch agents.

## Install plans and durable operations

The [native coordinator](../../apps/desktop/src/jones/installPlan/coordinator.ts)
owns plan persistence, CAS edits, leases, grants and target dispositions. The
renderer relays requests and target evidence; it cannot set a Laptop outcome or
open the gate. Before each grant, native reconciliation must bind the active
resumed transaction to the exact source, tree, artifact, generation and runtime,
with a committed healthy result and no activation block. Source equality,
renderer observations, a descriptor match or an adopted installation do not
establish that proof. The pure shared model validates transitions and projects
status without creating native authority.

A target's [operation ledger](../../apps/server/src/jones/updates/operations/ledger.ts)
records acceptance before effects and retains the original environment, action,
installed-source and plan correlation. A relayed receipt must match that original
intent and the previous receipt's legal transition; it can establish that host's
outcome, never Laptop health. Launcher handoff acceptance, target receipt
completion and a fresh host observation are distinct evidence. Current capability
and freshness govern dispatch even when an older receipt remains visible.

The review binds each auto-install choice to one plan, its selected environments
and the exact build. The server runner still needs an open Laptop gate before
requesting a host install. Laptop has its own capability, `laptopAutoInstall`.
Only the native callback that completed a new plan download can initiate its
automatic install. The coordinator requires the handle created by that operation,
unchanged build and generation, and a fresh admissible clone-or-copy preflight.
It consumes the choice when reserving the install, then checks the reservation
and activation evidence before dispatch. Reopening a journal or finding an
existing stage never starts a Laptop install. Ambiguous results stay held.

An expired grant with no receipt is fenced with the full original start intent.
If never accepted, its tombstone preserves the real action, source and correlation,
has no `acceptedAt`, and authorizes no effect. A fence cannot overwrite an accepted
operation. A timeout, missing receipt, missing payload or absent job does not
prove no effect; unknown and held work stays unresolved until exact native or
target evidence settles it. Refresh now reads evidence and never turns absence
into Retry or completion. Directive expiry likewise requires matching target
proof; it is not a synthetic operation fence.

Stop records a request separately from actual worker closure. The preparation
outcome promise can settle before the captured worker and process group have
joined; release also requires proof that any native effects were cleaned up.
A completed download
can win a late Stop, and an admitted copy without a validated stage remains held.
Completion covers Laptop and every chosen device with no outstanding operation;
staging, supersession, handoff and unknown results do not settle a plan. Dismissing
it retains a read-only last result and the dispositions that prevent legacy work
from restarting the target.

### Read-only diagnostics

Install Status copies the rendered plan view with schema-1 JSON. Keep a focused
Recovery history attempt and its cleanup inspection distinct from the latest
stage summary. Host diagnostics use the same allowlisted receipt and plan
projections through `updates inspect`, the diagnostics HTTP route and
`t3_install_status`. Treat free text as untrusted. Staged handles, recovery
tokens, credentials, signed URLs and raw request or review bodies stay outside
the projection.

Desktop diagnostics use a snapshot request that skips rollout reconciliation.
Older servers supply basic update state over HTTP and fleet evidence from
disk. Read persisted files without taking writer locks. A preparation PID probe
reports process presence at capture time. Cleanup and release continue to use
their existing proof and authorization paths. A linked read is bound to the
exact active link and stays within one hop. Retained evidence carries an
explicit fallback source when live or Desktop state is unavailable.

## Off-process preparation

Download, archive and tree hashes, extraction and candidate validation run in a
[worker](../../apps/server/src/jones/updates/preparation/worker.ts) started from
the server's own build as `__jones-preparation-worker`, which `bin.ts` dispatches
before the CLI loads. Because the worker is the same build, its protocol always
matches its parent's, and it needs no separate packaging. The serving process only
[supervises](../../apps/server/src/jones/updates/preparation/supervisor.ts) it.
Jobs run one at a time: the supervisor queues them, and the worker holds a
per-home lock, so a second server on the same home is refused. The worker runs at
the lowest scheduling priority; that is not a CPU cap.

The parent never trusts the worker's report on its own. It
[rereads](../../apps/server/src/jones/updates/preparation/rebind.ts) the bounded
durable stage receipt, requires it to equal that report, and checks the receipt's
home, database, active runtime and candidate provenance. A matching qualified
verification receipt, metadata fingerprint and ownership binding allow receipt-mode
verification without repeating the full payload hash. A miss or changed fingerprint
requires full verification; a serving caller delegates that work to its same-build
worker. This is not a general cache bypass: staging still detects copy or tamper
changes, and the launcher fully verifies the candidate at activation. Staging
refuses a Linux candidate that cannot answer
`__jones-preparation-worker --protocol`, since an installed host could not prepare
its next update without it. Darwin candidates are never launched while staging, so
only the desktop artifact smoke proves their packaged worker.

Each job lives in `runtime/jones-preparation/jobs/<id>` on the home's own disk.
That directory holds the worker's `TMPDIR` and extraction scratch. The parent
holds a retained `job-owner-<id>.sqlite` lock outside that directory. Cancellation,
a deadline, a missed heartbeat or an output bound requests termination of the
captured worker process group. Outcome and settled/join are separate: leader exit
alone does not release admission. A worker whose parent exits sees end-of-file on
stdin and stops itself.

Parent launch records and worker effect records in `runtime/jones-preparation/lifecycle`
survive scratch deletion and restart. A sweep removes scratch only after positive
process-group and effect-release evidence; a free lock, deleted directory or
removed-job list is not release proof. Unknown exit or mount cleanup retains the
admission hold and defers shared cleanup. Once release is proved, sweep can remove
unpublished Actions attempts and abandoned `.jones-stage-*` runtime copies, keeping
the two newest completed downloads.

A Darwin stage whose DMG detach cannot be proved stays `cleanup-unconfirmed`, and
that hold refuses the download of any build that could recover it.
[Native-effects recovery](../../apps/server/src/jones/updates/preparation/nativeEffectsRecovery.ts)
therefore accepts holds from its own stamped `jonesSource` as well as from listed
earlier sources. A build cannot list its own commit, and same-build acceptance is
sound only because producer and recovery ship together. The
[parity test](../../apps/server/src/jones/cloud/qualifiedDarwinRuntime.test.ts)
must keep driving the producer into the held state that recovery proves. Add a
source to the list only after its producer is shown to meet that contract. An
unstamped build accepts listed sources only.

### Verification cost evidence

[Verification receipts](../../apps/server/src/jones/cloud/qualifiedRuntime.ts)
at `runtime/jones-verification/<version>.json` bind the matching fingerprint and
receipt to staging timing. Timing distinguishes the executing role, file and byte
counts, wall time, process CPU, result and event-loop delay; dedicated workers
report no event-loop delay (`null`). These observations explain where work ran;
they do not establish a fixed speedup or number of saved hashes.

The in-process timing ring holds 32 records. The launcher also emits JSON timing
to stderr and exclusively creates `runtime/jones-update-timing/<operationId>.json`,
retaining the newest 64 files. A timing-write failure must not replace the original
error or turn an already committed update into a failure. These diagnostics do not
change database backup receipts.

## Desktop background preparation

The desktop can prepare its own stage while the user works. The opt-in lives in a
Jones-owned file beside the desktop settings, whose writer drops unknown keys, and
is off by default. Preparation only stages: Install remains a renderer action, so a
background download starts no fleet campaign, and a current plan pins its Laptop
stage against replacement. Durable stopped, interrupted and held target
dispositions prevent automatic restart; an explicit Download clears a stop only
through native admission. A claimed install pins its stage until commit or rollback.
Downloads, startup artifact validation and payload removal run one at a time in a
forked low-priority process group. Main trusts its reply only after binding it to
the on-disk receipts. Niceness lowers scheduling priority; it is
not a CPU cap.

A newer build replaces an unaccepted stage only through the helper's validated
discard. Unlike a host retirement, a desktop discard writes no launcher revocation
receipt. Disk capacity still bounds retained payloads. The replaced
handle is recorded before the discard. After a proven discard, the worker removes
that handle's payload unless any selection, attempt, transaction or retired
preparation names it, and it removes the completion index before the tree. Two
unremoved handles pause replacement with a visible reason while the prepared build
stays installable. Cleanup authority is durably pinned outside the payload tree before
the completion index is removed, so interrupted deletion can resume even after the
inner receipt is gone. This evidence authorizes cleanup only; it cannot make an
unindexed attempt installable. Background cleanup retains its handle until both app
and artifact roots are proved reclaimed or absent. Unknown or conflicting evidence
still holds replacement.

## Progress record and check record

The update state carries an optional `progress` record for the current or last
download or install. The [step catalog](../../apps/server/src/jones/updates/progress.ts)
belongs to the server; clients render `stepIndex` of `stepCount` and the step
labels they receive and never assume a count.

| Kind     | Steps (key, phase)                                                                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| download | `download` (download), `verify-stage` (verify)                                                                                                                                                       |
| install  | `mark-threads` (prep, only when continuing running threads), `verify-runtime`, `startup-readiness`, `capture-continuity` (prep), `launcher-handoff`, `restart` (install), `confirm-restart` (verify) |

Install steps follow the steps the qualified install already reports; `restart`
starts when the launcher accepts the handoff. A finished record has phase `done`
or `failed`; a failure names its step and carries a bounded `error.code` and
message. Checks never change the record.

Each change is written best effort to `runtime/jones-update-progress.json`:
owner-only scratch, fsync, rename, at most 4 KiB. A failed write never fails an
update. On startup the next server reads that record and settles it: an install
record for the launcher's reported operation finishes at `confirm-restart` as
`done`, or `failed` with `rolled-back` or `launcher-failed`. Any other unfinished
record belongs to an exited process and fails as `interrupted`, or as
`outcome-unavailable` after a handoff the launcher reported nothing for.

A finished or replaced record is also archived to
`runtime/jones-update-progress-history.json`, a separate file so startup
settling of the active record and older hosts are unchanged. It keeps the
newest four records by `operationId` within 12 KiB, dropping the oldest and
then step lists, under the same owner-only, no-symlink, atomic-write rules; an
unreadable entry is skipped on its own. The state serves them as optional
`progressHistory`, excluding the active operation, and advertises
`capability.progressHistory: 1`. Clients match an entry to a plan operation by
`operationId`, so a stale or unrelated entry never renders, and a host without
the capability leaves only the ledger's receipt summary for a finished stage.

The record rides the authenticated read-scope long-poll. `reportedAt` is the
host clock when the long-poll answered, so a client can compare it with
`updatedAt` and `stepStartedAt` without trusting its own clock. Older hosts omit
the key and older clients ignore it. An incompatible change uses a new key, not
`schema: 2`.

Each check also records `lastCheck` (`at`, `outcome` of `succeeded` or `failed`,
and a sanitized `reason` for a failure) and logs the failure with its target and
whether a build was staged. A check that throws while a build is staged keeps the
stage and records a `failure` classification; the next successful check clears
it. `stagedAlreadyRunning: true` marks a staged build whose source or tree is the
one already running, so installing it would change nothing.

## Client update uncertainty

Web and mobile controls persist bounded operation bindings before sending an update
mutation. Stop records include the exact Stop ID; only a matching monotone receipt
can settle that request. Unknown legacy results survive client restart, and source
or revision equality cannot clear them. Storage failures and unresolved capacity
limits block new mutations rather than discard pending evidence.

A native handoff additionally binds a client command ID to the canonical request
body digest. Native main reserves that command in the existing plan CAS document
before effects and reports its own result; changed-body replay is refused. A
reservation alone is not completion. Each web review is revoked when its initiating
control changes target, loses permission or unmounts. Legacy staged reviews remain
available through negotiated legacy paths without supplying invented installed
source evidence or weakening native review requirements.

## Desktop activation and startup refusal

Desktop preparation uses an admission handshake after transfer and hashing but
before mount/copy. Main records admission durably before permitting the worker to
continue. Download Stop is limited to transfer and signals only that disposable
captured group, never the app, backend or installer. A result, IPC error or PID
alone does not establish exit. On restart, a validated retained stage or positive
captured-worker absence can reconcile transfer; admitted copy work without a
validated stage remains held even after worker exit. Recovery review is bound to
native target-owned preflight and negotiated helper support before quiescing.
A cold staged Laptop can obtain this bound preflight without creating a plan or
reservation; only a later reviewed start authorizes installation.

The running desktop supplies the warm activation helper. A writable plan
advertises `migrationLimit: 1`. The [CLI and app](../user/updating.md#control-laptop-startup-time)
can set 1–1800 whole seconds for one Laptop attempt. A pre-download CLI
selection binds to the local environment, active generation and exact release
artifact. Plan revision checks protect concurrent edits. Reservation consumes
the choice and forwards `--migration-seconds` privately to `--activate`.
Omission retains 900 seconds and the legacy `--extended-migration` selects 1800. Older installed helpers retain their original deadlines for the update
that replaces them. The recovery journal and receipt formats stay unchanged.

The helper measures elapsed time from candidate launch on a monotonic clock.
It owns a private Unix socket keyed by UID and canonical home, separate from
the desktop socket and recovery inventory. Live extensions and confirmed stops
must name the environment, transaction and random trial binding. The activation
thread deduplicates accepted increments, caps the total at 1800 seconds and
checks for stop and expiry after receipt and writer verification, immediately
before manifest publication. An accepted stop enters the existing guarded
failure path. Missing writer or startup evidence can hold recovery. A queued
request, missing reply or helper exit cannot prove rollback.

Configured SQLite startup records a best-effort forecast in
`runtime/jones-migration-timing.json` before pending migration work and records
actual durations and signed errors as results become known. Retention is eight
runs, up to 512 steps per run and 2 MiB total. Local medians use successful
samples in the same database size band by owner, preview status and migration
ID or explicitly comparable class. The large-database priors for upstream 133
and 134 come from one observed Laptop run. An uncalibrated step on an existing
database is unclassified: the CLI reports its forecast, and its run's total, as
null. The file keeps a numeric placeholder there so older builds can read it. Jones and preview batches mark provisional successes as
rolled back on transaction failure. Interrupted records can remain planned.
The history contains no SQL, paths, payloads or raw errors. These advisory
measurements have no role in readiness, deadline or recovery decisions.

For paired rollback the helper invokes the candidate's packaged server with
`__jones-native-authority-transition` before normal CLI startup. The candidate
verifies its build and the local store identity, fences the store before database
replacement, then advances its generation only with the matching guard. A lost
reply holds recovery for reconciliation.

A helper failure proved to precede state pairing and app swap can return
`rolled-back` with `preEffect` evidence: the original app and state are unchanged.
This is distinct from rollback after a trial. Relaunching the previous app is safe
only after every recorded process is proved exited within the 30-second bound;
otherwise relaunch is skipped. An uncertain exit cannot authorize a second writer.

[Native startup](../../apps/desktop/src/jones/updates/jonesNativeStartup.ts)
checks the [writer fence](../../packages/shared/src/jones/nativeWriterFence.ts)
before opening application state. Refusals carry a code and, when known, a
transaction ID. For an exactly settleable interrupted activation, startup
synchronously materializes the **current app's** embedded helper using its
hash-derived filename, exclusive creation and file/directory durability. It invokes
`--settle-interrupted-activation` once; the helper owns the nonblocking activation
lock and compare-and-swap checks. Only a closed protocol-1 `settled` result permits
one fresh fence check.

This journal-only settlement requires matching manifest and transaction evidence
in intent/preparing/quiescent state, or a matching intent alone, before any state
pairing or app swap. Trial, cold, paired, swapped, blocked, legacy and unknown states
are not eligible. The fence recognizes fewer of these than the helper, for example
not an update that used Clone, so startup also asks the helper once about an
unsettled or unknown transaction that has an ID. If the helper refuses, the
fence's own refusal stands. A claimed preparation without an activation intent is
withdrawn and retired instead, under the owner lease, so not while another desktop
holds it. A valid candidate trial or later paired rollback still follows
its existing path. No automatic broad repair or artifact deletion is implied.

The helper, the app and its server write a record beside its place first and then link
it there, so a record under its own name is always complete. A write that is cut off
leaves `<record>.json.<32 hex>` or `.jones-recovery-probe-*` beside the records. These are
never evidence. The fence passes over them where nothing else is unfinished, and
otherwise asks the helper as described above. The helper deletes them once it holds the
activation lock, except when it only looks (startup inspection, database retirement,
manual settlement, and the install doctor without `--fix`). The app and its server write
without that lock, and write a record again if it was cleared away unfinished. Only the
names in the helper's `UPDATE_RECORDS` count; the fence and the rescue tool list the same
ones. A file with any other name, or a probe folder that holds anything but its own two
files, stays, and is refused as before. The rescue tool clears the same leftovers itself,
because the helper that is installed on the Mac may be older.

A stop just after the link leaves a finished file with two names. The install record, a
finished download and the helper are read where a file with two names is refused, so their
readers first drop the second one. They drop only `<file>.<32 hex>` in the same folder, and
only if it is the same file. Any other second name stays, and the file is refused.

Earlier versions wrote six records of a preparation straight into place, so a full disk
or a power cut could leave one empty. The rescue tool moves such a record aside, puts the
preparation away through the helper and only then deletes it. If the helper refuses, the
record goes back. It does this only while the update has neither an intent nor a journal.
An older version's claim (`preparationClaimProtocol` 2) cannot be withdrawn, so there the
helper's quiescent inspection has to prove that nothing runs any more. If such a claim
was handed over (`prepare-dispatched`, `continuation` or `activation-request`, finished
or not), it stays and the rescue tool stops. The app keeps refusing such a record.

A stop between putting a preparation away and writing its receipt leaves it in
`retired-preparations` without one. The rescue tool finishes the receipt.

If the fence still refuses, startup reports **Jones Code could not start safely**
with the code, optional transaction ID and the
[user recovery reference](../user/updating.md#if-an-update-fails), preserves the
bounded stderr diagnostic and exits with status 1 before opening state, even if
dialog reporting fails.

## Recovering interrupted threads

Restart continuation is an environment-owned preference, on by default. A
`settings.json` that fails to decode turns it off, since the file may hold an
opt-out. The
[v2 recovery service](../../apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts)
requires matching durable run, provider thread, session, and native resume identity.
Queued runs never started, so recovery holds them and continues the run they wait
behind. Ordinary restart recovery leaves those queues held. A settled run qualifies
only when the restart cancels work the agent waits on (a monitor, subagent, or
background task) and its session was live, so stale records from an older crash
never wake it. Its continuation prompt is the note of what will not report back. A
shell alone does not wake a settled run: most are dev servers nobody waits on, so
that note waits for the next user message.

A run is marked running before its provider accepts the prompt, so recovery treats a run
without a provider turn as never started. Recovery keeps or sends a prompt again only with
[retained proof](../../apps/server/src/jones/provider/UnsentStartProof.ts) that no worker
took its start; without it the run is cancelled, so no prompt is sent twice.
With restart continuation on, a proven delegated, agent-sent, or scheduled prompt starts
again under the same run, skipping every thread and Stop that a continuation skips.

A user's prompt starts again only when it is the thread's first message and a planned
shutdown recorded the resend within the last five minutes, at most three times. A crash, an
older quit, a Stop, a follow-up run, or turning continuation off leaves it unsent.

Recovery retires effects tied to the lost process and records continuation intent
in the durable outbox. That intent survives another restart before provider startup.
Continuation effects wait for activation; a slow provider must not delay the server's
readiness or the launcher's commit boundary. Before quitting, the desktop asks its
ready local backends to write the same passive, opted-in continuation markers as
the native installer. Preparing before signalling the backend process group avoids
racing provider exit; the markers remain passive until process-loss recovery.
Graceful shutdown also captures intent before closing providers, then reconciles
after ingestion has stopped so a late completion cannot be overwritten by a stale
cancellation. Older or unavailable backends fall back to that shutdown and startup
recovery. Desktop Quit and updater handoff allow the same server shutdown grace
and await the captured backend exit, including after forced escalation; expiration
of the grace alone does not establish closure. Ordinary restart recovery keeps
queued runs held.

Startup recovery then [closes records left open](../../apps/server/src/jones/orchestration/OrphanedRunRecords.ts)
under work that already ended (a terminal run, or a provider-native subagent's ended
runless root turn), marking provider turns, nodes and their turn items `interrupted`.
Work open by design stays open: queued and held runs, message-capable questions, todo
lists and plans, active subagent rows, and background items. Planned update continuity
treats its receipts like recovery's own.

Shutdown releases captured provider sessions concurrently, retaining the existing
30-second bound for each session scope. The launcher gives the child 75 seconds
for both session and parent-scope cleanup plus reconciliation; generated systemd
and launchd definitions explicitly allow 90 seconds. After timeout escalation the launcher still waits for its captured child to exit
and holds state ownership throughout backup or restore.
These source defaults do not rewrite existing installed service definitions.

The [continuation handler](../../apps/server/src/orchestration-v2/RestartContinuation.ts)
rechecks the preference, provider selection, newer user work, a stop the user requested,
and maintenance turns such as `/compact` before dispatching. Intent and delivery both
refuse a thread that is archived, settled, or still snoozed, a cut turn whose provider
turn already ended, and a run waiting on the user: an approval, question, or secret that was pending,
or that recovery closed on the cut turn. Message-capable questions stay answerable, so
they do not block. New continuation intents persist a cumulative process-loss count;
delivery stops before the fourth crash recovery of an unfinished turn, regardless
of elapsed time. Planned shutdowns and completed turns reset it. A live continuation
retains its preceding intent past outbox retention so cleanup cannot erase the count.
Legacy intents without a count keep the five-minute chain guard. Stable
command and message IDs prevent duplicate submissions after an outbox retry. Codex
resumes without adding provider prompt text only when resuming the original native
thread without an inline handoff or background-work note. A replacement native
thread receives a prompt, including history when native injection is unsupported.
Other adapters receive the continuation message through their normal turn path.

Delegated tasks (`delegate_task` child threads) are reconciled as their own threads,
never as the parent's background work. The orchestrator settles child results and
completion deliveries in a startup pass after reconciliation, because the terminal-run
listener ignores reconciliation's cancellations. A cancelled child whose restart
continuation is still pending in the outbox is not a result yet; the continuation's run
settles it, or the handler settles it when it declines to continue. Schedulers wait for
activation so they cannot start runs that reconciliation would then cancel.

Watchers keep only what is stored. Timer tasks keep their next run: an interval
due during the outage runs once, and a fixed time missed by more than ten minutes
is skipped. Pull request watches keep their cursor on the thread's link, so the
first sweep after startup reports outage changes once. Neither the relay nor a
sender resends a webhook delivery the server acknowledged, so the server
acknowledges one only after its relay claim, its log row and a pending record
commit in one transaction. A failed write answers 503 with nothing claimed, so
a retry runs it. The record stays until the run settles; a run that shutdown
interrupts is not marked failed, and after activation the server runs records
it does not own under the delivery's command id, which keeps a dispatch that
landed from repeating
([recovery](../../apps/server/src/jones/scheduledTasks/webhookRunRecovery.ts)).
Requests that arrive while the server is down are lost unless T3 Connect holds
them or the sender redelivers. Approvals bound to the provider process expire,
and background shells, monitors and agent polling loops end with it.

Qualified planned updates with caller-bound operation support capture eligible queues
and live Work Mode conversations before handoff. Jones migration 106 stores this
eligibility separately from upstream projections. Saved continuation preferences or
the explicit one-install continuation option authorize capture; enrollment does not
change those preferences. Startup verifies the exact native operation outcome and
the actual selected source, environment, home, and database before consuming a
one-shot activation claim. Rollback must prove the restored previous source as well.
A later ordinary restart cannot grant the same captured eligibility again.

A dedicated indexed selector captures queues behind active roots as well as idle
roots; ordinary recovery's idle-only queue selector keeps its existing behavior.
A captured queue is released through the existing deterministic `queue.resume`
command only after its root or exact restart-continuation chain completes
successfully. Its messages, ordering, provider selection, and control receipts must
remain unchanged. Preexisting holds, later Stop or hold commands (including no-op
commands), edits, new user work, approvals, failures, and identity variance keep it
held. Recovery's own accepted `provider-runtime.reconcile` receipt is allowed only
when its internal command identity matches the captured thread, startup or shutdown
trigger, and canonical acceptance timestamp. Every intervening user control receipt
is still checked. The exact checkpoint-completion receipt for a captured root or
its continuation is also allowed; a successful current run is still required.
Existing continuation and queue outbox identities provide retry idempotence.

Work Mode captures only eligible completed roots whose provider conversation was
still live before this update. One cold admission may reopen that same native
conversation at its original due time; it adds no immediate prompt or interval
reset. Current Work Mode and continuation controls are checked again. A failed
native resume or a changed native identity sends no keep-warm prompt and does not
fall back to a fresh conversation. Previously evicted sessions and generic crashes
do not acquire this planned-update permission. Both the capturing runtime and the
runtime performing recovery need this implementation; older installed binaries do
not gain it from source publication alone.
