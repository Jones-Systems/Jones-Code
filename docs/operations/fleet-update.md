# Update the fleet to one build

Use this page to put the Laptop desktop app and the service hosts (the Mac Mini
and Linux hosts) on one source commit when **Install status** cannot carry the
rollout by itself. When it works, use
[Install status](../user/updating.md#install-status) instead. It installs the
Laptop first and then each selected host, with a review before every install.
Nothing here grants authority to install: each host install needs the owner's
decision for that host.

## Before you start

1. Choose one source commit whose required CI is green, with a successful
   **Mac Desktop Artifact** run and a successful **Linux CLI artifacts** run.
   Compare hosts by source commit and tree, not by version string, because each
   workflow run stamps its own version
   ([trial build artifacts](./build-artifacts.md)). Desktop artifacts expire
   after 7 days.
2. Read what each host runs now. `GET /.well-known/t3/environment` returns
   `serverVersion` and `jonesSource.sha` and `jonesSource.tree`. On each host,
   `t3 jones updates status --json` adds updater capabilities and recent attempts.
3. Check that the restart is acceptable on each host. An install stops that
   host's server and can interrupt running threads
   ([before you update](../user/updating.md#before-you-update)). Wait for active
   runs to finish, or get the owner's explicit acceptance of the interruption.
4. Update the Laptop first. Enrolled hosts follow the source the Laptop
   publishes, and they refuse other targets with `follower-policy`
   ([following hosts](../internals/server-updates.md#following-hosts)).

## Laptop: manual install

Use this route when Install status cannot install the build. Do not drag a DMG
over the app: the startup fence refuses an unadmitted build
([installed Mac desktop facts](./build-artifacts.md#installed-mac-desktop-facts)).
This section is the canonical manual-install procedure; other pages link here.

The staging script verifies the artifact. It writes the native helper from the
artifact's own source commit and builds the hash-bound plan. It then prints the
helper's inspect and apply commands, but it never runs them. Pass the PID of the
desktop main process and of each backend process. Both run the installed
executable; a backend's command ends with `--bootstrap-fd 3`.

Run the `t3` commands below as the account that runs Jones Code, with a CLI from
the checkout that contains the target commit.

1. **Preflight.** Run `t3 jones install doctor`. Continue only when it exits 0
   (nothing under **Blocks install** or **Could not inspect**), no Jones-owned
   DMG is attached, and there is enough free space for the recovery reserve.
   **Holds cleanup only** means install retention is held: older recovery
   material is kept, but this install is not blocked. Reconcile its reason
   before approving retention cleanup.

   Before a fleet plan, add `--fleet` for a read-only check of every plan
   device and linked follower. Followers reject link credentials on HTTP
   routes, so pass `--fleet-credentials FILE`: an owner-only JSON object that
   maps each follower's environment ID to a token issued there with
   `t3 auth session issue --scopes orchestration:read --ttl 30m --token-only`.
   Without a token, that follower is **Could not inspect**. **DEGRADED** marks a
   follower whose launcher predates `recoveryPolicy: 1`: it installs through
   its legacy recovery fallback and does not block. `--fleet` never changes a
   follower and refuses `--fix`. `--export-fixture PATH` writes a sanitized
   snapshot of the observed host shapes for rehearsal tests.

2. **Stage.** Run the staging script from a checkout that contains the commit.
   Use `--artifact-dir` for an artifact you have already downloaded.

   ```sh
   ps -axo pid,ppid,command | grep -F '/Applications/Jones Code.app/Contents/MacOS/Jones Code'
   node scripts/jones/updates/stage-laptop-manual-install.ts \
     --run-id RUN_ID --expect-source SOURCE_SHA --pid MAIN_PID --pid BACKEND_PID
   ```

   The plan defaults to `clone-required` recovery. On one APFS volume that
   clones the database and settings instead of copying them. Pass
   `--state-recovery clone-or-copy` only when state and the application are on
   different volumes; it allows a full database copy and needs space for it
   ([recovery space](../user/updating.md#recovery-space)).

3. **Install.** Run the printed inspect command and continue only if it reports
   `"status": "ready"`. Then run the printed apply command. It stops the
   captured processes, keeps recovery material, swaps the app and relaunches
   it. The plan binds the captured processes and the active install record. If
   Jones Code restarts first, stage again. Wait for the backend: it answers
   HTTP 503 `starting` while migrations run, which can take several minutes on
   a large database. Do not relaunch it.
4. **On failure, repair before retrying.** Run `t3 jones install doctor --fix`.
   It applies only the proved, ordinary repairs and reports what still needs a
   decision; a held receipt follows the settlement steps below. If Jones Code
   refuses to start, see
   [if Jones Code refuses to start](../user/updating.md#if-jones-code-refuses-to-start).
5. **Close out.** Run `t3 jones install closeout` and continue only when it
   exits 0. Paste its readback (`t3 jones install closeout --json`) into the
   rollout record. Then remove the stage directory that the script printed.

Closeout verifies the running build from the active install record and its
launched manual receipt. When that build is newer than an open Install status
plan's target, it archives the plan as closed after a manual install, keeping
its history and any unresolved host work, and records the build so the Laptop
can publish it to following hosts. The desktop app does the same when it starts
or refreshes Install status, so **I installed manually**
([clear an old plan](../user/updating.md#clear-an-old-plan-after-a-manual-install))
is needed only when the running build is not newer than the plan target.
Closeout shares the desktop app's journal lock, so it is safe while the app is
running or closed, and a second run changes nothing.

Its checklist fails on:

- a running build without a matching launched manual receipt;
- an open plan it could not reconcile, or a build it could not record;
- unresolved recovery rows, listed with plan, host, step and operation ID;
- a Jones-owned DMG still attached;
- less than 10 GiB free in the Jones Code home.

Staging manifests left under `runtime/jones-updates` are reported as warnings;
the desktop app retires them.

A row for a host directive that the host has already fenced or superseded
settles only with that host's proof. Save the `directiveFence` object from the
host's `fenced` or `superseded` fence response as a JSON file, then import it
for the exact plan, environment and directive:

```sh
t3 jones install closeout --import-fence FENCE_JSON \
  --plan-id PLAN_ID --environment-id ENVIRONMENT_ID --directive-id DIRECTIVE_ID
```

The import refuses any proof that does not repeat the plan's recorded directive
request, any directive the Laptop never issued a fence for, and an `applied`
outcome. A refused import writes nothing.

After closeout passes, keep one verified, compatible rollback pair (the previous
app and its state recovery) and any material that an unresolved recovery row
still pins. Older pairs may be removed.

If apply stops with a held receipt before it swaps the app, later manual
installs and in-app updates refuse until the hold is settled. Keep the stage
directory: settlement needs the original plan file. A receipt stopped at
`preparing` made no recovery pair, app copy or swap; one stopped at `paired`
settles only after a staged-app integrity failure. Other holds need manual
reconciliation. Its `diagnostics` name any process and descriptor that blocked
quiescence. Using a helper that contains the settlement for that stage, inspect
first, then settle with the `proofSha256` that inspect returned:

```sh
/usr/bin/python3 -I -B HELPER --manifest ~/.t3/runtime/jones-active-install.json \
  --inspect-manual-settlement TRANSACTION_ID --manual-plan PLAN
/usr/bin/python3 -I -B HELPER --manifest ~/.t3/runtime/jones-active-install.json \
  --settle-manual-install TRANSACTION_ID --manual-plan PLAN --plan-sha256 PROOF_SHA256
```

Settlement keeps the receipt and adds an `aborted-before-swap.json` marker. For
a `preparing` hold it then releases the recorded recovery reserve. The Laptop
app may keep running during this settlement; it only rechecks that the app and
install record are unchanged. Stage the build again before the next apply.

## Service hosts

Use a new Install status plan that selects the hosts, or **Settings →
Connections → Match laptop**, which targets the Laptop's verified running source
([when versions don't match](../user/updating.md#when-versions-dont-match)).
Before a selected enrolled host downloads, the plan confirms a manual-review
directive for it. That directive lets the host take the plan target instead of
following the published leader. Each install still shows its own review.

Choose recovery by filesystem and launcher:

| Host                                                       | Recovery choice                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| APFS or another clone-capable filesystem, current launcher | `clone-required` (**Clone** in the review). It never falls back to a full copy; if a clone cannot be proved, the review offers only **Stop**.                                                                                                                                                                                                         |
| ext4 or another filesystem without clones                  | `clone-or-copy`. The host makes a full copy of the database, so check free space against the database size first.                                                                                                                                                                                                                                     |
| Launcher without recovery-policy support                   | Install without choosing a policy. A reviewed `clone-or-copy` request runs with the launcher's own default, which clones when it can and otherwise copies, and its receipt says so. `clone-required` is refused with `recovery-unsupported`. Refresh the launcher ([persistent hosts](./persistent-hosts.md#update-and-recovery)) to gain the choice. |

The `t3 jones updates` CLI reads status and receipts, and recovers stuck
attempts ([inspect or recover from the command line](../user/updating.md#inspect-or-recover-from-the-command-line)).
It cannot start a download or install, choose a recovery policy, or set a plan
directive. Outside the app, those steps exist only as authenticated HTTP:

- `POST /api/jones-updates/recovery-preflight`
- `POST /api/jones-updates/operations/start`, first with a `download-exact`
  action, then with an `install` action that carries `recovery`
- `POST /api/jones-updates/operations/read`
- `PUT /api/jones-fleet-updates/plan-directive`

The request schemas are in
[`jonesOperations.ts`](../../packages/contracts/src/jones/jonesOperations.ts)
and [`fleetUpdates/http.ts`](../../packages/contracts/src/jones/fleetUpdates/http.ts).

## Verify each host

- `/.well-known/t3/environment` reports the target `jonesSource.sha` and
  `jonesSource.tree`.
- `t3 jones updates operation OPERATION_ID --environment-id ENVIRONMENT_ID --json`
  shows a completed receipt. On the Laptop, the helper's apply result names its
  receipt under `runtime/jones-manual-installs/`.
- Install status, or `t3 jones updates plan status --json`, shows every selected
  host settled.

## Known failure modes

- **`cleanup-unconfirmed`** holds new downloads until cleanup of an earlier
  preparation is proved. Run `inspect-cleanup`. If it reports a mounted disk image,
  use **Inspect cleanup** in Install status, then review and confirm **Recover cleanup**
  to unmount and eject the image. For other eligible results, run `recover-cleanup`
  with the job ID from the same receipt. Keep the hold if inspection reports `unproved`.
- **`recovery-unsupported`** or **`recovery-policy-unsupported`** comes from a
  host that cannot bind a strict `clone-required` recovery. Retry with
  `clone-or-copy` or without a policy, or refresh the launcher first.
- **A follower held by an older plan.** A host running a newer build than its
  manual-review directive's target expires that hold by itself once ancestry
  proves the order, no host work is active, and the Laptop has not reported a
  newer build the host would install. It then waits for the Laptop's next
  report instead of reporting `blocked`. An explicit request for an older build
  is still refused: Jones Code does not downgrade.
- **`follower-policy`** means the target is not the Laptop's published leader
  and no manual-review directive covers it. Select the host in a plan, or wait
  for the Laptop's report to reach the host.
- **HTTP 503 `starting`** during migrations is normal on a large database. Wait
  for it to finish; repeated restarts do not help.
- A held or unknown attempt needs its receipt read before any retry
  ([if an update fails](../user/updating.md#if-an-update-fails)).
