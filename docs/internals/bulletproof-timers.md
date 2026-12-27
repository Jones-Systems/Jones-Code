# Redundant timers

A “bulletproof watcher” asks three Jones Code servers to attempt the same
occurrence. Use this for time-sensitive, repeat-safe work. No server can
promise a particular second or a single external effect during a partition.

## Contract

A full-access, default-mode agent calls `bulletproof_timer` with `action: "arm"`,
a unique UUID `jobKey`, `revision: 1` and a `schedule`. Supply a future UTC
`runAt` ending in Z, a `prompt`, and three ordered `members` with each machine's
`environmentId`, `projectId`, `instanceId` and `model`. Prefer different provider
accounts. Add `everyMs` (at least two minutes) for repeating work. Omit `target`
for a new local thread, or set it to a member's `{environmentId, threadId}` to
queue one message there. That thread keeps its own provider and account recovery
policy. Its machine must be up to accept the message.

All participating servers need this version and full-access links to each
other. Use only trusted projects and prompts appropriate for all three machines.
Each server stores its own copy. The calling thread owns changes and receives
miss notices. Its server can be a fourth machine. Check `armed` and each
readback, including the UTC next run. An unavailable or older peer is unconfirmed.
A stored schedule cannot prove that a provider will be available later.

- **Time.** The primary becomes eligible at T. Backups check at T + 20 and
  T + 40 seconds. Each reads the peers with a 2.5 second timeout. At T + 90
  seconds new dispatch attempts stop. Queueing, recovery, clock error and
  provider startup can shift actual execution, including past that cutoff.
  A sleeping server coalesces old intervals and retains the original UTC phase.
- **Proof.** Call `action: "status"` with the same key in the originating thread.
  Pass `occurrence` as the nominal UTC time for a specific interval. Evidence
  ties the message to its machine, thread, run, provider instance, acceptance
  time and provider start. A delivered completed turn or agent output on that
  turn proves a start. A queued message, a thread ID and a failed startup alone
  do not. The origin reviews at T + 90 seconds or on recovery, and queues a
  warning there for missing proof or skipped intervals. A warning may be late
  or a false alarm when proof is unreachable. The origin and its agent must
  be available to report it.
- **Duplicates.** The same key, revision and nominal slot produce one command
  and message ID per database. Backups stand down on visible start proof.
  A disconnected host or a slow first response can cause multiple launches.
  Use the supplied occurrence key at the effect destination to make repeats
  harmless. A verified start does not guarantee task completion.
- **Changes.** Repeat an uncertain request unchanged. For edits increment the
  revision and arm with the same host order and a new future schedule. Cancel
  with the next revision and `action: "cancel"`. The origin retries missing
  replicas every minute. Before firing, a reconnecting host adopts a visible
  newer revision. Cancellation is final for that key. It cannot recall accepted
  work or reach a still-isolated machine. Check all three cancellation receipts.

## Why the scheduler needs a separate source

The existing [scheduler](../../apps/server/src/scheduling/Scheduler.ts) scans
after startup recovery, every five seconds and on detected clock jumps. It
cannot wake a sleeping machine. [Ordinary tasks](../../apps/server/src/scheduledTasks/ScheduledTaskService.ts)
recover interrupted runs using command receipts, run persisted overdue once
tasks, skip fixed slots beyond ten minutes and advance intervals from their
saved phase. A one-time task can disappear after completion. Its last dispatch
status can say succeeded before the provider runs. A gate runs locally and
manual runs bypass it. Neither provides a durable cross-machine start receipt.

[Redundant timers](../../apps/server/src/jones/scheduledTasks/timers/BulletproofTimers.ts)
use the same scheduler, bounded dispatcher and thread services with separate
Jones rows for revisions, pending work and proof. The [admission broker](../../apps/server/src/jones/hostAdmission/HostStartAdmissionBroker.ts)
exempts scheduled wakes from worker load holds but respects macOS swap holds.
Update fences, project availability, sign-in and usage limits still apply.
[Provider failover](./providers.md#codex-account-failover) needs compatible
history for existing threads. Independent new threads can use separate accounts.
The [failure tests](../../apps/server/src/jones/scheduledTasks/scheduledDispatchReliability.test.ts)
exercise isolated databases and a controlled clock with synthetic links and providers.

## Usable today

On older servers use these steps only for a specifically authorized schedule.

1. Use `get_invocation_context`, `t3_environment_links`, `t3_project_list` and
   `orchestrator_capabilities` to resolve the three environments, their projects
   and allowed models. Compute T once in UTC. Pick one occurrence key K.
2. For each host call `schedule_task` with its `environmentId`, `projectId`,
   `bindToCurrentThread: false`, `enabled: false`, a stable per-host
   `clientRequestId`, the prompt and `schedule: {type: "once", runAt: "...Z"}`.
   Use T, T + 20 s and T + 40 s. For recurring checks use
   `{type: "interval", everyMs: ...}` and stagger enablement. Ordinary intervals
   have no shared first-slot field.
3. Include K and the deadline in each prompt. Require a check for a durable
   result with K, the same key at the destination, and a report to the origin.
   For an existing thread, have the worker use `t3_thread_send` with the exact
   environment and thread IDs. Request IDs are caller-scoped and cannot
   deduplicate three independent agents.
4. Save each returned task ID. If changing accounts, call `schedule_task` with
   just the host, task ID and `modelSelection`. Enable each with its host,
   `scheduledTaskId` and `enabled: true`. Read each back by host, project and
   task ID using `list_scheduled_tasks`. Verify enabled, prompt, model, UTC
   next run and policy status. Report partial coverage.
5. Verify actual output via `t3_thread_read` and destination receipts. Treat
   missing evidence as unknown. To pause, set `enabled: false` on each task
   and verify again. Reconcile offline hosts manually. This procedure needs
   working providers to check proof and has no automatic miss alert.
