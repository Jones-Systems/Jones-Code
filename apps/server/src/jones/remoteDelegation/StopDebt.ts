import type { NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { isPeerTransportFailure } from "../peerTransport/PeerMcpTransport.ts";
import { settledBackoffDelayMillis } from "./shared.ts";

/**
 * Why a linked task's Stop is not confirmed. The codes cross the link and are shown to agents, so
 * they name a condition only: never a path, a prompt or a provider's own words.
 */
const StopReason = Schema.Literals([
  // The receiver's proof, in the order it is checked. See StopScope.
  "missing_stop_row",
  "unsettled_effects",
  "lost_stop_effect",
  "pending_background_shells",
  "cursor_roster_unclosed",
  "live_turn_pending",
  "missing_terminal_settlement",
  "unstopped_remote_subtask",
  // The receiver could not tie the request to the run it names, or could not record the Stop.
  "birth_verification_failed",
  "missing_send_proof",
  "stop_not_recorded",
  "read_unavailable",
  // Seen by the sender.
  "peer_version_unsupported",
  "peer_unreachable",
  "stop_refused",
  "response_mismatch",
  /** An older receiver gives no reason, and a newer one can give a code unknown here. */
  "unreported",
  // Parked: no Stop is sent until the original link or target is back.
  "run_unattributed",
  "binding_unavailable",
  "link_unavailable",
  "link_replaced",
  "target_missing",
]);
export type StopReason = typeof StopReason.Type;
const isStopReason = Schema.is(StopReason);

/** Waiting does not change these. They are still retried, since an update or repair can. */
const SETTLED: ReadonlySet<StopReason> = new Set([
  "missing_stop_row",
  "lost_stop_effect",
  "missing_terminal_settlement",
  "birth_verification_failed",
  "missing_send_proof",
  "peer_version_unsupported",
  "response_mismatch",
]);

/** The message predates the reason and stays as it was for peers that read only it. */
export const unconfirmedStop = (message: string, reason: StopReason) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message,
    details: { delegatedTaskStop: { reason } },
  });

/** What a failed call says about the Stop, keeping none of the peer's own text. */
export const stopReasonOf = (error: OrchestratorMcpFailure): StopReason => {
  const reported = error.details?.delegatedTaskStop?.reason;
  if (isStopReason(reported)) return reported;
  if (isPeerTransportFailure(error)) return "peer_unreachable";
  return error.code === "capability_denied" ||
    error.code === "runtime_mode_escalation_denied" ||
    error.code === "interaction_mode_escalation_denied"
    ? "stop_refused"
    : "unreported";
};

/**
 * A finished task still owes its linked environment a Stop: one asked for after its result, or
 * the one its own cancel or interrupt implies.
 */
export const owesRemoteStop = (task: Pick<OrchestrationV2Subagent, "status" | "remoteChild">) =>
  task.remoteChild !== undefined &&
  (task.remoteChild.stoppedThere === false ||
    ((task.status === "cancelled" || task.status === "interrupted") &&
      task.remoteChild.stoppedThere !== true));

type Owed = Pick<OrchestrationV2RemoteTaskChild, "runId" | "stopCount">;

/**
 * Why each owed Stop is unconfirmed and when one that waiting will not fix may be tried again.
 * Kept in memory: a restart tries each once more and reports its cause again. A task's link
 * generation never changes, so its original run and Stop count name the Stop.
 */
export const makeStopDebt = Effect.sync(() => {
  interface Debt {
    readonly runId: RunId | undefined;
    readonly stopCount: number;
    readonly reported: Set<StopReason>;
    reason: StopReason;
    failures: number;
    nextAt: number;
  }
  const debts = new Map<NodeId, Debt>();
  const current = (taskId: NodeId, owed: Owed) => {
    const debt = debts.get(taskId);
    return debt?.runId === owed.runId && debt?.stopCount === (owed.stopCount ?? 0)
      ? debt
      : undefined;
  };
  return {
    /** Milliseconds before this exact Stop may be sent again. */
    wait: (taskId: NodeId, owed: Owed) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => Math.max(0, (current(taskId, owed)?.nextAt ?? 0) - now)),
      ),
    unconfirmed: Effect.fnUntraced(function* (taskId: NodeId, owed: Owed, reason: StopReason) {
      const debt: Debt = current(taskId, owed) ?? {
        runId: owed.runId,
        stopCount: owed.stopCount ?? 0,
        reported: new Set(),
        reason,
        failures: 0,
        nextAt: 0,
      };
      debts.set(taskId, debt);
      debt.reason = reason;
      if (SETTLED.has(reason)) {
        debt.failures += 1;
        const jitter = yield* Random.nextBetween(0.8, 1);
        debt.nextAt =
          (yield* Clock.currentTimeMillis) +
          Math.round(settledBackoffDelayMillis(debt.failures) * jitter);
      } else {
        debt.failures = 0;
        debt.nextAt = 0;
      }
      if (debt.reported.has(reason)) return;
      debt.reported.add(reason);
      yield* Effect.logWarning("remote-delegation.stop-unconfirmed", {
        taskId,
        originalRunId: debt.runId,
        stopCount: debt.stopCount,
        reason,
      });
    }),
    clear: (taskId: NodeId) => {
      debts.delete(taskId);
    },
    reason: (taskId: NodeId, owed: Owed) => current(taskId, owed)?.reason,
  } as const;
});
