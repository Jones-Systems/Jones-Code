import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { serverUpdateContinuationRun } from "../../orchestration-v2/ServerUpdateContinuationPolicy.ts";
import type { HostWorkSnapshot } from "../updates/followerPolicy.ts";
import { OVERNIGHT_RULES, overnightAgentCount, type OvernightWork } from "./policy.ts";

/** Reads a little further back than the rule needs, so the boundary itself is judged by the rule. */
const MESSAGE_LOOKBACK_MS = OVERNIGHT_RULES.messageIdleMs + 60_000;

/**
 * Agents a provider runs inside its own turn, and runs with no native turn yet. A subagent row can
 * stay open after its turn ends, so only rows of an unfinished run count; one whose own thread has
 * an unfinished run is already counted there. A background roster lists the same agents, so the
 * larger of the two counts is used.
 */
const readNativeAgents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly foreground: number;
    readonly background: number;
    readonly starting: number;
  }>`
    SELECT
      (SELECT COUNT(*) FROM orchestration_v2_projection_runs AS run
        JOIN orchestration_v2_projection_subagents AS agent
          ON agent.thread_id = run.thread_id AND agent.run_id = run.run_id
        WHERE run.status IN ('preparing', 'starting', 'running', 'waiting')
          AND agent.origin = 'provider_native'
          AND agent.status IN ('pending', 'running', 'waiting')
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS child
            WHERE child.thread_id = agent.child_thread_id
              AND child.status IN ('preparing', 'starting', 'running', 'waiting'))
      ) AS foreground,
      (SELECT COUNT(*) FROM orchestration_v2_projection_provider_threads AS provider,
          json_each(provider.payload_json, '$.pendingBackgroundTasks') AS task
        WHERE provider.status IN ('idle', 'active')
          AND json_extract(task.value, '$.kind') = 'subagent'
      ) AS background,
      (SELECT COUNT(*) FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing', 'starting')
      ) AS starting
  `;
  return {
    nativeSubagents: Math.max(row?.foreground ?? 0, row?.background ?? 0),
    startingRuns: row?.starting ?? 0,
  };
});

/**
 * The latest message a person sent from a client. Agents, delegated results and the server's own
 * follow-ups carry another sender or source. A scheduled task's prompt keeps its author's identity,
 * so its task ID tells it apart. The per-thread index bounds the read to recent rows.
 */
export const readLastPersonMessageAt = Effect.fn("UnattendedUpdates.readLastPersonMessageAt")(
  function* (now: number) {
    const sql = yield* SqlClient.SqlClient;
    const since = DateTime.formatIso(DateTime.makeUnsafe(now - MESSAGE_LOOKBACK_MS));
    const [row] = yield* sql<{ readonly sent_at: string | null }>`
      SELECT MAX(message.created_at) AS sent_at
      FROM orchestration_v2_projection_threads AS thread
      CROSS JOIN orchestration_v2_projection_messages AS message
        ON message.thread_id = thread.thread_id AND message.created_at >= ${since}
      WHERE message.role = 'user'
        AND json_extract(message.payload_json, '$.createdBy') = 'user'
        AND json_extract(message.payload_json, '$.creationSource') IN ('web', 'mobile')
        AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(message.payload_json, '$.senderThreadId') IS NULL
    `;
    return typeof row?.sent_at === "string"
      ? Option.getOrNull(Option.map(DateTime.make(row.sent_at), DateTime.toEpochMillis))
      : null;
  },
);

/** Running runs that the restart continuation of an update would leave behind. */
const countUnresumableRuns = Effect.fn("UnattendedUpdates.countUnresumableRuns")(function* (
  settings: ServerSettings,
) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStoreV2;
  const running = yield* sql<{ readonly run_id: string; readonly thread_id: string }>`
    SELECT run_id, thread_id FROM orchestration_v2_projection_runs WHERE status = 'running'
  `;
  let unresumable = 0;
  for (const { run_id, thread_id } of running) {
    const now = yield* DateTime.now;
    const resumed = yield* projections.getRuntimeRecoveryProjection(thread_id as ThreadId).pipe(
      Effect.map((projection) => serverUpdateContinuationRun(projection, settings, now)),
      // A thread that cannot be read cannot be proved to resume.
      Effect.orElseSucceed(() => undefined),
    );
    if (resumed?.id !== run_id) unresumable += 1;
  }
  return unresumable;
});

/**
 * Adds what the overnight rules need to a host work snapshot. The per-thread resume check runs only
 * when the count is within the limit, which also bounds it.
 */
export const readOvernightWork = Effect.fn("UnattendedUpdates.readOvernightWork")(function* (
  host: HostWorkSnapshot,
  settings: ServerSettings,
  now: number,
) {
  const native = yield* readNativeAgents;
  const counted = { ...host, ...native };
  const withinLimit = overnightAgentCount(counted) <= OVERNIGHT_RULES.maxAgents;
  return {
    ...counted,
    unresumableRuns: withinLimit ? yield* countUnresumableRuns(settings) : 0,
    lastPersonMessageAt: withinLimit ? yield* readLastPersonMessageAt(now) : null,
  } satisfies OvernightWork;
});

export const readOvernightAgentCount = Effect.fn("UnattendedUpdates.readAgentCount")(function* (
  host: HostWorkSnapshot,
) {
  return overnightAgentCount({ ...host, ...(yield* readNativeAgents) });
});
