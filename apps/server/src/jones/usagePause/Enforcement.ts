import { canonicalJson } from "../remoteDelegation/shared.ts";
import * as Option from "effect/Option";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { PauseEntry, PauseRecord } from "@t3tools/contracts/jones/usagePause";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";

interface Run {
  runId: RunId;
  threadId: ThreadId;
  title: string;
  instance: ProviderInstanceId;
  status: string;
  pending: number;
  owner: number;
  ours: number;
  manuallyHeld: number;
  latest: number;
}
const live = (run: Run) =>
  run.status === "running" || run.status === "waiting" || run.status === "starting";
const queued = (run: Run) =>
  run.status === "queued" ||
  run.status === "preparing" ||
  (run.status === "starting" && !!run.pending);

export const needsCheck = (record: PauseRecord) =>
  !!record.trigger &&
  (record.rule.mode === "on" ||
    record.entries.some(
      (entry) =>
        !entry.releasedAt &&
        (entry.state === "held" ||
          entry.state === "interrupted" ||
          entry.state === "running" ||
          entry.state === "unverified"),
    ));

// Turning an ended rule back on gives it a new ID, even on peers that missed
// the off revision. Finish any releases owed by the old activation at the
// normal rate. Its trigger and one-turn permissions never apply to new starts.
export function pendingReleases(
  previous: readonly PauseRecord[],
  configured: readonly PauseRecord[],
  now: number,
): PauseRecord[] {
  const pending: PauseRecord[] = [];
  for (const old of previous) {
    if (
      !old.trigger ||
      configured.some((r) => r.origin === old.origin && r.rule.id === old.rule.id)
    )
      continue;
    const ended: PauseRecord = { ...old, rule: { ...old.rule, mode: "off" } };
    if (needsCheck(ended) || ended.entries.some((e) => e.releasedAt && now - e.releasedAt < 30_000))
      pending.push(ended);
  }
  return pending;
}

// Only inspect the recovery index and exact run IDs we already owe an outcome.
export const observe = Effect.fn("UsagePause.observe")(function* (records: readonly PauseRecord[]) {
  const sql = yield* SqlClient.SqlClient;
  const tracked = records
    .filter(needsCheck)
    .flatMap((r) => r.entries.filter((e) => !e.releasedAt).map((e) => e.runId));
  return yield* sql<Run>`WITH candidates AS (
    SELECT run_id FROM orchestration_v2_projection_runs WHERE status IN ('queued','preparing','starting','running','waiting')
    UNION SELECT value FROM json_each(${canonicalJson(tracked)})
  )
  SELECT r.run_id AS runId, r.thread_id AS threadId, t.title, r.provider_instance_id AS instance, r.status,
    EXISTS(SELECT 1 FROM orchestration_v2_projection_messages m WHERE m.message_id=json_extract(r.payload_json,'$.userMessageId')
      AND json_extract(m.payload_json,'$.createdBy')='user' AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
      AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL AND json_extract(m.payload_json,'$.senderThreadId') IS NULL) AS owner,
    EXISTS(SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.run_id=r.run_id AND i.type='run_interrupt_request' AND i.status<>'cancelled'
      AND json_extract(i.payload_json,'$.message')='Paused by a usage rule.') AS ours,
    json_extract(r.payload_json,'$.queueHeld') IS 1 AS manuallyHeld,
    NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs n WHERE n.thread_id=r.thread_id AND n.ordinal>r.ordinal) AS latest,
    EXISTS(SELECT 1 FROM orchestration_v2_effect_outbox o WHERE o.thread_id=r.thread_id AND o.status='pending'
      AND o.effect_type IN ('provider-turn.start','provider-turn.restart')
      AND coalesce(json_extract(o.payload_json,'$.runId'),json_extract(o.payload_json,'$.request.runId'))=r.run_id) AS pending
    FROM candidates c JOIN orchestration_v2_projection_runs r ON c.run_id=r.run_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL`.pipe(NodeSqliteClient.readOnly);
});

export function reconcile(
  records: readonly PauseRecord[],
  here: EnvironmentId,
  runs: readonly Run[],
): PauseRecord[] {
  const byRun = new Map(runs.map((run) => [run.runId, run]));
  return records.map((record) => {
    if (!record.trigger || !needsCheck(record)) return record;
    const entries = record.entries.map((entry): PauseEntry => {
      const run = byRun.get(entry.runId);
      if (entry.releasedAt) return { ...entry, state: "released" };
      if (entry.state === "released" || entry.state === "stopped") return entry;
      if (!run) return { ...entry, state: "unverified" };
      if (
        run.manuallyHeld ||
        (entry.owner &&
          record.rule.allow.some((a) => a.environmentId === here && a.runId === entry.runId))
      )
        return { ...entry, state: "released" };
      if (queued(run)) return { ...entry, state: "held" };
      if (live(run))
        return { ...entry, state: record.rule.mode === "off" ? "released" : "running" };
      if (entry.state === "held") return { ...entry, state: "released" };
      return {
        ...entry,
        state: run.ours && run.status === "interrupted" ? "interrupted" : "stopped",
      };
    });
    if (record.rule.mode === "on") {
      const seen = new Set(entries.map((e) => e.runId));
      for (const run of runs) {
        if (
          seen.has(run.runId) ||
          run.manuallyHeld ||
          !record.instances.includes(run.instance) ||
          (!live(run) && !queued(run))
        )
          continue;
        if (record.trigger.reason === "incomplete" && !queued(run)) continue;
        entries.push({
          runId: run.runId,
          threadId: run.threadId,
          title: run.title,
          owner: !!run.owner,
          state: queued(run) ? "held" : "running",
          attempted: false,
          notified: false,
          requested: false,
          releasedAt: null,
        });
      }
    }
    return { ...record, entries };
  });
}

