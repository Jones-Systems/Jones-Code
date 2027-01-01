import {
  CommandId,
  NodeId,
  ThreadId,
  type EnvironmentId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
  REMOTE_FOLLOW_UP_RECEIPT_VERSION,
  OrchestratorMcpThreadSendReceiptLookupResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import { followUpOwnerRun } from "../../orchestration-v2/CommandPolicy.ts";
import { refuseUnsolicitedSupervision } from "../mcp/delegatedTaskSupervision/DelegatedTaskSupervision.ts";
import * as Store from "./IntentStore.ts";
import { runtimeModeRank, interactionModeRank } from "../../mcp/delegatedTaskModes.ts";
import { CancelRemoteAdmissionTool } from "../remoteAdmissionIntegration/tools.ts";
import { noEffectFailures } from "../threadResultDependencies/AdmissionObservation.ts";

/** Supplied by the authoritative command owner. The callback owns the SAME
 * parent command lock and SQLite transaction as dispatch, which must not reacquire
 * that lock. Neither method may run provider/network side effects in the callback.
 */
export class FollowUpCommandOwner extends Context.Service<
  FollowUpCommandOwner,
  {
    readonly inParentTransaction: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OrchestratorMcpFailure, R>;
    readonly assertParentCaller: (
      scope: Store.FollowUpEnvelope["scope"],
      runId: RunId,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly dispatch: (
      command: OrchestrationV2ServerCommand,
      reservationCaller?: Store.FollowUpEnvelope["scope"],
    ) => Effect.Effect<
      {
        readonly storedEvents: ReadonlyArray<{
          readonly event: { readonly type: string; readonly payload: unknown };
        }>;
      },
      OrchestratorMcpFailure
    >;
  }
>()("t3/jones/remoteDelegation/FollowUp/FollowUpCommandOwner") {}

export const receiptVersion = REMOTE_FOLLOW_UP_RECEIPT_VERSION;
export const FollowUpReceipt = OrchestratorMcpThreadSendReceiptLookupResult;
const CapabilityReceipt = Schema.Struct({ features: Schema.Record(Schema.String, Schema.Unknown) });
const pending = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Remote follow-up is durably pending exact receipt reconciliation. Do not resend or launch a replacement.",
  });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
export const invalidResultRequest = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Follow-ups to a finished delegated child return a new task handle. Use task_status instead of awaitResult.",
  });
type SendCapture = Store.FollowUpEnvelope["send"];
/** A steered message started no delegated task here, so the peer's task id has no local meaning. */
const withoutRemoteTask = ({
  taskId: _remoteTaskId,
  ...steered
}: OrchestratorMcpThreadSendResult): OrchestratorMcpThreadSendResult => steered;

const OLD_RECEIPT_INTERVAL_MS = 60 * 60_000;
const OLD_RECEIPT_AGE_MS = 72 * OLD_RECEIPT_INTERVAL_MS;
const MAX_OLD_PROBES_PER_SWEEP = 4;

// The existing serial sweep earns one lookup per unresolved row per hour.
// Keep only fractional credit after an outage, never a backlog of missed probes.
const makeOldReceiptSchedule = () => {
  let lastSweep: number | undefined;
  let credit = 0;
  let cursor: Pick<Store.FollowUpIntent, "createdAt" | "commandId"> | undefined;
  return (rows: readonly Store.FollowUpIntent[], now: number, startup: boolean) => {
    const oldest = rows[0];
    if (oldest === undefined) {
      lastSweep = undefined;
      credit = 0;
      cursor = undefined;
      return [];
    }
    const since = Date.parse(oldest.createdAt) + OLD_RECEIPT_AGE_MS;
    const elapsed = Math.max(0, now - Math.max(since, lastSweep ?? since));
    lastSweep = now;
    credit += Math.min(elapsed, OLD_RECEIPT_INTERVAL_MS) * rows.length;
    const count = startup
      ? 1
      : Math.min(MAX_OLD_PROBES_PER_SWEEP, Math.floor(credit / OLD_RECEIPT_INTERVAL_MS));
    credit = startup ? 0 : credit % OLD_RECEIPT_INTERVAL_MS;

    if (count === 0) return [];

    // Walk backwards through the store's (created_at, command_id) order. New
    // arrivals at the tail cannot keep us from wrapping, even as rows resolve.
    const previous = cursor;
    let index =
      previous === undefined
        ? Math.floor(((now % OLD_RECEIPT_INTERVAL_MS) * rows.length) / OLD_RECEIPT_INTERVAL_MS)
        : rows.findLastIndex(
            (row) =>
              row.createdAt < previous.createdAt ||
              (row.createdAt === previous.createdAt && row.commandId < previous.commandId),
          );
    const due: Store.FollowUpIntent[] = [];
    for (let i = 0; i < count; i++) {
      if (index < 0) index = rows.length - 1;
      const row = rows[index--]!;
      due.push(row);
      cursor = { createdAt: row.createdAt, commandId: row.commandId };
    }
    return due;
  };
};

