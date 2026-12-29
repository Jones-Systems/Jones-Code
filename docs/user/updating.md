# Updating Jones Code

The app you use and the server running your agents can be on different machines.
When a server is behind your web or desktop app, an update notice appears in the
conversation and **Settings → Connections**. Update the machine named in that
notice.

## Install status

In the desktop app, open **Install status** in the sidebar footer, just above the
machine filters. The update button also opens it while work is in progress.
Use **All** for the overview, or choose a machine to see its steps and actions.
A new plan includes **Laptop** only. Choose **Edit** to include other available
machines, then the small **Done** to apply your selection. Escape or collapsing
the panel discards an unfinished edit. Selection applies to this plan and does
not change host enrollment.

Before **Download on Laptop**, choose **Auto-install all when downloaded** or
turn on auto-install for individual machines, including Laptop. You can also
open **Install options** beside the update button in Settings. Each checkbox
applies to this build and plan only. Leave a machine unchecked to review its
installation manually. Installing on Laptop restarts Jones Code and can
interrupt active work. An **Auto-install** badge beside a machine's name shows
which machines will install by themselves; machines without it wait for you.
Change a machine's choice from its row, its own view or **Edit**, including
machines that are already downloading.

Open **Laptop** to set **Laptop migration limit (seconds)** before downloading
or when reviewing a staged Laptop install, then choose **Save limit** or
**Cancel** for a plan that has started. The limit appears only in Laptop's
view; leaving that view discards an unsaved value. Enter 180 for three minutes. The default is 900
seconds (15 minutes). You can choose any whole number from 1 to 1800.
This covers the new app's entire startup, including migrations and readiness
checks. Very short limits can trigger rollback even when migrations are fast.
The installer finishes as soon as readiness is verified and can fail early
if the new app exits. Estimates never increase the limit automatically.
You can also [set the limit or add time from the CLI](#control-laptop-startup-time).

Laptop installs automatically only when this download created the verified
stage and a fresh recovery check allows a clone or a full copy. If the check
fails, the app was interrupted or the build was already staged, open Laptop
and review the install manually. Other selected machines wait for Laptop to
restart and verify the build. Keep the desktop app running and connected
after restart so the remaining machines can proceed. A machine that needs
attention shows the reason.

Each machine shows one status, such as **Up to date**, **Updated**, **Lagging
behind** or **Needs review**. Operation IDs, codes and exact builds are under the
info button beside a machine's name, with copy buttons. Choose the expand button
in the panel header to open Install status as a full page, with tabs for the
current and last update and Recovery history below them. **Back to thread**
returns to the thread you were viewing. Choose a machine to see its details:
its status, why it needs attention, its actions and what each recovery action
does. When an earlier plan still holds a
machine, its **Review … in Recovery history** link opens that plan with the
machine's details showing.

On the full page, use **Check a pull request or commit** to see which machines
are running a change. Paste a Jones Code pull request number, GitHub link or
commit ID, or choose a recent merge. The check compares the change with each
running build. A downloaded update alone doesn’t count as installed. If a
machine is offline or the commit history can’t be verified, you’ll see
**Can’t tell**. Check again after reconnecting or restarting.

Choose **Copy status** to share a diagnostic report from the current view. The
sidebar header copies the overview or the device you have open. A device report
includes its steps, retained receipts and the attempt selected in Recovery
history. Paste the report into a conversation with your agent.

A machine's details show its **Setup**, **Download** and **Install** stages.
In the narrow panel, the stage chips switch between them; the full page lists
every stage that started. Setup shows when the request was sent and when it
expires while the machine has yet to confirm it. A machine that needs no setup,
or already holds the build, shows that stage as not needed. A finished
Download keeps its step timings after Install begins when the machine's server
keeps progress history; an older server shows only a summary.

While a supported updater downloads a build, it shows how much has arrived and
the current transfer speed, including when you download from startup recovery.
A pause of 30 seconds shows a warning. The download can resume on its own. After
two minutes without data, retry the download.

Use **Edit** to change your selection. You can leave Edit with **Cancel** or
open a device to see its recovery actions. A device with work in progress or
a staged build needs attention before you remove it. **Stop update** ends plan
work on a staged device and keeps the downloaded build. **Hide Install status**
closes the panel. Open it again from the sidebar to return to the plan.

On Laptop, **Stop download** is available only during transfer. Once checking
has entered mount or copy work, or installation has begun, it cannot be stopped
from the panel. A Stop request on a supported host remains pending until its
worker and any native cleanup are proved finished. A late Stop can leave a
completed download ready to install. If you stopped a plan download from
**Connections** or the CLI, refresh that device in **Install status** to read
the host's result.

If the Laptop install outcome is unconfirmed, open Laptop and choose **Check
update outcome**. This checks for native proof from the running build. If the
panel asks you to quit and reopen Jones Code, check the outcome again after
reopening. If **Laptop verification paused** appears, the other devices wait
for Laptop to reverify the same build. Refresh Laptop to check again. Use the
same check after manually installing the plan's selected build.
**Refresh now** reads the device's running build. If the device is already
running the exact selected build, **Done** can record that result. An original
attempt without confirmed launcher acceptance remains unconfirmed in the
history. Check it again from **Recovery history** when the host can report more.

After a confirmed refusal or rollback, retry from the device details. Review
the staged build again before retrying an installation. Use **Abandon update**
to discard a staged selection created by this plan and restore the previous
follower setup when the host can verify both. This removes the device from the
queue and keeps its history. You can select it again for a fresh attempt.
On Laptop, **Abandon staged update** releases the plan's staged app before
installation. These actions preserve installed builds and user data. If a
device still has active work, use its Stop or Check action first. If cleanup
is interrupted, reopen the original attempt from Install status to resume it.
If another update replaced the staged selection, resuming abandonment keeps
that replacement in place.

To end the rollout, choose **Stop scheduling this plan** in **All** or
**Laptop** and confirm. You can close the queue while a machine is offline.
An update request the plan already issued may still finish. Closing the queue
keeps installed builds and staged downloads in place.

Open **Last update** for the most recently closed plan, or **Recovery history**
to find an older attempt that still needs attention, even
while another plan is open. You can start a new plan with other devices.
A device with unresolved work must settle its original attempt before it can
join a later plan. Unresolved Laptop work pauses new Laptop plans until native
verification can confirm the outcome.

**Update setup unconfirmed** means an enrolled host has yet to confirm its
setup request. **Check setup status** shows what the host reports. The plan can
resend the same request after reconnecting when it confirms the original
enrollment and the expected prior setup. If enrollment changed, you can still
check the original download or install outcome in **Recovery history**.
Installation still needs your review.
After closing the queue, use **Check setup status** on the original row for a
late confirmation. It asks the device whether that old setup ever ran and
changes nothing. If offered, **Void old setup** tells the device to reject that
old, unconfirmed setup, or confirms it already moved past it, so the attempt no
longer blocks new updates. A host that supports historical setup recovery can
do this after its enrollment changes, including when Automatic Updates is
turned off. This keeps the current
enrollment and setup in place. If the host remembers only the old setup ID, its
outcome stays unconfirmed.

For a download or install request with an expired reservation and no receipt,
**Void old request** asks the reachable host to make sure it never starts, or
to return its existing receipt. You can void the old request after enrollment
changes when the same host is reachable and you still have permission. If a
device has more than one unresolved attempt, select the one you want to check,
stop, or void.

If the host reports that enrollment changed before it accepted the download
or install, check the original attempt in **Recovery history**. Once it is
settled, review the device under its current enrollment in a new plan.
The host returns the receipt for any attempt it already accepted.

An older Laptop journal may retain a command after its plan is gone. Open
**Recovery for commands from missing plans** and use **Check retained receipt**
if offered. The device stays on hold until its exact outcome can be verified.

For **Cleanup unconfirmed**, use **Inspect cleanup** on that device. If
inspection proves the previous disk image is absent, **Recover cleanup** can
release the hold. The device then needs a separate download retry. You can
close the queue while the cleanup hold is present and return to the original
attempt later. The cleanup hold applies to that machine.

The panel also refreshes each machine's status by itself: about every minute
while a machine is downloading, installing or restarting, and about every ten
minutes otherwise, less often while the window is in the background. Automatic
refresh only reads status; it never checks for, downloads, installs or stops an
update. A machine not heard from for a few minutes shows **last heard** with its
age; after 15 minutes, or three failed refreshes in a row while its status
stream is also silent, it shows **Can't reach**. A refresh that waits behind
other work on a machine that is still answering does not count.

While a machine reports its steps, its row shows one line with a timer for the
current step, such as **Preparing 3 of 7 · 1:42**, **Downloading · 0:38**,
**Restarting · 0:51** or **Confirming · 0:12**, and ends with **Updated ·
verified** or **Install failed at step 3 of 7**. The header counts the work, for
example **1 installing · 2 of 3 done**. Open a row to see each step: a check and
its duration when done, a dot and live timer for the current step, an open
circle for steps still to come, and a cross with the reason where a step failed.
The detail also shows when the machine was last heard, the operation ID,
**Refresh now** and, during a download, Stop. Timers use the machine's own clock,
so a machine whose clock differs from yours still shows the right time. Machines
running an older server show their previous status text instead.

A reachable machine whose current step has not moved for 3 minutes shows **No
progress for 3m**. When live download bytes are available, that step uses the
30-second no-data warning. A machine is expected to go quiet while it restarts, so a
restarting row shows no warning for 10 minutes, then **No word since restart**
with the time since the restart began. A fresh exact match shows **Updated · running the selected source**, even if this
plan’s earlier attempt did not finish. Its attempt details remain available.
When that proof is no longer fresh, **Last confirmed running the selected source**
is historical and dated from the last observation; it enables no host action.
Held or outstanding work keeps its own status with source evidence below it.
When the launcher has yet to confirm the install, choose **Check update
outcome** to ask the host for the original attempt's result. The running build
and the launcher outcome can be reported separately.

The header's completion **Done** appears only when Laptop and every chosen device
have settled and no operation is outstanding, or fresh exact proof shows that
remaining downloaded stages are already running the selected source. Done ends
those stages in the plan and dismisses it without installing anything. If proof
changes or a request is not confirmed, the panel stays open; use Done again only
after reading the current status. Confirmed partial progress is kept. Other
downloaded stages and unresolved results keep the plan open. **Last update**
shows history and can reconcile the pending outcomes described above. The next
plan starts with Laptop only.

### Clear an old plan after a manual install

When a verified manual install is newer than the open plan's target, Jones
Code closes that plan by itself the next time it starts or refreshes
**Install status**. **Last update** then shows **Closed after manual install**,
and any unresolved attempt stays available for recovery. On a Mac without a
responsive desktop app, `t3 jones install closeout` makes the same change and
prints a checklist of anything still unresolved.

Otherwise, after a manual install, **Install status** may show **Laptop
changed**. The device rows still describe the old plan. A row can say **Not
updated** even when that machine is already running a newer build.

1. Choose **I installed manually** below the device tabs. Jones Code checks
   the running Laptop build and the machines selected in the old plan.
2. Review the detected versions and confirm closing the plan. The review
   identifies machines it could not verify. Any unresolved attempt stays
   available for recovery.
3. Reopen **Last update** and look for **Closed after manual install**. The
   record shows the observed versions and which machines could not be verified.
   If the update button opens an available build, choose **Last update** there.

Closing ends the old plan's queue and leaves installed builds, staged downloads
and follower settings in place. The next plan starts with **Laptop** only.
Use **Edit** to include other machines.

### Control Laptop startup time

On Laptop, check for updates in the running app so it knows the target build.
Before downloading, set a limit for the next attempt. This example allows
three minutes. Add `--target-version "$version"` to require the exact version
you expect. Check the returned build and seconds before proceeding.

```sh
t3 jones updates migration set --seconds 180 --json
```

This saves the choice without starting a download, install or restart. It
applies only to this Laptop and build, including an existing eligible plan.
**Review updates** shows it and keeps it. An explicit edit in Laptop's view of
Install status replaces it. Set a new value for a retry.
The **currently running** app must support custom limits. A newer CLI alone
cannot change a fixed timer in an older app. Older versions may still show
the 30-minute checkbox or use a fixed startup window.

While the new app is starting, you can contact the detached installer even
when the desktop and server are unavailable. Use the same account and home
throughout. For a custom home, pass `--base-dir "$home"` to each command.

```sh
t3 jones updates migration status --json
```

Check the target and use the returned `environmentId`, `transactionId` and
`trialId` for that attempt. The 90-second checkpoint is informational.
When available, `migrationEstimate` shows the original forecast for this
attempt's database work in milliseconds, including the count of steps with
unknown confidence. It is a total estimate, so avoid treating it as time
remaining. A null `predictedMs` means the time is unknown: at least one step
has never been measured on a database of this size, and it could take many
minutes. A null `migrationEstimate` means there is no matching forecast yet.
To add two minutes to the **same** attempt before its deadline, run

```sh
t3 jones updates migration extend --environment-id "$environmentId" \
  --transaction-id "$transactionId" --trial-id "$trialId" \
  --request-id more-time-1 --seconds 120 --json
```

The total can reach 1800 seconds. Use a fresh request ID for each action.
Reusing an accepted extension's ID with identical arguments during that trial
does not add time twice. To request a stop before commit, run

```sh
t3 jones updates migration stop --environment-id "$environmentId" \
  --transaction-id "$transactionId" --trial-id "$trialId" \
  --request-id stop-1 --confirm --json
```

An accepted stop prevents commit. Recovery still has to verify that it can
safely restore the previous app and data. It may pause for manual review.
A lost reply or unavailable installer leaves the outcome unknown. After the
helper exits, run `t3 jones install doctor --json` on the Laptop without
`--fix`. Match the **warm** entry in `transactions` by the exact
`transactionId` from status. Check its phase, classification and diagnostics.
If inspection is busy, the entry is missing or the outcome is unproved,
keep the attempt on hold. An old version showing in **Install status** alone
does not prove recovery.

Read the most recent local migration forecasts and measurements offline with

```sh
t3 jones updates migration history --json
```

The incoming backend calculates its forecast at startup when it knows which
migrations are pending. Each step includes its migration ID, source, confidence,
prediction, outcome and measured time when available. A positive `errorMs`
means the migration ran longer than predicted. Unknown-confidence values are
rough placeholders. A planned run may still be running or may have been
interrupted. These timings cover database work only. They cannot establish
whether the update committed.

### Inspect or recover from the command line

Use a Jones Code CLI that lists `jones updates` in its help. Run it as the
account running Jones Code on the machine that owns the state. Use `inspect`
for a read-only report with progress, retained receipts, preparation diagnostics
and, on macOS, the Desktop plan view.

```sh
t3 jones updates inspect
t3 jones updates inspect --device Mini --operation-id "$operation_id" --json
```

Use `--plan-id` to focus an earlier rollout or `--offline` to skip the server
connection and read local evidence. A linked device can be selected by label
or exact environment ID. Agents can call `t3_install_status` with `device` to
keep the local plan view or `environmentId` to read the linked host directly.

On the Laptop, the `plan status` command reads the current and last rollout
plans with refreshed native evidence from the running desktop app.

```sh
t3 jones updates plan status --json
```

Use a plan ID from that response to inspect a specific earlier attempt.

```sh
t3 jones updates plan status --plan-id "$plan_id" --json
```

On the affected server, read its update status and then the exact attempt. Use
the environment and operation IDs returned by status or the rollout plan.

```sh
t3 jones updates status --json
t3 jones updates operation "$operation_id" --environment-id "$environment_id" --json
t3 jones updates refresh-outcome "$operation_id" --environment-id "$environment_id" --json
t3 jones updates inspect-cleanup "$operation_id" --environment-id "$environment_id" --json
```

**Refresh outcome** asks the server to reconcile its native launcher receipt.
**Inspect cleanup** reports whether the host can prove the preparation's
cleanup. If it reports `eligible`, use the job ID from the same operation
receipt to release the hold. The command checks the proof again before
recording the release. If it reports `unproved`, keep the hold and inspect the
host in **Connections**.

```sh
t3 jones updates recover-cleanup "$operation_id" --environment-id "$environment_id" --job-id "$job_id" --confirm --json
t3 jones updates stop "$operation_id" --environment-id "$environment_id" --stop-id "$stop_id" --confirm --json
```

A stop request can remain pending. Use a new lowercase UUIDv4 as the stop ID
and reuse it if the reply is lost. Re-read the receipt to see whether the
worker has stopped.

Inspection can prove cleanup for a hold left by the same Jones Code build
that is running, or by some earlier builds. An older build can report
`unproved` for a hold it created, and that hold also blocks the download
that would fix it.

In that case, use a newer build's maintenance command without installing it.
On a Mac, download the newer qualified desktop disk image yourself and check
its signature. Copy `Jones Code.app` out of the image into a private folder.
Then run the copied app as the account that owns the held state. Write the
recovery request as a mode `0600` JSON file owned by that account. It names
the home, job, worker and retained mount, plus the expected hash of each file.
If the command cannot prove the request, it reports `held` and leaves the
hold in place.

```sh
app="/private/path/Jones Code.app"
exe="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
ELECTRON_RUN_AS_NODE=1 "$app/Contents/MacOS/$exe" "$app/Contents/Resources/app.asar/apps/server/dist/bin.mjs" \
  __jones-reconcile-preparation inspect --request "$request"
ELECTRON_RUN_AS_NODE=1 "$app/Contents/MacOS/$exe" "$app/Contents/Resources/app.asar/apps/server/dist/bin.mjs" \
  __jones-reconcile-preparation apply --request "$request" --expect-proof "$proof_sha256"
```

Apply only the `proofSha256` that `inspect` reported as `eligible`. If inspection
reports `"attachmentState":"mounted"`, append `--allow-mounted-detach` to the
apply command to authorize unmounting and ejecting that disk image. Then retry
the download from the running server. The copied app releases only the
preparation hold. It does not install or activate the newer build.

To end the rollout from the Laptop, use the plan ID, Laptop environment ID and
revision from plan status. The desktop applies the same checks as **Stop
scheduling this plan** and keeps unresolved attempts in history.

```sh
t3 jones updates plan cancel "$plan_id" --environment-id "$laptop_id" --revision "$revision" --confirm --json
```

Older desktops may have saved that a plan is closed without recording the
revision that cancelled it. In that case the command shows the closed plan and
reports that cancellation from the requested revision is unconfirmed.

Use `--base-dir` when the server or desktop uses a custom state directory.
After a timeout or lost connection, read the attempt or plan again before
sending another action.

### Recovery space

The installation review uses storage measurements and recovery support from the
machine being updated. If a full backup copy will not fit but a native clone is
proved and fits, choose **Clone** or **Stop**. Clone requires that method and
never falls back to a full copy. If the required method is unsupported or cannot
be proved, only **Stop** is offered with the reason. A filesystem name or a
successful copy command alone does not prove shared storage. Available-space
measurements are not reservations; installation checks again. An initial install
with no existing state has no existing-data backup to claim.

Laptop auto-install makes the same choice without asking: a full backup copy
when it fits, otherwise a proved clone. If neither is available, it pauses and
says the Laptop needs more free space. Other machines pause for manual review
when a full copy will not fit.

## Update everything at once

The sidebar update action lists the connected machines and providers it can
update, with a reason for anything skipped. In **Review updates**, choose a
build and include the Jones machines you want. Laptop goes first. Auto-install
starts on for every eligible machine; clear the master checkbox or individual
machines to review those installs manually. The button reads **Download and
auto-install** while any machine will install automatically, otherwise
**Download selected build**. Selecting a different build, or a change in the
listed machines, starts the choices again with auto-install on. Set the Laptop
migration limit in Laptop's view of Install status; Review updates keeps a
limit set from the CLI. Track the plan in **Install status**. Provider updates and other supported server
updates keep their existing flow.

Server updates can interrupt running threads. The confirmation counts the
threads a restart will interrupt and how many can resume afterwards. See
**Before you update** below.

### Prepare Jones desktop builds in the background

Jones desktop builds can download and verify the newest main build while you work.
Turn on **Settings → General → Prepare updates in the background**; it is off by
default. Background preparation only downloads and verifies the build.
Choose **Install** when you are ready.

A build is prepared after it has been the newest for about ten minutes, so a quick
series of builds downloads only the last one. A newer build can replace an
unclaimed download, but an active plan keeps its Laptop download pinned. Stopped, interrupted or held work does not restart in the
background; use an explicit Download when it becomes safe to proceed. A build you
discard is not prepared again; the next newer build is.

## Before you update

Server updates restart the connection and can interrupt active agents and
terminal commands. Saved threads, settings, and project files remain.

**Settings → General → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, machine restart,
or after you quit and reopen the desktop app. Changes are saved to connected
environments that support this setting; update older servers first. If a supported
environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
T3 Code must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A new thread's first message is sent for you when a planned restart cut it off before
the agent received it and T3 Code is back within five minutes. Otherwise, send it again.
A thread that finished its turn to wait on a subagent, a background task, a Claude
monitor, or a command or other monitor the agent said it was waiting on is woken and told that this work
stopped. Other background shells and monitors, such as a dev server and its
watchdog, do not wake it; the thread learns about them with your next message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. After three consecutive crash recoveries
of an unfinished turn, the thread waits for your next message, even when crashes
are more than five minutes apart. A completed turn or a planned shutdown resets
that limit.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older T3 Code versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  T3 Code on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

For Jones preview builds, **Different preview sources** means the app and server
were built from different source revisions. Its update action targets the build
running in your app, even if a newer desktop update has already downloaded.
Mac and Linux build version numbers can differ while their source matches.
Download the matching server build, then confirm installation when you are ready
for that server to restart. If another source is already downloaded, supported
hosts offer **Replace with** and ask you to confirm replacement of that download.
Replacement downloads the matching source; it does not restart the server.
Install remains a separate confirmed action.

In the desktop app, **Settings → Connections → Match laptop** targets this
laptop's verified running source. If there is no competing rollout, it can
prepare a server-only plan even after the Mac installer for that source expires.
The server still needs a qualified package for its own platform. Match laptop
can also replace a different download after confirmation on supported hosts.
The host's ordinary Download action
follows its update channel and may offer a different source. Match laptop stays
visible with an explanation when it cannot run, and disappears once the matching
source is installed or downloaded. Older hosts may need an update before they
can replace a download. If replacement is interrupted, check the host's current
status to see which verified download it retained.
Offline, unsupported, or newer servers show why the action is unavailable; the
notice does not substitute the latest build.

For an enrolled host, **Refresh** in its automatic update status checks what
that host last recorded. When the laptop can publish a newer verified report,
Refresh sends it and reads back the result. A delayed report cannot overwrite a
newer confirmed report once the laptop and host use report revisions. A
retained manual-review directive keeps its own source and review requirement.

An enrolled service downloads the qualified package for the last eligible
laptop report it saved. It installs when the host has been quiet for at least
30 minutes and a restart can preserve the work on that host. The host checks
the report and enrollment again before handing the restart to its launcher.
After an interruption, it uses the original launcher operation to confirm
whether the install started.

Turning **Auto-update** off stops the laptop from sending updates first. **Turning off**
means the host has yet to confirm and can still act on its previous report. Jones Code retries
the shutoff when it can reach the same enrollment. An installation the host already accepted
can finish.

When a download is retained, **Check** in Connections or **Check for builds** on
mobile can show a separate **Alternative**. **Replace download** asks you to
confirm that exact pair. On an updated host, the old download stays selected
until the replacement package passes verification. Checking keeps the retained
download, and **Install** remains separate. If the offer changes or expires,
check again before replacing.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                             |
| **Copy update command**    | Run the command on the named host to update the detected global npm install or installed `t3` command, then restart the server with your usual options.                                         |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `t3` command.                       |

The copy actions are for upstream T3 Code servers. Do not run an upstream
update or `npx` relaunch command on a Jones Code host: it installs upstream T3
Code, and a Jones runtime refuses the update. Update a Jones Code host from
**Install status** instead: select the host in a plan, or use **Settings →
Connections → Match laptop** ([when versions don't match](#when-versions-dont-match)).
If Install status cannot carry the update, follow the
[fleet update runbook](../operations/fleet-update.md).

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. For Jones updates, read the result
before trying another update:

- **Update did not start / Nothing changed** means the attempt was proved to have
  stopped before changing the app or state. Its failure record remains, but a
  settled attempt permits a new update attempt.
- A **rollback** can mean a candidate ran and the previous version was restored;
  it does not always mean nothing changed.
- An unresolved or blocked result needs recovery evidence. Repeated **Install**
  clicks or deleting update records cannot resolve it safely.

### Reconcile a previous attempt

If the status says **Previous attempt needs reconciliation**, use **Reconcile**
only when offered. It appears for an unsettled attempt with an ID when the
launcher supports reconciliation. It checks retained evidence; it does not retry
installation. Read the fresh status afterwards and keep the copyable attempt ID.
If the request's result is unknown, check status before sending it again.

A refusal explains why the attempt remains held:

| Code                                                                                             | What to do                                                                                                             |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `not-failed`, `not-found`                                                                        | Check the current status and attempt ID; the referenced record is not a failed attempt or could not be found.          |
| `insufficient-evidence`, `active-changed`, `trial-evidence-present`, `retired-evidence-mismatch` | Keep the ID and message for recovery investigation. The evidence cannot safely establish that nothing changed.         |
| `restore-pending`                                                                                | Recovery is still pending. Have that recovery investigated before another installation.                                |
| `settlement-write-failed`                                                                        | The launcher could not save reconciliation. Check fresh status and retain the ID and error for diagnosis.              |
| `capability-unsupported`                                                                         | **Launcher refresh recommended** means this launcher lacks compatible support. Reconcile does not update the launcher. |
| `operation-reconciliation-required`                                                              | An old launcher cannot settle this attempt. The server still works. Refresh its launcher, then use **Reconcile**.      |

Do not delete receipts or state to bypass a refusal. Retained attempt diagnostics
help explain the failure; maintainers can use the
[update recovery internals](../internals/server-updates.md#settling-failed-attempts).
The normal supported **Install** flow needs no extra reconciliation or manual
state operation.

### If Jones Code refuses to start

**Jones Code could not start safely** shows `Startup refused (<code>)`, a
transaction ID when available, and this recovery reference. Startup can make one
automatic attempt to settle an exactly safe interrupted activation, then check
again once. If it still refuses, it exits before opening your state.

Keep the displayed code and transaction ID for diagnosis:

| Code                                                                      | Meaning                                                                                                      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `transaction-unsettled`, `transaction-settleable`, `unstarted-activation` | An interrupted activation needs a proven safe settlement; automatic handling did not establish a safe start. |
| `trial-permit-mismatch`, `generation-changed`                             | The trial permission or recorded generation does not match.                                                  |
| `ownership-unknown`, `paths-differ`, `lease-lost`                         | Startup cannot establish ownership of the expected state.                                                    |
| `writer-mismatch`, `foreign-state`                                        | The selected writer or state belongs to a different binding.                                                 |

Do not repeatedly relaunch or manually edit activation journals, locks or leases.
If the update was cut off by a power cut, a forced restart or a full disk, use the
rescue tool below. Otherwise have the displayed evidence investigated before
retrying.

### Get the Mac app back after an update was cut off

An update that is cut off can leave Jones Code refusing to start, or missing from
**Applications**. Your chats are still there: the update makes a complete copy of the
database before it changes anything. Do not install another copy of the app, and do not
delete or move anything in `~/.t3`.

Free some disk space if the disk was full. Quit Jones Code, and its error window too if
that is open, then run this in **Terminal**. It only shows what it would do:

```bash
curl -fsSLo ~/rescue-laptop-update.py https://raw.githubusercontent.com/Jones-Systems/Jones-Code/main/scripts/jones/updates/rescue-laptop-update.py
/usr/bin/python3 ~/rescue-laptop-update.py
```

To do it, add `--apply`, then open Jones Code:

```bash
/usr/bin/python3 ~/rescue-laptop-update.py --apply
```

- If the update had finished, the new version stays.
- Otherwise the earlier version and its database come back, and you can install the
  update again later.

The [rescue tool](../../scripts/jones/updates/rescue-laptop-update.py) deletes only records
that the update had not finished writing, and can be run again if it is cut off too. A
database that the new version had started to change is kept in the update's folder, so the
disk stays fuller until it is cleaned up.
If the tool says **The update is still running**, leave it alone and try again later. If it
says **Jones Code is still open**, quit the app or close its error window, and quit any other
program that has the Jones Code database open. Then run it again.
If it stops for any other reason, keep everything as it is and ask for help.

The tool may have to move the app in **Applications**. If macOS asks whether **Terminal** may
manage other apps, allow it. If the tool stops with **Operation not permitted**, turn on
**Terminal** in **System Settings → Privacy & Security → App Management**, then run it again.

### Other server update failures

Check that you updated the server's machine, not only the device you are using.
For a command-line server, use the exact version shown in the notice when
relaunching. Only one server can use a T3 home directory at a time. If startup
reports another owner, resolve that ownership before starting another server;
use a separate home directory when a separate server is intended.

After a power cut or a crash during an update, a server goes back to its earlier version
by itself, or stays on the new one if the update had finished. Give it several minutes.
Two cases need you:

- **The service gave up.** On Linux it stops trying after five failed starts in five
  minutes, for example while the disk is full. Free some space, then start it again. The
  service is `jones-code.service`, or `t3code.service` if it was set up by `t3 service`.
  Use your own name and command if you set the service up yourself:

  ```bash
  systemctl --user reset-failed jones-code.service
  systemctl --user start jones-code.service
  ```

- **It still does not start, and its log says `Unexpected end of JSON input` or
  `Unterminated string in JSON`.** The cut left one of the update's own notes unfinished.
  Stop the service first, so that it is not writing one of them at that moment. Then remove
  only the unfinished ones, and start the service as above. This does not touch any copy of
  your database:

  ```bash
  systemctl --user stop jones-code.service
  find ~/.t3/runtime/db-backup -type f \( -name rename-journal.json -o -name advanced-state-retained.json -o -name '.*-restore.json' -o -name '.*-restore.json.complete' \) ! -exec grep -q '[]}]$' {} \; -print -delete
  ```

Do not delete `~/.t3/runtime/db-backup` itself: it can hold the only copy of your database.

## Update providers

Open **Settings → Providers** and click **Update** on a provider or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to find newer CLI versions. Jones Code takes its model catalog and provider compatibility rules from the build, not from a download, so new models arrive with a Jones update.)

Turn on **Automatically update provider CLIs** (**Automatic updates** on mobile) in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile. A provider's own page in **Settings → Providers** can also install a recommended version and copy the update command, and **Update all** at the top of **Providers** updates every provider that is behind on the environments you have selected. It leaves out environments you can only view and installations T3 Code can't update itself, and it is hidden while a project is selected.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside T3 Code, since stopping the service closes T3 Code's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop t3code`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default T3 home: `mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (`t3 update --yes --base-dir <T3 home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that T3 home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **macOS Alpha → Beta**: Open `/Applications/T3 Code (Beta).app` manually and re-pin it to the Dock.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.

### Update refused: old service launcher

An app update replaces the server process, but an older background service launcher keeps running until the service restarts. Launchers from before `0.1.17-nightly.20261217.6373` (or launchers whose version cannot be verified) can damage the database if an update rolls back, so T3 Code refuses the remote update and leaves everything running unchanged.

#### If the error gives a `t3 service restart` command

Your service definition already points to a safe launcher, and only the old launcher process is still running. Run the `t3 service restart` command from the error on the server machine (keeping its `--base-dir` flag if shown), wait for the server to reconnect, and update from the app again. You do not need the manual steps below.

#### Manual update on the server

Use these steps when a restart is not enough or the running launcher could not be verified.

> **Warning:** This manual update path makes **no automatic database backup**. Do not skip the backup step below.

First, identify the T3 home directory (`<T3 home>`) and database path for the service:

- The default T3 home is `~/.t3` on Linux/macOS and `%USERPROFILE%\.t3` on Windows (`$HOME\.t3` in PowerShell).
- If the service uses a custom home, run `t3 service status` or inspect the installed service definition:
  - **Linux**: Check `T3CODE_HOME` in `systemctl --user cat t3code.service` (`~/.config/systemd/user/t3code.service`).
  - **macOS**: Check `T3CODE_HOME` in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`.
  - **Windows**: Check the `--base-dir` argument in the `t3code-<domain>-<user>` task's action in Task Scheduler.
- The database is `<T3 home>/userdata/statev2.sqlite` (versions before `0.1.0` use `state.sqlite`).

Then follow these steps in order:

1. **Disconnect all T3 Code SSH environments for this home** on every desktop before stopping the service. Keep them disconnected on every desktop until recovery is complete, so a desktop SSH environment does not reconnect and start another server against the same database while the service is stopped. Regular SSH terminals can stay open.
2. **Stop the running service** while keeping its service definition installed:
   - If you started `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - **Linux**: Run `systemctl --user stop t3code.service`. Keep the unit installed.
   - **macOS**: Run `launchctl bootout gui/$(id -u)/com.t3tools.t3code.service`. Keep the plist (`~/Library/LaunchAgents/com.t3tools.t3code.service.plist`).
   - **Windows**: Open Task Scheduler, find the `t3code-<domain>-<user>` task (for `%USERDOMAIN%` and `%USERNAME%`), **disable** it, and then **End** it. Keep the task.
3. **Wait for both the launcher and server processes to exit completely** before touching the database:
   - **Linux**: Confirm `systemctl --user status t3code.service` shows the service is inactive with no running processes.
   - **macOS**: Confirm `launchctl print gui/$(id -u)/com.t3tools.t3code.service` reports that the service could not be found (plain `bootout` can return before shutdown finishes).
   - **Windows**: Confirm the task shows Ready/Disabled in Task Scheduler and no `t3.exe` process for this home is still running.
4. **Copy the database with its `-wal` and `-shm` files** (this path makes no automatic backup):
   - **Linux / macOS** (replace `~/.t3` with your `<T3 home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```sh
     mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/
     ```
   - **Windows (PowerShell)** (replace `$HOME\.t3` with your `<T3 home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```powershell
     New-Item -ItemType Directory "$HOME\t3-backup" -ErrorAction Stop | Out-Null
     Copy-Item "$HOME\.t3\userdata\statev2.sqlite*" "$HOME\t3-backup\" -ErrorAction Stop
     ```
   Use a new backup directory name if `t3-backup` already exists so you never overwrite an earlier backup or mix `-wal` files from different runs. Verify that the main database file and any `-wal` and `-shm` files beside it were copied.
5. **Run the update in a fresh terminal outside T3 Code** (a fresh PowerShell window on Windows):
   - **Linux / macOS**:
     ```sh
     t3 update --yes --base-dir ~/.t3
     ```
   - **Windows (PowerShell)**:
     ```powershell
     t3 update --yes --base-dir "$HOME\.t3"
     ```
   Replace `~/.t3` / `$HOME\.t3` with your `<T3 home>` so an outside shell's `T3CODE_HOME` cannot redirect the update. Pass `--channel nightly` if this host tracks Nightly, or pass an exact release (`t3 update <version> --yes --base-dir <T3 home>`).
6. **Check and repair the service**: With the updated `t3` CLI and the same `--base-dir`, check `t3 service status --base-dir <T3 home>`. If the service is stopped, disabled, or missing (including on Windows after disabling the Task Scheduler task), run `t3 service install --base-dir <T3 home>`. Once the service is running again, you can reconnect the T3 Code SSH environments from step 1.
