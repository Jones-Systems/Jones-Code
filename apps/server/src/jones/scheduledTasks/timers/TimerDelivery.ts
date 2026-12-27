import {
  CommandId,
  type EnvironmentId,
  MessageId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TimerEvidence, type TimerDefinition } from "@t3tools/contracts/jones/bulletproofTimer";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type * as SqlError from "effect/sql/SqlError";
import * as Provenance from "../../ingressProvenance/IngressProvenanceService.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Launch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../../../project/ProjectService.ts";
import { ScheduledDispatchRefusal } from "../../updates/UpdateAdmissionFence.ts";
import { invalid, iso, occurrenceKey } from "./policy.ts";

type DeliveryError =
  | OrchestratorMcpFailure
  | SqlError.SqlError
  | Provenance.IngressProvenanceError
  | Effect.Error<ReturnType<Projects.ProjectService["Service"]["getById"]>>
  | Effect.Error<ReturnType<Threads.ThreadManagementService["Service"]["sendToThread"]>>
  | Effect.Error<ReturnType<Threads.ThreadManagementService["Service"]["getThreadShell"]>>
  | Effect.Error<ReturnType<Launch.ThreadLaunchService["Service"]["launch"]>>;

export class TimerDelivery extends Context.Service<
  TimerDelivery,
  {
    readonly lineage: (
      threadId: ThreadId,
    ) => Effect.Effect<TimerDefinition["lineage"], DeliveryError>;
    readonly validate: (
      job: TimerDefinition,
      here: EnvironmentId,
    ) => Effect.Effect<void, DeliveryError>;
    readonly dispatch: (
      job: TimerDefinition,
      here: EnvironmentId,
      due: number,
    ) => Effect.Effect<void, DeliveryError>;
    readonly notify: (
      job: TimerDefinition,
      due: number,
      text: string,
    ) => Effect.Effect<void, DeliveryError>;
  }
>()("t3/jones/scheduledTasks/timers/TimerDelivery") {}

const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(TimerEvidence));
const decodeEvidence = Schema.decodeUnknownEffect(Schema.fromJsonString(TimerEvidence));

// A run can be 'running' before authentication, or fail without ever reaching a model.
// Only count agent output or a completed, delivered turn for this exact message.
export const readEvidence = Effect.fn("TimerDelivery.readEvidence")(function* (
  job: TimerDefinition,
  here: EnvironmentId,
  due: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const key = occurrenceKey(job, due);
  const [cached] = yield* sql<{
    evidence: string;
  }>`SELECT evidence FROM jones_timer_evidence WHERE occurrence_key = ${key}`;
  const saved = cached && (yield* decodeEvidence(cached.evidence));
  if (saved?.startedAt) return saved;
  const [row] = yield* sql<{
    thread_id: ThreadId;
    run_id: string | null;
    provider_instance_id: string | null;
    created_at: string;
    status: string | null;
    started_at: string | null;
  }>`SELECT m.thread_id, m.run_id, r.provider_instance_id, m.created_at, r.status,
      (SELECT min(t.started_at) FROM orchestration_v2_projection_run_attempts a
       JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id = a.attempt_id
       WHERE a.run_id = m.run_id AND t.thread_id = m.thread_id AND t.started_at IS NOT NULL
       AND coalesce(json_extract(t.payload_json, '$.promptDropped'), 0) = 0
       AND (t.status = 'completed' OR EXISTS (
         SELECT 1 FROM orchestration_v2_projection_turn_items i
         WHERE i.run_id = a.run_id AND i.provider_turn_id = t.provider_turn_id
           AND (i.type IN ('command_execution', 'dynamic_tool', 'mcp_tool_call')
             OR (i.type = 'assistant_message' AND trim(json_extract(i.payload_json,'$.text')) <> ''))
       ))) AS started_at
    FROM orchestration_v2_projection_messages m
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
    WHERE m.message_id = ${key}`;
  if (!row) return saved ?? null;
  const evidence: TimerEvidence = {
    occurrence: iso(due),
    environmentId: here,
    threadId: row.thread_id,
    runId: row.run_id,
    instanceId: row.provider_instance_id,
    acceptedAt: row.created_at,
    startedAt: row.started_at,
    status: row.status ?? "accepted",
  };
  if (saved?.status !== evidence.status || saved?.startedAt !== evidence.startedAt) {
    yield* sql`INSERT INTO jones_timer_evidence VALUES (${key}, ${yield* encodeEvidence(evidence)})
      ON CONFLICT(occurrence_key) DO UPDATE SET evidence = excluded.evidence
      WHERE json_extract(evidence, '$.startedAt') IS NULL`;
  }
  return evidence;
});

