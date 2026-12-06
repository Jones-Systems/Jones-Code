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

The staging script verifies the artifact. It writes the native helper from the
artifact's own source commit and builds the hash-bound plan. It then prints the
helper's inspect and apply commands, but it never runs them. Pass the PID of the
desktop main process and of each backend process. Both run the installed
executable; a backend's command ends with `--bootstrap-fd 3`.

```sh
ps -axo pid,ppid,command | grep -F '/Applications/Jones Code.app/Contents/MacOS/Jones Code'
node scripts/jones/updates/stage-laptop-manual-install.ts \
  --run-id RUN_ID --expect-source SOURCE_SHA --pid MAIN_PID --pid BACKEND_PID
```

Run the script from a checkout that contains the commit. Use `--artifact-dir`
for an artifact you have already downloaded. The plan defaults to
`clone-required` recovery, which suits an APFS Laptop.
`--state-recovery clone-or-copy` allows a full database copy and needs space
for it ([recovery space](../user/updating.md#recovery-space)).

1. Run the printed inspect command. Continue only if it reports
   `"status": "ready"`.
2. Run the printed apply command. It stops the captured processes, keeps
   recovery material, swaps the app and relaunches it. The plan binds the captured
   processes and the active install record. If Jones Code restarts first, run the
   script again.
3. Wait for the backend to start. It answers HTTP 503 `starting` while
   migrations run, which can take several minutes on a large database. Do not
   relaunch it. If it refuses to start, see
   [if Jones Code refuses to start](../user/updating.md#if-jones-code-refuses-to-start).
4. Close any old plan with **I installed manually**
   ([clear an old plan](../user/updating.md#clear-an-old-plan-after-a-manual-install)).
   Then remove the stage directory that the script printed.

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

| Host                                                       | Recovery choice                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| APFS or another clone-capable filesystem, current launcher | `clone-required` (**Clone** in the review). It never falls back to a full copy; if a clone cannot be proved, the review offers only **Stop**.                                                                                                                                              |
| ext4 or another filesystem without clones                  | `clone-or-copy`. The host makes a full copy of the database, so check free space against the database size first.                                                                                                                                                                          |
| Launcher without recovery-policy support                   | Install without choosing a policy. Such a launcher rejects any explicit policy with `recovery-policy-unsupported`. Its own default still clones when it can and otherwise copies. Refresh the launcher ([persistent hosts](./persistent-hosts.md#update-and-recovery)) to gain the choice. |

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
  preparation is proved. Run `inspect-cleanup`. If it reports `eligible`, run
  `recover-cleanup` with the job ID from the same receipt. Keep the hold if it
  reports `unproved`.
- **`recovery-policy-unsupported`** comes from a launcher that cannot bind a
  recovery policy. Retry without a policy, or refresh the launcher first.
- **`follower-policy`** means the target is not the Laptop's published leader
  and no manual-review directive covers it. Select the host in a plan, or wait
  for the Laptop's report to reach the host.
- **HTTP 503 `starting`** during migrations is normal on a large database. Wait
  for it to finish; repeated restarts do not help.
- A held or unknown attempt needs its receipt read before any retry
  ([if an update fails](../user/updating.md#if-an-update-fails)).