export const make = Effect.gen(function* () {
  const store = yield* Store.makeFollowUps;
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* Threads.ThreadManagementService;
  const links = yield* Links.PeerLinks;
  const peers = yield* Peers.PeerMcpClient;
  const ownerOption = yield* Effect.serviceOption(FollowUpCommandOwner);
  const owner = () =>
    Effect.fromOption(ownerOption, () =>
      denied("Durable follow-up command transactions are unavailable; nothing was sent."),
    );
  const taskFor = (intent: Store.FollowUpIntent) =>
    threads.getThreadRecords(intent.envelope.request.parentThreadId, ["subagents"]).pipe(
      Effect.map(({ subagents }) => subagents.find((task) => task.id === intent.taskId)),
      Effect.mapError(pending),
    );
  // Using a link renews it in place. A removed or replaced one never comes back: nothing more
  // can be sent through it, and the receipts of what was sent went with it.
  const linkGone = (intent: Store.FollowUpIntent) =>
    links.currentGeneration(intent.envelope.environmentId).pipe(
      Effect.map(
        (generation) => Option.getOrUndefined(generation) !== intent.envelope.linkGeneration,
      ),
      Effect.mapError(pending),
    );
  const originalLink = Effect.fn("RemoteFollowUp.originalLink")(function* (
    intent: Store.FollowUpIntent,
  ) {
    if (yield* linkGone(intent)) return yield* pending();
  });
  const finishReservation = Effect.fn("RemoteFollowUp.finishReservation")(function* (
    intent: Store.FollowUpIntent,
    reason: string,
    status: "cancelled" | "interrupted" | "failed" = "cancelled",
  ) {
    const port = yield* owner();
    const task = yield* taskFor(intent);
    if (task?.result === null)
      yield* port.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`${intent.commandId}:release`),
        parentThreadId: intent.envelope.request.parentThreadId,
        taskId: task.id,
        status,
        result: reason,
      });
    yield* store.finish(intent.commandId, "denied");
  });
  const bind = Effect.fn("RemoteFollowUp.bind")(function* (intent: Store.FollowUpIntent) {
    const port = yield* owner();
    return yield* port.inParentTransaction(
      intent.envelope.request.parentThreadId,
      Effect.gen(function* () {
        const current = yield* store.get(intent.commandId);
        if (current === undefined || current.taskId === null || current.launched === null)
          return yield* pending();
        const sent = current.launched;
        if (sent.threadId !== current.envelope.send.arguments.threadId) return yield* pending();
        if (sent.delivery === "steered") {
          if (current.status === "pending")
            yield* finishReservation(
              current,
              "The message steered an existing run; no new delegated task was started.",
            );
          return withoutRemoteTask(sent);
        }
        // An in-place restart keeps the run's id, so the task it replaced still names that run.
        // Each owns its own attempt there: the receipt tells their answers apart.
        const inPlace = sent.delivery === "restarted" && sent.status !== "queued";
        if (!inPlace && sent.runId === current.envelope.previousRemoteRunId)
          return yield* pending();
        if (current.status !== "recorded") {
          if (current.status !== "pending") return yield* pending();
          const { subagents } = yield* threads
            .getThreadRecords(current.envelope.request.parentThreadId, ["subagents"])
            .pipe(Effect.mapError(pending));
          if (
            !inPlace &&
            subagents.some(
              (task) =>
                task.id !== current.taskId &&
                task.remoteChild?.environmentId === current.envelope.environmentId &&
                task.remoteChild.threadId === sent.threadId &&
                task.remoteChild.runId === sent.runId,
            )
          )
            return yield* pending();
          yield* port.dispatch({
            type: "delegated_task.remote.bind",
            commandId: CommandId.make(`${intent.commandId}:bind`),
            parentThreadId: current.envelope.request.parentThreadId,
            taskId: current.taskId,
            remoteChild: {
              environmentId: current.envelope.environmentId,
              threadId: sent.threadId,
              label: current.envelope.label,
              runId: sent.runId,
            },
            ...(sent.status === "queued" ? { queued: true } : {}),
          });
          // Core bind preserves a cancelled task's result and establishes stop debt.
          yield* store.finish(current.commandId, "recorded");
        }
        return { ...sent, taskId: current.taskId };
      }),
    );
  });
  const reconcile = Effect.fn("RemoteFollowUp.reconcile")(function* (intent: Store.FollowUpIntent) {
    if (intent.launched !== null) return yield* bind(intent);
    if (intent.status !== "pending")
      return yield* denied(
        "This follow-up reservation was released or stopped; the original key cannot send again.",
      );
    if (!intent.launchStarted) return yield* pending();
    if (yield* linkGone(intent)) {
      const { label, send, request } = intent.envelope;
      const unconfirmed = `The link to ${label} was removed or replaced before it confirmed this follow-up, so whether it arrived there is unconfirmed. It was not sent again. Read thread ${String(send.arguments.threadId)} there to check.`;
      const port = yield* owner();
      const ended = yield* port.inParentTransaction(
        request.parentThreadId,
        Effect.gen(function* () {
          const current = yield* store.get(intent.commandId);
          // The reply can still have been saved, or the task ended, a moment ago.
          if (current?.status !== "pending" || current.launched !== null) return false;
          yield* finishReservation(current, unconfirmed, "failed");
          return true;
        }),
      );
      return yield* ended ? denied(unconfirmed) : pending();
    }
    const capture = intent.envelope.send;
    const capabilities = yield* peers.call({
      environmentId: intent.envelope.environmentId,
      expectedGeneration: intent.envelope.linkGeneration,
      tool: "orchestrator_capabilities",
      arguments: {},
      limits: capture.limits,
      origin: capture.origin,
      success: CapabilityReceipt,
    });
    if (capabilities.features.remoteFollowUpReceiptVersion !== receiptVersion)
      return yield* pending();
    const receipt = yield* Peers.lookupSendReceipt(peers, {
      environmentId: intent.envelope.environmentId,
      expectedGeneration: intent.envelope.linkGeneration,
      origin: capture.origin,
      limits: capture.limits,
      request: {
        threadId: ThreadId.make(String(capture.arguments.threadId)),
        clientRequestId: String(capture.arguments.clientRequestId),
        requestDigest: intent.envelope.requestDigest,
      },
      success: FollowUpReceipt,
    });
    if (
      receipt.environmentId !== intent.envelope.environmentId ||
      receipt.threadId !== capture.arguments.threadId ||
      receipt.clientRequestId !== capture.arguments.clientRequestId ||
      receipt.requestDigest !== intent.envelope.requestDigest
    )
      return yield* pending();
    if (receipt.outcome === "accepted" && receipt.sent !== null) {
      const port = yield* owner();
      yield* port.inParentTransaction(
        intent.envelope.request.parentThreadId,
        store.accepted(intent.commandId, receipt.sent),
      );
      return yield* bind((yield* store.get(intent.commandId))!);
    }
    if (receipt.outcome === "rejected" && receipt.sent === null) {
      const port = yield* owner();
      yield* port.inParentTransaction(
        intent.envelope.request.parentThreadId,
        Effect.gen(function* () {
          const current = yield* store.get(intent.commandId);
          if (current?.status === "pending" && current.launched === null)
            yield* finishReservation(
              current,
              "The exact remote command was refused before acceptance.",
            );
        }),
      );
      return yield* denied(
        "The exact remote command was refused before acceptance; its reservation was released.",
      );
    }
    // Unknown/absent is never evidence of not applied, and never retries SEND.
    return yield* pending();
  });
  const prepare = Effect.fn("RemoteFollowUp.prepare")(function* (input: {
    readonly scope: McpInvocationScope;
    readonly environmentId: EnvironmentId;
    readonly capture: SendCapture;
    readonly requestDigest: string;
    readonly hasStableClientRequestId: boolean;
    readonly ordinaryBound?: Effect.Effect<boolean, OrchestratorMcpFailure>;
    readonly directSend?: {
      readonly requestDigest: string;
      readonly legacyFollowUpKey: string;
    };
    readonly targetCreatedAt: string;
    readonly targetModes: {
      readonly runtimeMode: Store.FollowUpEnvelope["send"]["limits"]["runtimeMode"];
      readonly interactionMode: Store.FollowUpEnvelope["send"]["limits"]["interactionMode"];
    };
  }) {
    const { scope, environmentId, capture } = input;
    if (scope.thread === undefined) return undefined;
    const parentThreadId = scope.thread.threadId;
    const caller = {
      environmentId: scope.environmentId,
      requestNamespace: scope.requestNamespace,
      thread: scope.thread,
    };
    const forwardedKey = String(capture.arguments.clientRequestId);
    const directKey = input.directSend === undefined ? undefined : forwardedKey;
    const directSendRecorded =
      directKey === undefined
        ? Effect.succeed(false)
        : store.directSendRecorded(environmentId, directKey);
    if (yield* directSendRecorded) return undefined;
    // Preserve local intent IDs and request bytes, including intents whose original
    // wire key was credential-scoped. New envelopes use the direct wire key.
    const intentKey = input.directSend?.legacyFollowUpKey ?? forwardedKey;
    const commandId = CommandId.make(
      `command:remote-followup-v1:${encodeURIComponent(scope.requestNamespace)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(intentKey)}`,
    );
    const request = {
      environmentId,
      arguments: { ...capture.arguments, clientRequestId: intentKey },
    };
    const findExisting = Effect.gen(function* () {
      const exact = yield* store.find(commandId, request);
      if (exact !== undefined) return exact;
      return yield* store.findByCallerKey(
        caller.environmentId,
        parentThreadId,
        forwardedKey,
        request,
      );
    });
    const existing = yield* findExisting;
    if (existing !== undefined) {
      const port = yield* owner();
      return yield* port.inParentTransaction(
        parentThreadId,
        Effect.gen(function* () {
          const replay = yield* findExisting;
          if (replay === undefined) return yield* pending();
          yield* port.assertParentCaller(caller, replay.envelope.request.parentRunId);
          return replay;
        }),
      );
    }
    if (capture.arguments.mode === "steer") return undefined;
    if (
      yield* store.pendingForTarget(
        scope.thread.threadId,
        environmentId,
        String(capture.arguments.threadId),
      )
    )
      return yield* pending();
    const parentTasks = threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError(pending),
    );
    const isThere = (task: Effect.Success<typeof parentTasks>[number]) =>
      task.origin === "app_owned" &&
      task.remoteChild?.environmentId === environmentId &&
      task.remoteChild.threadId === capture.arguments.threadId;
    // This marker routes future retries before intent lookup. Never leave one
    // behind for a caller that lost the key while inspecting the child or peer.
    const recordDirect = Effect.gen(function* () {
      if (directKey === undefined) return;
      if (input.ordinaryBound !== undefined && (yield* input.ordinaryBound)) return;
      if ((yield* findExisting) !== undefined) return yield* pending();
      yield* store.recordDirectSend(environmentId, directKey);
    });
    // A queue or restart can create separate work before the first child finishes.
    // A steer stays with its current task. An awaited send has its own result owner.
    const separateWork =
      capture.arguments.resultRequest === undefined &&
      (capture.arguments.mode === "queue" || capture.arguments.mode === "restart");
    const followUpNeeded = Effect.gen(function* () {
      if (yield* directSendRecorded) return false;
      const children = (yield* parentTasks).filter(isThere);
      if ((separateWork && children.length > 0) || children.some((task) => task.result !== null))
        return true;
      // Claim the direct route before transmission. A retry must keep it after the child settles.
      if (children.length > 0) yield* recordDirect;
      return false;
    });
    if (
      !(yield* directKey === undefined
        ? followUpNeeded
        : sql
            .withTransaction(followUpNeeded)
            .pipe(Effect.mapError((error) => (error._tag === "SqlError" ? pending() : error))))
    )
      return undefined;
    // The child can finish after forwarding validated awaitResult. A delegated
    // reservation has no result dependency and must never carry its descriptor.
    if (capture.arguments.resultRequest !== undefined) return yield* invalidResultRequest();
    if (!input.hasStableClientRequestId)
      return yield* denied(
        "Follow-ups require a stable clientRequestId before reservation; nothing was sent.",
      );
    let probedGeneration: string | undefined;
    if (directKey !== undefined && input.directSend !== undefined) {
      // A preceding version could send straight to a running child without leaving
      // a sender row. Consult the exact receiver receipt before reserving any work.
      const generation = yield* links
        .currentGeneration(environmentId)
        .pipe(Effect.mapError(pending));
      if (Option.isNone(generation)) return yield* pending();
      probedGeneration = generation.value;
      const capabilities = yield* peers.call({
        environmentId,
        expectedGeneration: generation.value,
        tool: "orchestrator_capabilities",
        arguments: {},
        limits: capture.limits,
        origin: capture.origin,
        success: CapabilityReceipt,
      });
      if (capabilities.features.remoteFollowUpReceiptVersion === receiptVersion) {
        const request = {
          threadId: ThreadId.make(String(capture.arguments.threadId)),
          clientRequestId: directKey,
          requestDigest: input.directSend.requestDigest,
        };
        const receipt = yield* Peers.lookupSendReceipt(peers, {
          environmentId,
          expectedGeneration: generation.value,
          origin: capture.origin,
          limits: capture.limits,
          request,
          success: FollowUpReceipt,
        });
        if (
          receipt.environmentId !== environmentId ||
          receipt.threadId !== request.threadId ||
          receipt.clientRequestId !== request.clientRequestId ||
          receipt.requestDigest !== request.requestDigest
        )
          return yield* pending();
        if (receipt.outcome === "accepted") {
          yield* sql
            .withTransaction(recordDirect)
            .pipe(Effect.mapError((error) => (error._tag === "SqlError" ? pending() : error)));
          return { replayedSend: receipt.sent } as const;
        }
        if (receipt.outcome === "rejected")
          return yield* denied("The peer refused the original send; no follow-up was reserved.");
      }
    }
    const port = yield* owner();
    return yield* port.inParentTransaction(
      scope.thread.threadId,
      Effect.gen(function* () {
        if (input.ordinaryBound !== undefined && (yield* input.ordinaryBound)) return undefined;
        if (yield* directSendRecorded) return undefined;
        const replay = yield* findExisting;
        if (replay !== undefined) {
          yield* port.assertParentCaller(caller, replay.envelope.request.parentRunId);
          return replay;
        }
        const outstanding = yield* store.pendingForTarget(
          scope.thread!.threadId,
          environmentId,
          String(capture.arguments.threadId),
        );
        if (outstanding !== undefined) return yield* pending();
        const parent = yield* threads
          .getThreadRecords(scope.thread!.threadId, ["runs", "subagents"], {
            runStatuses: Threads.ACTIVE_RUN_STATUSES,
            includeLatestExecutedRun: true,
          })
          .pipe(Effect.mapError(pending));
        const run = followUpOwnerRun(parent.runs);
        const siblings = parent.subagents.filter(isThere);
        if (!separateWork && !siblings.some((task) => task.result !== null))
          return yield* pending();
        const previous = siblings.toSorted(
          (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
        )[0];
        if (
          parent.thread.archivedAt !== null ||
          parent.thread.deletedAt !== null ||
          run?.rootNodeId == null ||
          run.providerInstanceId !== scope.thread!.providerInstanceId ||
          previous === undefined ||
          previous.model === null ||
          previous.driver !== "remote" ||
          previous.remoteChild?.runId === undefined
        )
          return yield* denied(
            "Follow-up requires the current owning parent run and its finished child; nothing was sent.",
          );
        if (
          !separateWork &&
          previous.result === null &&
          !(yield* store.isRecordedTask(previous.id))
        )
          return yield* pending();
        yield* port.assertParentCaller(caller, run.id);
        yield* refuseUnsolicitedSupervision(parent.thread, input.targetModes);
        const link = yield* links.get(environmentId).pipe(Effect.mapError(pending));
        const generation = yield* links
          .currentGeneration(environmentId)
          .pipe(Effect.mapError(pending));
        if (
          Option.isNone(link) ||
          Option.isNone(generation) ||
          (probedGeneration !== undefined && generation.value !== probedGeneration) ||
          DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)
        )
          return yield* denied("The original child link is unavailable; nothing was sent.");
        const envelope: Store.FollowUpEnvelope = {
          kind: "remote-followup/v1",
          scope: caller,
          environmentId,
          linkedAt: DateTime.formatIso(link.value.linkedAt),
          label: link.value.label,
          previousTaskId: previous.id,
          previousRemoteRunId: previous.remoteChild!.runId,
          linkGeneration: generation.value,
          requestDigest: input.requestDigest,
          targetCreatedAt: input.targetCreatedAt,
          send: {
            ...capture,
            arguments: { ...capture.arguments, expectedThreadCreatedAt: input.targetCreatedAt },
          },
          request: {
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId: parent.thread.id,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId,
            task: String(capture.arguments.message),
            ...(previous.title === null ? {} : { title: previous.title }),
            driver: previous.driver,
            modelSelection: previous.modelSelection ?? {
              instanceId: previous.providerInstanceId,
              model: previous.model,
            },
            completionWake: "always",
          },
        };
        yield* store.prepare(commandId, request, envelope);
        // Pending until the bind knows whether the run there started or queued.
        const recorded = yield* port.dispatch(
          { ...envelope.request, queued: true },
          envelope.scope,
        );
        const event = recorded.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        )?.event;
        const taskId =
          event !== undefined &&
          typeof event.payload === "object" &&
          event.payload !== null &&
          "id" in event.payload &&
          typeof event.payload.id === "string"
            ? NodeId.make(event.payload.id)
            : undefined;
        if (taskId === undefined || taskId === previous.id) return yield* pending();
        yield* store.reserved(commandId, taskId);
        return (yield* store.get(commandId))!;
      }),
    );
  });
  const send = Effect.fn("RemoteFollowUp.send")(function* (
    intent: Store.FollowUpIntent,
    network: (
      capture: SendCapture,
      generation: string,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>,
  ) {
    if (intent.launched !== null || intent.launchStarted || intent.status !== "pending")
      return yield* reconcile(intent);
    if (intent.envelope.send.arguments.resultRequest !== undefined)
      return yield* invalidResultRequest();
    const port = yield* owner();
    yield* originalLink(intent);
    const capabilities = yield* peers.call({
      environmentId: intent.envelope.environmentId,
      expectedGeneration: intent.envelope.linkGeneration,
      tool: "orchestrator_capabilities",
      arguments: {},
      limits: intent.envelope.send.limits,
      origin: intent.envelope.send.origin,
      success: CapabilityReceipt,
    });
    if (
      capabilities.features.remoteFollowUpSendVersion !== receiptVersion ||
      capabilities.features.remoteFollowUpReceiptVersion !== receiptVersion
    )
      return yield* denied(
        "The peer cannot fence follow-ups to the captured thread generation; nothing was sent. The reservation remains held.",
      );
    const admitted = yield* port.inParentTransaction(
      intent.envelope.request.parentThreadId,
      Effect.gen(function* () {
        // Another caller can claim this key while our capability probe is in flight.
        // Do not release that caller's reservation, even when Stop already ended the task.
        const current = yield* store.get(intent.commandId);
        if (
          current?.status !== "pending" ||
          current.launchStarted ||
          current.launched !== null ||
          current.taskId === null ||
          current.taskId !== intent.taskId
        )
          return false;
        yield* originalLink(current);
        const task = yield* taskFor(current);
        if (yield* store.stoppedAfterReservation(current)) {
          yield* finishReservation(current, "Stopped with its parent.", "interrupted");
          return false;
        }
        const parent = yield* threads
          .getThreadRecords(current.envelope.request.parentThreadId, ["runs"], {
            runStatuses: Threads.ACTIVE_RUN_STATUSES,
            includeLatestExecutedRun: true,
          })
          .pipe(Effect.mapError(pending));
        const run = followUpOwnerRun(parent.runs);
        if (
          task === undefined ||
          task.result !== null ||
          run?.id !== current.envelope.request.parentRunId ||
          parent.thread.archivedAt !== null ||
          parent.thread.deletedAt !== null ||
          runtimeModeRank(current.envelope.send.limits.runtimeMode) >
            runtimeModeRank(parent.thread.runtimeMode) ||
          interactionModeRank(current.envelope.send.limits.interactionMode) >
            interactionModeRank(parent.thread.interactionMode)
        ) {
          if (task !== undefined)
            yield* finishReservation(current, "Follow-up cancelled before SEND.");
          return false;
        }
        const authority = yield* port
          .assertParentCaller(current.envelope.scope, current.envelope.request.parentRunId)
          .pipe(Effect.result);
        if (Result.isFailure(authority)) {
          if (Threads.isActiveRun(run) || authority.failure.code !== "capability_denied")
            return yield* authority.failure;
          yield* finishReservation(current, "The parent no longer owns this unstarted follow-up.");
          return false;
        }
        return yield* store.beginSend(current.commandId, current.taskId);
      }),
    );
    if (!admitted) return yield* pending();
    // No retry/fork around SEND. The committed marker survives timeout, Stop,
    // crash, interrupted response and accepted-response persistence failure.
    const sent = yield* network(intent.envelope.send, intent.envelope.linkGeneration).pipe(
      Effect.tapError(
        Effect.fnUntraced(function* (error) {
          if (error.remoteAdmission === undefined) {
            if (noEffectFailures.has(error.code))
              yield* port.inParentTransaction(
                intent.envelope.request.parentThreadId,
                Effect.gen(function* () {
                  const current = yield* store.get(intent.commandId);
                  if (current?.status === "pending" && current.launched === null)
                    yield* finishReservation(current, error.message);
                }),
              );
            return;
          }
          yield* port.inParentTransaction(
            intent.envelope.request.parentThreadId,
            store.admission(intent.commandId, error.remoteAdmission),
          );
          const current = yield* store.get(intent.commandId);
          // The original cancellation may have run before this admission was known.
          if (current?.status === "pending" && (yield* taskFor(current))?.result != null)
            yield* recoverOne(current).pipe(Effect.ignore);
        }),
      ),
    );
    yield* port.inParentTransaction(
      intent.envelope.request.parentThreadId,
      store.accepted(intent.commandId, sent),
    );
    return yield* bind((yield* store.get(intent.commandId))!);
  });
  const recoverOne = Effect.fn("RemoteFollowUp.recoverOne")(function* (
    intent: Store.FollowUpIntent,
  ) {
    if (!intent.launchStarted && intent.launched === null) {
      // A crashed pre-SEND reservation can be safely cancelled, never auto-sent.
      const port = yield* owner();
      yield* port.inParentTransaction(
        intent.envelope.request.parentThreadId,
        Effect.gen(function* () {
          const current = yield* store.get(intent.commandId);
          if (current?.status === "pending" && !current.launchStarted && current.launched === null)
            yield* finishReservation(
              current,
              "Recovered an unstarted follow-up reservation; nothing was sent.",
            );
        }),
      );
      return;
    }
    if (
      (yield* taskFor(intent))?.result != null &&
      intent.admission != null &&
      intent.launched === null &&
      !(yield* linkGone(intent))
    ) {
      const capture = intent.envelope.send;
      const withdrawn = yield* peers
        .call({
          environmentId: intent.envelope.environmentId,
          expectedGeneration: intent.envelope.linkGeneration,
          tool: CancelRemoteAdmissionTool.name,
          arguments: { id: intent.admission.id, bindingDigest: intent.admission.bindingDigest },
          limits: capture.limits,
          origin: capture.origin,
          success: CancelRemoteAdmissionTool.successSchema,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        withdrawn !== undefined &&
        withdrawn.id === intent.admission.id &&
        withdrawn.bindingDigest === intent.admission.bindingDigest &&
        (withdrawn.status === "cancelled" || withdrawn.status === "denied")
      ) {
        const port = yield* owner();
        const closed = yield* port.inParentTransaction(
          intent.envelope.request.parentThreadId,
          Effect.gen(function* () {
            const current = yield* store.get(intent.commandId);
            if (
              current?.status !== "pending" ||
              current.launched !== null ||
              current.admission?.id !== withdrawn.id ||
              current.admission.bindingDigest !== withdrawn.bindingDigest
            )
              return false;
            yield* store.finish(intent.commandId, "stopped");
            return true;
          }),
        );
        if (closed) return;
      }
    }
    return yield* reconcile(intent);
  });
  const resumeStopped = Effect.fn("RemoteFollowUp.resumeStopped")(function* (taskId: NodeId) {
    const intent = yield* store.byTask(taskId);
    if (intent?.status === "pending") yield* recoverOne(intent);
  });
  const oldReceiptsDue = makeOldReceiptSchedule();
  const recoveryBatch = Effect.fn("RemoteFollowUp.recoveryBatch")(function* (olderThanMs?: number) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const prompt: Store.FollowUpIntent[] = [];
    const old: Store.FollowUpIntent[] = [];
    for (const row of yield* store.pending) {
      const age = now - Date.parse(row.createdAt);
      if (olderThanMs !== undefined) {
        if (row.taskId === null || age < olderThanMs) continue;
        // An unsent reservation waits for its own call, unless its link can never carry it.
        if (
          !row.launchStarted &&
          row.launched === null &&
          !(yield* linkGone(row).pipe(Effect.orElseSucceed(() => false)))
        )
          continue;
      }
      if (row.launchStarted && row.launched === null && age >= OLD_RECEIPT_AGE_MS) {
        // A held admission may still need immediate withdrawal after Stop.
        if (
          row.admission == null ||
          (yield* taskFor(row).pipe(Effect.orElseSucceed(() => undefined)))?.result == null
        ) {
          old.push(row);
          continue;
        }
      }
      prompt.push(row);
    }
    return prompt.concat(oldReceiptsDue(old, now, olderThanMs === undefined));
  });
  return {
    byTask: store.byTask,
    answerGeneration: store.answerGeneration,
    recordAnswer: store.recordAnswer,
    prepare,
    send,
    reconcile,
    isRecordedTask: store.isRecordedTask,
    resumeStopped,
    // Foreground status can reconcile an uncertain receipt without replaying SEND
    // or treating a live, unstarted reservation as a startup orphan.
    refresh: Effect.fn("RemoteFollowUp.refresh")(function* (taskId: NodeId) {
      const row = yield* store.byTask(taskId);
      if (row === undefined) return undefined;
      if (row.status === "pending" && (row.launchStarted || row.launched !== null))
        yield* recoverOne(row).pipe(Effect.ignore);
      return yield* taskFor(row);
    }),
    /**
     * Recovers pending sends by binding a saved answer or looking up its exact receipt.
     * A recent send is left to its own call. Recovery never sends again.
     */
    reconcileUncertain: Effect.fn("RemoteFollowUp.reconcileUncertain")(function* (
      olderThanMs: number,
    ) {
      const bound: Array<{ readonly parentThreadId: ThreadId; readonly taskId: NodeId }> = [];
      for (const row of yield* recoveryBatch(olderThanMs)) {
        const recovered = yield* recoverOne(row).pipe(Effect.orElseSucceed(() => undefined));
        if (recovered?.taskId !== undefined)
          bound.push({
            parentThreadId: row.envelope.request.parentThreadId,
            taskId: recovered.taskId,
          });
      }
      return bound;
    }),
    cancel: Effect.fn("RemoteFollowUp.cancel")(function* (
      taskId: NodeId,
      commandId: CommandId,
      reason?: string,
    ) {
      const intent = yield* store.byTask(taskId);
      if (intent === undefined) return false;
      const port = yield* owner();
      yield* port.inParentTransaction(
        intent.envelope.request.parentThreadId,
        port.dispatch({
          type: "delegated_task.remote.complete",
          commandId,
          parentThreadId: intent.envelope.request.parentThreadId,
          taskId,
          status: "cancelled",
          result: reason ?? "Cancelled; exact remote reconciliation and stop debt remain pending.",
        }),
      );
      yield* resumeStopped(taskId).pipe(Effect.ignore);
      return true;
    }),
    start: recoveryBatch().pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            recoverOne(row).pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Remote follow-up remains pending exact reconciliation", {
                  commandId: row.commandId,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
    ),
  };
});