export function actions(records: readonly PauseRecord[], runs: readonly Run[], now: number) {
  const byRun = new Map(runs.map((run) => [run.runId, run]));
  const work = new Map<
    RunId,
    { entry: PauseEntry; kind: "save" | "interrupt" | "resume" | "release" }
  >();
  const recent = new Set(
    records.flatMap((r) =>
      r.entries.filter((e) => e.releasedAt && now - e.releasedAt < 30_000).map((e) => e.runId),
    ),
  );
  for (const record of records) {
    if (!record.trigger) continue;
    for (const entry of record.entries) {
      const run = byRun.get(entry.runId);
      if (!run || run.manuallyHeld || entry.releasedAt) continue;
      if (
        entry.state === "running" &&
        record.rule.mode === "on" &&
        record.trigger.reason !== "incomplete" &&
        live(run)
      ) {
        const { decision, trigger, rule } = record;
        const urgent = [trigger, decision].some(
          (d) => d.reason === "combined" && d.total !== null && d.total <= rule.floor - 10,
        );
        if (!entry.requested && (urgent || now - trigger.at >= 900_000))
          work.set(run.runId, { entry, kind: "interrupt" });
        else if (
          !work.has(run.runId) &&
          !entry.attempted &&
          !entry.requested &&
          run.status === "running"
        )
          work.set(run.runId, { entry, kind: "save" });
      }
      if (
        record.rule.mode !== "off" ||
        recent.size >= 2 ||
        records.some(
          (other) =>
            other.rule.mode === "on" && other.trigger && other.instances.includes(run.instance),
        )
      )
        continue;
      if (
        (entry.state === "held" && queued(run)) ||
        (entry.state === "interrupted" && run.ours && run.latest && run.status === "interrupted")
      ) {
        work.set(run.runId, { entry, kind: entry.state === "held" ? "release" : "resume" });
        recent.add(run.runId);
      }
    }
  }
  return [...work.values()];
}

export function sendAnyway(records: readonly PauseRecord[], runId: RunId): PauseRecord[] {
  return records.map((record) => ({
    ...record,
    entries: record.entries.map((entry) =>
      entry.owner && entry.runId === runId && entry.state === "held" && !entry.releasedAt
        ? { ...entry, bypassed: true, state: "released" as const }
        : entry,
    ),
  }));
}

// A regular steer can become a new queued turn when its target finishes. This notice must
// never do that. Persist the attempt before calling the adapter and target its exact turn.
export const dispatch = Effect.fn("UsagePause.dispatch")(function* ({
  entry,
  kind,
}: ReturnType<typeof actions>[number]) {
  const threads = yield* Threads.ThreadManagementService;
  const { threadId, runId } = entry;
  const key = `jones:pause:${kind}:${runId}`;
  const commandId = CommandId.make(key);
  if (kind === "release") return true;
  if (kind === "save") {
    const projections = yield* Projections.ProjectionStoreV2;
    const sessions = yield* Sessions.ProviderSessionManagerV2;
    const { providerThread, providerTurn, run } =
      yield* projections.getRunningTurnContext(threadId);
    if (run?.id !== runId || !providerTurn || !providerThread?.providerSessionId) return false;
    const session = yield* sessions.get(providerThread.providerSessionId);
    if (
      Option.isNone(session) ||
      !session.value.providerSession.capabilities.turns.supportsActiveSteering
    )
      return false;
    yield* session.value.steerTurn({
      threadId,
      runId,
      providerThread,
      providerTurnId: providerTurn.id,
      message: {
        messageId: MessageId.make(key),
        text: "A usage pause rule has fired. Finish your current step, save your work, leave a short handoff and stop. Do not start more work.",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
      },
    });
  } else if (kind === "interrupt") {
    yield* threads.dispatch({
      type: "run.interrupt",
      commandId,
      threadId,
      runId,
      reason: "Paused by a usage rule.",
    });
  } else {
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId,
      threadId,
      messageId: MessageId.make(key),
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      text: "The usage pause has ended. Continue the unfinished work from your handoff.",
      manualContinuationOfRunId: runId,
      dispatchMode: { type: "start_immediately" },
    });
  }
  return true;
});
