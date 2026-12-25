import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadRequestObservation } from "@t3tools/contracts/jones/threadResultDependency";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeDependencyStore } from "./DependencyStore.ts";
import * as Changes from "./DependencyChanges.ts";
import { terminalRun } from "./DependencyDuties.ts";
import { readAdmissionObservation } from "./AdmissionObservation.ts";
import { failedRunResult } from "./FailedRun.ts";
import { makeCommit } from "./Transactions.ts";
const encodeToken = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const FAILED_RUN_RECHECK_MS = 30_000;
/** How long a failover is given to continue a failed run before its request ends. */
const FAILED_RUN_GRACE_MS = 10 * 60_000;

export class RequestWatch extends Context.Service<
  RequestWatch,
  {
    readonly observe: (input: {
      readonly originEnvironmentId: string;
      readonly operationId: string;
      readonly targetThreadId?: ThreadId;
      readonly afterToken?: string | undefined;
      readonly fence?: boolean | undefined;
      readonly timeoutMs: number;
    }) => Effect.Effect<ThreadRequestObservation, OrchestratorMcpFailure>;
  }
>()("t3/jones/threadResultDependencies/RequestWatch") {}

const compiledIs1 = Schema.is(OrchestratorMcpFailure);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = makeDependencyStore(sql, makeJonesTablePresence(sql));
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const changes = yield* Changes.DependencyChanges;
  const mutate = makeCommit(sql, store, changes);
  const observe: RequestWatch["Service"]["observe"] = Effect.fn("RequestWatch.observe")(
    (input) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* store.available))
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Correlated result observation is unavailable.",
            });
          // The Jones subscription precedes all reads; event replay starts at a captured cursor.
          const subscription = yield* changes.subscribe;
          // One pending trigger is enough: each read sees everything recorded before it.
          const triggers = yield* Queue.sliding<void, Orchestrator.OrchestratorV2Error>(1);
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.runForEach(() => Queue.offer(triggers, undefined)),
            Effect.forkScoped,
          );
          const subscribed = new Set<ThreadId>();
          const continuations = new Set<string>();
          let rechecking = false;
          const read = Effect.gen(function* () {
            const { row: firstRow, admission } = yield* sql.withTransaction(
              Effect.gen(function* () {
                return {
                  row: yield* store.requestByOperation(
                    input.originEnvironmentId,
                    input.operationId,
                  ),
                  admission: yield* readAdmissionObservation(sql, input),
                };
              }),
            );
            let row = firstRow;
            const target = row?.targetThreadId ?? input.targetThreadId;
            if (target !== undefined && !subscribed.has(target)) {
              const cursor = yield* orchestrator.getThreadEventSequence(target);
              subscribed.add(target);
              yield* orchestrator
                .streamStoredEventsFrom({ threadId: target, afterSequence: cursor })
                .pipe(
                  // Streamed text and tool progress never change what this watch reads.
                  Stream.filter(
                    ({ event }) =>
                      event.type !== "node.updated" &&
                      event.type !== "turn-item.updated" &&
                      (event.type !== "message.updated" || event.payload.role === "user"),
                  ),
                  Stream.runForEach(() => Queue.offer(triggers, undefined)),
                  // A lost stream ends the wait, so the caller retries instead of waiting forever.
                  Effect.catch((error) => Queue.fail(triggers, error)),
                  Effect.forkScoped,
                );
              // The first request read may have preceded subscription; repeat it below.
              yield* Queue.offer(triggers, undefined);
            }
            const admissionStatus = admission?.status;
            let observation: ThreadRequestObservation["observation"] =
              admissionStatus === "held" || admissionStatus === "evaluating"
                ? "admission_held"
                : admissionStatus === "passed" ||
                    admissionStatus === "approved" ||
                    admissionStatus === "dispatching"
                  ? "admission_dispatching"
                  : "delivery_unknown";
            let state: ThreadRequestObservation["state"] = "pending";
            let outcome: ThreadRequestObservation["outcome"] = null;
            let result: string | null = null;
            let observedRun: unknown = null;
            if (row) {
              if (row.state !== "pending") {
                state = "answered";
                // The durable answer survives target pruning; no run read is needed to prove it.
                observation = "delivery_unknown";
                outcome = row.state;
                result = row.result;
              }
              if (row.state === "pending") {
                const { messageId, targetThreadId } = row;
                const records = yield* orchestrator.getThreadRecords(
                  targetThreadId,
                  ["messages", "runs", "runtimeRequests"],
                  { messageIds: [messageId] },
                );
                const message = records.messages.find((candidate) => candidate.id === messageId);
                let run = records.runs.find((candidate) => candidate.id === message?.runId);
                // Follow restarts for observation only. An unrelated or completed run never answers.
                while (run !== undefined) {
                  const next = records.runs.find(
                    (candidate) => candidate.restartContinuationOfRunId === run!.id,
                  );
                  if (!next) break;
                  run = next;
                }
                const continuationPending =
                  run && terminalRun(run.status)
                    ? yield* orchestrator.restartContinuationPending(run)
                    : false;
                observedRun = run ? [run.id, run.status, continuationPending] : null;
                observation = records.runtimeRequests.some(
                  (request) => request.status === "pending",
                )
                  ? "receiver_needs_owner"
                  : run?.status === "queued"
                    ? run.queueHeld === true
                      ? "queued_held"
                      : "queued"
                    : continuationPending || (run && !terminalRun(run.status))
                      ? "receiver_working"
                      : run?.status === "cancelled" || run?.status === "interrupted"
                        ? "receiver_stopped"
                        : "receiver_idle_unanswered";
                // A failed run will not answer, so once nothing is left to continue its work the
                // request ends with the failure. The requester decides whether to send again; this
                // never retries. A restart, a failover or a later run may still answer it.
                const failed = run?.status === "failed" && !continuationPending;
                // A later run's events wake this watch, so it is waited for without a limit.
                const working = records.runs.some(
                  (candidate) => !terminalRun(candidate.status) && candidate.queueHeld !== true,
                );
                const settling =
                  failed &&
                  !working &&
                  (yield* Clock.currentTimeMillis) -
                    (run?.completedAt == null ? 0 : DateTime.toEpochMillis(run.completedAt)) <
                    FAILED_RUN_GRACE_MS &&
                  (yield* orchestrator.delegatedTaskResultPending(targetThreadId));
                if (settling) {
                  // A failover that declines to continue records no event to wake this watch.
                  if (!rechecking) {
                    rechecking = true;
                    yield* Effect.sleep(FAILED_RUN_RECHECK_MS).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          rechecking = false;
                        }),
                      ),
                      Effect.andThen(Queue.offer(triggers, undefined)),
                      Effect.forkScoped,
                    );
                  }
                } else if (failed && !working && run !== undefined) {
                  const { turnItems } = yield* orchestrator.getThreadRecords(
                    targetThreadId,
                    ["turnItems"],
                    { turnItemRunIds: [run.id], turnItemTypes: ["error"] },
                  );
                  yield* mutate(
                    store.disposeRequests(
                      targetThreadId,
                      "dropped",
                      messageId,
                      failedRunResult(run, turnItems),
                    ),
                  );
                  row =
                    (yield* store.requestByOperation(
                      input.originEnvironmentId,
                      input.operationId,
                    )) ?? row;
                  if (row.state !== "pending") {
                    state = "answered";
                    observation = "delivery_unknown";
                    outcome = row.state;
                    result = row.result;
                    // Later reads answer from the row alone; this read must carry their token.
                    observedRun = null;
                  }
                }
                if (
                  run &&
                  terminalRun(run.status) &&
                  !continuations.has(run.id) &&
                  continuationPending
                ) {
                  continuations.add(run.id);
                  yield* orchestrator
                    .awaitRestartContinuation(run)
                    .pipe(Effect.andThen(Queue.offer(triggers, undefined)), Effect.forkScoped);
                }
              }
            } else if (admission?.status === "denied" || admission?.status === "cancelled") {
              state = "answered";
              outcome = admission.status === "denied" ? "refused" : "withdrawn";
              result =
                admission.status === "denied"
                  ? "The receiving environment refused admission."
                  : "The receiving request was withdrawn.";
            } else if (admission?.outcome !== undefined && admission.outcome !== null) {
              state = "answered";
              outcome = admission.outcome;
              result = admission.result;
              observation = "delivery_unknown";
            } else if (
              !admission &&
              (yield* store.fenced(input.originEnvironmentId, input.operationId))
            ) {
              state = "not_sent";
              outcome = "not_sent";
              result = "The operation was fenced before a request or admission was accepted.";
            }
            const value = {
              state,
              request: row ?? null,
              admissionId: admission?.id ?? null,
              observation,
              outcome,
              result,
            };
            return {
              ...value,
              token: encodeToken([
                row?.requestId,
                row?.state,
                row?.requesterReleased,
                admission,
                observedRun,
                observation,
              ]),
            } satisfies ThreadRequestObservation;
          });
          if (input.fence) {
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const request = yield* store.requestByOperation(
                  input.originEnvironmentId,
                  input.operationId,
                );
                const admissions =
                  yield* sql`SELECT 1 FROM jones_remote_admissions WHERE origin_environment_id = ${input.originEnvironmentId} AND operation_id = ${input.operationId}`;
                if (!request && admissions.length === 0)
                  yield* store.fence(input.originEnvironmentId, input.operationId);
              }),
            );
          }
          let current = yield* read;
          if (
            input.afterToken !== current.token ||
            current.state !== "pending" ||
            input.timeoutMs <= 0
          )
            return current;
          const next = Effect.gen(function* () {
            while (true) {
              yield* Queue.take(triggers);
              current = yield* read;
              if (current.token !== input.afterToken || current.state !== "pending") return current;
            }
          });
          return yield* next.pipe(
            Effect.timeoutOption(Duration.millis(input.timeoutMs)),
            Effect.map((value) => Option.getOrElse(value, () => current)),
          );
        }),
      ),
    Effect.mapError((error) =>
      compiledIs1(error)
        ? error
        : new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to observe the result request.",
          }),
    ),
  );
  return RequestWatch.of({ observe });
});
export const layer = Layer.effect(RequestWatch, make);