export const layer = Layer.effect(
  TimerDelivery,
  Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const launch = yield* Launch.ThreadLaunchService;
    const projects = yield* Projects.ProjectService;
    const provenance = yield* Provenance.IngressProvenanceService;
    // Pass only the origin classification across machines. Never copy a voice excerpt.
    const seed = Effect.fn("TimerDelivery.seed")(function* (job: TimerDefinition, key: string) {
      if (job.lineage)
        yield* provenance.seedScheduledTask({
          scheduledTaskId: key,
          viaTool: "bulletproof_timer",
          from: { ...job.lineage, rootIngressId: key, viaTool: null, provenance: undefined },
        });
    });
    const shell = Effect.fn("TimerDelivery.shell")(function* (threadId: ThreadId) {
      const thread = yield* threads.getThreadShell(threadId);
      if (!thread || thread.deletedAt || thread.archivedAt)
        return yield* invalid("Timer thread unavailable.");
      return thread;
    });
    const send = Effect.fn("TimerDelivery.send")(function* (
      threadId: ThreadId,
      key: string,
      text: string,
    ) {
      const thread = yield* shell(threadId);
      yield* threads
        .sendToThread({
          projectId: thread.projectId,
          threadId,
          commandId: CommandId.make(key),
          messageId: MessageId.make(key),
          scheduledTaskId: ScheduledTaskId.make(key),
          mode: "separate_turn",
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.provideService(ScheduledDispatchRefusal, "refuse"));
    });
    return TimerDelivery.of({
      lineage: Effect.fn("TimerDelivery.lineage")(function* (threadId) {
        const origin = (yield* provenance.currentRun(threadId))?.lineage;
        return (
          origin && {
            channel: origin.channel,
            trustTier: origin.trustTier,
            originLabel: origin.originLabel,
          }
        );
      }),
      validate: Effect.fn("TimerDelivery.validate")(function* (job, here) {
        const member = job.schedule.members.find((m) => m.environmentId === here);
        if (job.schedule.target) {
          if (job.schedule.target.environmentId === here)
            yield* shell(job.schedule.target.threadId);
        } else if (
          member &&
          (Option.isNone(yield* projects.getById(member.projectId)) ||
            !(yield* threads.isProviderInstanceEnabledForProject({
              projectId: member.projectId,
              instanceId: member.instanceId,
            })))
        ) {
          return yield* invalid("Timer project or provider unavailable.");
        }
      }),
      dispatch: Effect.fn("TimerDelivery.dispatch")(function* (job, here, due) {
        const key = occurrenceKey(job, due);
        yield* seed(job, key);
        const text = `[Bulletproof timer ${key}, due ${iso(due)}] Another host may also run this. Use ${key} as the idempotency key for effects.\n${job.schedule.prompt}`;
        const target = job.schedule.target;
        if (target) {
          if (target.environmentId !== here) return yield* invalid("Wrong timer destination.");
          return yield* send(target.threadId, key, text);
        }
        const member = job.schedule.members.find((m) => m.environmentId === here);
        if (!member) return yield* invalid("Missing timer member.");
        yield* launch
          .launch({
            commandId: CommandId.make(key),
            projectId: member.projectId,
            title: `Timer ${job.jobKey}`,
            titleRenamed: true,
            modelSelection: { instanceId: member.instanceId, model: member.model },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "auto" },
            initialMessage: {
              messageId: MessageId.make(key),
              scheduledTaskId: ScheduledTaskId.make(key),
              text,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.provideService(ScheduledDispatchRefusal, "refuse"));
      }),
      notify: Effect.fn("TimerDelivery.notify")(function* (job, due, text) {
        const key = `${occurrenceKey(job, due)}:notice`;
        yield* seed(job, key);
        yield* send(job.owner.threadId, key, text);
      }),
    });
  }),
);
