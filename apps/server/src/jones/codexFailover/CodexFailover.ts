import {
  CommandId,
  EventId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Switch from "../../orchestration-v2/ProviderSwitchService.ts";
import * as Locks from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { isBufferedProviderNotification } from "../../orchestration-v2/NotificationMailbox.ts";
import type {
  RecordedLifecycleEvent,
  RecordedRun,
  RecordedStoredLifecycleEvent,
} from "../../orchestration-v2/RecordedTypes.ts";
import * as Registry from "../../provider/ProviderRegistry.ts";
import * as Settings from "../../serverSettings.ts";
import { rebindPreAdmissionRun } from "../threadConfiguration/ownerSelection.ts";
import { selectionAdmissionReason } from "../threadConfiguration/selectionAdmission.ts";
import { readmitCodexFailoverTarget, selectCodexFailoverTarget } from "./CodexFailoverAdmission.ts";
import {
  codexFailoverChain,
  codexFailoverEligibility,
  codexFailoverFollowerSelection,
  codexFailoverPostSwitchEligible,
  latestCodexExecutedRun,
} from "./CodexFailoverEligibility.ts";
import * as Store from "./CodexFailoverStore.ts";
import * as Lineage from "./CodexFailoverLineage.ts";
import {
  changesContent,
  leavesMessageWaiting,
  make as makeAccountChoices,
  sentAccountChoice,
} from "./MessageAccountChoice.ts";

// Queued edits and account moves share one version clock, even within a millisecond or after clock rollback.
export const nextMessageVersion = (previous: DateTime.Utc, now: DateTime.Utc) =>
  DateTime.max(now, DateTime.add(previous, { milliseconds: 1 }));

const prefix = "jones:codex-failover:";
export const settlesTurnItem = (stored: RecordedStoredLifecycleEvent): boolean =>
  stored.event.type === "turn-item.updated" &&
  !String(stored.commandId).startsWith("command:runtime-reconcile:") &&
  turnItemUpdateCanEndBackgroundWork(stored.event.payload);
type Command = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
type QueuedEdit = Extract<OrchestrationV2ServerCommand, { readonly type: "queued-run.edit" }>;
type Envelope = {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly commandType: string;
  readonly events: ReadonlyArray<RecordedLifecycleEvent>;
};
export class CodexFailoverError extends Schema.TaggedError<CodexFailoverError>()(
  "CodexFailoverError",
  {
    reason: Schema.Literals(["state_unavailable", "switch_refused", "continuation_refused"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Codex account failover could not be admitted.";
  }
}
export interface CodexFailoverCommitContext {
  readonly revalidate?: (
    input: Envelope,
  ) => Effect.Effect<ReadonlyArray<RecordedLifecycleEvent>, CodexFailoverError>;
  /** Runs after projection application, within the same transaction as the receipt. */
  readonly accept?: (input: Envelope) => Effect.Effect<void, CodexFailoverError>;
}
export interface CodexFailoverHooks {
  /** Only newly recorded evidence has an imminent failure reaction. A deferred decision needs a visible hold. */
  readonly queueDecision: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<"recorded" | "deferred" | "failed" | "continued", CodexFailoverError>;
  readonly afterFailedRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<void, CodexFailoverError>;
  /** Returns the thread and each native ancestor whose held result this may have released. */
  readonly afterChildWorkSettled: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, CodexFailoverError>;
  readonly queuedSelection: (
    threadId: ThreadId,
    run: RecordedRun,
  ) => Effect.Effect<ModelSelection | null, CodexFailoverError>;
  /**
   * The selection for a steer its run never read. One that inherited its account goes where
   * failover took the conversation. A picked account, or one with no record, stays.
   */
  readonly followUpSelection: (
    message: { readonly messageId: MessageId; readonly sourceRunId: RunId },
    projection: Pick<Projection, "thread" | "runs">,
    requested: ModelSelection,
  ) => Effect.Effect<ModelSelection, CodexFailoverError>;
  /** Whether this edit could replace a version of its message that its client never saw. */
  readonly isOutdatedEdit: (
    edit: QueuedEdit,
    message: OrchestrationV2ConversationMessage,
  ) => Effect.Effect<boolean, CodexFailoverError>;
  /** The selection an edit saves. Without a pick, the message keeps the account it has now. */
  readonly editedSelection: (
    edit: QueuedEdit,
    run: RecordedRun,
    current: ModelSelection,
  ) => Effect.Effect<ModelSelection, CodexFailoverError>;
  readonly continuationSourceRunId: (command: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<RunId | undefined, CodexFailoverError>;
  readonly holdsChildResult: (
    threadId: ThreadId,
    run: RecordedRun | null | undefined,
    taskId?: NodeId,
    ownedRunIds?: ReadonlySet<RunId>,
  ) => Effect.Effect<boolean, CodexFailoverError>;
  readonly commitContext: (command: {
    readonly type: string;
    readonly commandId: CommandId;
    readonly threadId?: ThreadId;
  }) => CodexFailoverCommitContext | undefined;
  readonly recoverCodexFailover: Effect.Effect<void>;
}
export interface CodexFailoverPorts {
  readonly recoverCodexFailover?: Effect.Effect<void>;
}
const isCodexFailoverError = Schema.is(CodexFailoverError);
const unavailable = (cause: unknown) =>
  new CodexFailoverError({ reason: "state_unavailable", cause });
const blocking = (run: RecordedRun) =>
  ["preparing", "starting", "running", "waiting"].includes(run.status);
const fields = [
  "runs",
  "attempts",
  "providerThreads",
  "providerTurns",
  "providerSessions",
  "runtimeRequests",
  "turnItems",
  "subagents",
  "messages",
] as const;
type Follower = { readonly run: RecordedRun; readonly selection: ModelSelection };
type Projection = Projections.ProjectionRecords<(typeof fields)[number]>;

/** All dispatch callbacks skip lock acquisition; the caller already owns the thread lock. */
export const make = Effect.fn("CodexFailover.make")(function* <DispatchError, QueueError>(input: {
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<unknown, DispatchError>;
  readonly queueAfterFailure: (threadId: ThreadId, runId: RunId) => Effect.Effect<void, QueueError>;
}) {
  const projections = yield* Projections.ProjectionStoreV2;
  const sink = yield* Sink.EventSinkV2;
  const receipts = yield* Receipts.CommandReceiptStoreV2;
  const locks = yield* Locks.ThreadCommandExecutor;
  const transitions = yield* Switch.ProviderSwitchServiceV2;
  const settings = yield* Settings.ServerSettingsService;
  const adapters = yield* Adapters.ProviderAdapterRegistryV2;
  const registry = yield* Effect.serviceOption(Registry.ProviderRegistry);
  const fs = yield* FileSystem.FileSystem;
  const store = yield* Store.make;
  const choices = makeAccountChoices(yield* SqlClient.SqlClient);
  const lineage = yield* Lineage.make();
  const enabled = Option.isSome(registry);
  const snapshot = (threadId: ThreadId) => projections.getThreadRecords(threadId, fields);
  const metadata = Effect.fn("CodexFailover.metadata")(function* () {
    return yield* Effect.forEach(yield* adapters.list(), (instanceId) =>
      Effect.gen(function* () {
        // Missing continuation metadata is unknown, never proof of shared native history.
        if (adapters.getMetadata === undefined) return null;
        const value = yield* Effect.option(adapters.getMetadata(instanceId));
        return Option.isSome(value) ? { instanceId, ...value.value } : null;
      }),
    ).pipe(Effect.map((rows) => rows.filter((row) => row !== null)));
  });
  const facts = Effect.fn("CodexFailover.facts")(function* (
    projection: Projection,
    runId: RunId,
    startup = false,
  ) {
    const origin = projection.runs.find((run) => run.id === runId);
    const provider = projection.providerThreads.find((row) => row.id === origin?.providerThreadId);
    const worktreePresent =
      projection.thread.worktreePath !== null
        ? yield* fs.exists(projection.thread.worktreePath)
        : origin?.workspacePreparation?.type !== "worktree";
    return {
      driver: provider?.driver,
      stopped: projection.turnItems.some(
        (item) => item.runId === runId && item.type === "run_interrupt_request",
      ),
      pendingRequest: projection.runtimeRequests.some((request) => request.status === "pending"),
      sourceQuiet: yield* lineage.sourceQuiet(projection, origin?.providerThreadId),
      worktreePresent,
      now: DateTime.toEpochMillis(yield* DateTime.now),
      startup,
    };
  });
  const admission = Effect.fn("CodexFailover.admission")(function* (
    projection: Projection,
    savedSelection: ModelSelection,
    continuationSelection: ModelSelection,
  ) {
    return {
      providers: Option.isSome(registry) ? yield* registry.value.getProviders : [],
      settings: yield* settings.getSettings,
      projectId: projection.thread.projectId,
      metadata: yield* metadata(),
      savedSelection,
      continuationSelection,
      now: DateTime.toEpochMillis(yield* DateTime.now),
      plan: (selection: ModelSelection) =>
        transitions.plan({ projection, targetModelSelection: selection }),
    };
  });
  const postSwitch = Effect.fn("CodexFailover.postSwitch")(function* (
    step: Store.CodexFailoverStep,
    projection: Projection,
  ) {
    const events = yield* sink
      .readByCommandId({ commandId: step.switchCommandId })
      .pipe(Stream.runCollect);
    const switched = events.find(
      (stored) =>
        stored.event.type === "thread.provider-switched" && stored.event.threadId === step.threadId,
    );
    const target = yield* readmitCodexFailoverTarget(
      yield* admission(projection, step.savedSelection, step.continuationSelection),
    );
    return codexFailoverPostSwitchEligible({
      projection,
      step,
      selectionRevision: yield* store.selectionRevision(step.threadId),
      switchSequence: switched?.sequence ?? null,
      facts: {
        ...(yield* facts(projection, step.originRunId)),
        blockingRun: projection.runs.some(blocking),
      },
      targetAdmitted: target !== null,
    });
  });
  const continuation = (step: Store.CodexFailoverStep): Command => ({
    type: "message.dispatch",
    commandId: step.continueCommandId,
    threadId: step.threadId,
    messageId: step.continueMessageId,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
    modelSelection: step.continuationSelection,
    modelSelectionExplicit: true,
  });
  const abandon = Effect.fn("CodexFailover.abandon")(function* (step: Store.CodexFailoverStep) {
    yield* store.setStepStatus(
      step.switchCommandId,
      "abandoned",
      DateTime.formatIso(yield* DateTime.now),
    );
  });
  const dispatchContinuation = Effect.fn("CodexFailover.dispatchContinuation")(function* (
    step: Store.CodexFailoverStep,
  ) {
    const receipt = yield* receipts.getByCommandId(step.continueCommandId);
    if (Option.isSome(receipt)) {
      if (receipt.value.threadId === step.threadId && receipt.value.status === "accepted")
        yield* store.setStepStatus(
          step.switchCommandId,
          "continued",
          DateTime.formatIso(yield* DateTime.now),
        );
      else yield* abandon(step);
      return;
    }
    const result = yield* Effect.exit(input.dispatch(continuation(step)));
    if (result._tag === "Failure") yield* abandon(step);
  });
  const evaluate = Effect.fn("CodexFailover.evaluate")(function* (
    evidence: Store.CodexFailoverEvidenceRecord,
    startup = false,
  ) {
    const projection = yield* snapshot(evidence.threadId);
    const result = codexFailoverEligibility({
      projection,
      evidence,
      facts: yield* facts(projection, evidence.runId, startup),
    });
    const now = yield* DateTime.now;
    const updatedAt = DateTime.formatIso(now);
    if (result.type === "defer") {
      yield* store.markEvidence(evidence.providerTurnId, { state: "deferred", updatedAt });
      return;
    }
    if (result.type === "skip") {
      yield* store.markEvidence(evidence.providerTurnId, {
        state: "decided",
        decision: result.reason,
        updatedAt,
      });
      return;
    }
    const origin = projection.runs.find((run) => run.id === evidence.runId)!;
    const predecessor = yield* store.getStepByContinueMessage(origin.userMessageId);
    const steps = yield* store.listChainSteps(predecessor?.chainRootRunId ?? origin.id);
    const chain = codexFailoverChain({
      threadId: evidence.threadId,
      origin,
      steps,
      usageResets: yield* store.listUnexpiredUsageResets(evidence.threadId, updatedAt),
      now: DateTime.toEpochMillis(now),
    });
    const target = yield* selectCodexFailoverTarget({
      ...(yield* admission(projection, projection.thread.modelSelection, origin.modelSelection)),
      visited: chain.visited,
    });
    if (target === null) {
      yield* store.markEvidence(evidence.providerTurnId, {
        state: "decided",
        decision: "exhausted",
        updatedAt,
      });
      return;
    }
    const step: Store.CodexFailoverStep = {
      switchCommandId: CommandId.make(`${prefix}${origin.id}:switch`),
      threadId: evidence.threadId,
      chainRootRunId: chain.chainRootRunId,
      originRunId: origin.id,
      originProviderTurnId: evidence.providerTurnId,
      sourceInstanceId: evidence.providerInstanceId,
      sourceFailure: evidence.disposition,
      sourceResetAt:
        evidence.disposition === "usage_limit"
          ? (latestRootProviderFailure(origin, projection.turnItems)?.resetAt ?? null)
          : null,
      targetInstanceId: target.savedSelection.instanceId,
      ...target,
      continueCommandId: CommandId.make(`${prefix}${origin.id}:continue`),
      continueMessageId: MessageId.make(`codex-failover:${origin.id}`),
      status: "switched",
      createdAt: updatedAt,
      updatedAt,
    };
    const switched = yield* sink.commitCommand({
      commandId: step.switchCommandId,
      threadId: step.threadId,
      commandType: "jones.codex-failover.switch",
      acceptedAt: now,
      events: [],
      effects: [],
      codexFailover: {
        revalidate: Effect.fn("CodexFailover.revalidateSwitch")(
          function* () {
            const currentEvidence = yield* store.getEvidence(evidence.providerTurnId);
            const current = yield* snapshot(step.threadId);
            if (
              currentEvidence === null ||
              currentEvidence.state === "decided" ||
              codexFailoverEligibility({
                projection: current,
                evidence: currentEvidence,
                facts: yield* facts(current, origin.id, startup),
              }).type !== "eligible" ||
              !modelSelectionsEqual(
                current.thread.modelSelection,
                projection.thread.modelSelection,
              ) ||
              !(yield* readmitCodexFailoverTarget(
                yield* admission(current, step.savedSelection, step.continuationSelection),
              ))
            )
              return yield* new CodexFailoverError({ reason: "switch_refused" });
            if (
              !(yield* store.insertStep(step)) ||
              !(yield* store.markEvidence(evidence.providerTurnId, {
                state: "decided",
                decision: "switched",
                updatedAt,
              }))
            )
              return yield* new CodexFailoverError({ reason: "switch_refused" });
            return [
              {
                id: EventId.make(`${step.switchCommandId}:event`),
                type: "thread.provider-switched" as const,
                threadId: step.threadId,
                providerInstanceId: step.targetInstanceId,
                occurredAt: now,
                payload: {
                  ...current.thread,
                  modelSelection: step.savedSelection,
                  providerInstanceId: step.targetInstanceId,
                  updatedAt: now,
                },
              },
            ];
          },
          Effect.mapError((cause) => (isCodexFailoverError(cause) ? cause : unavailable(cause))),
        ),
      },
    });
    if (switched.receipt.status === "accepted") yield* dispatchContinuation(step);
  });
  const react = (evidence: Store.CodexFailoverEvidenceRecord, startup = false) =>
    evaluate(evidence, startup).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Codex failover admission failed", {
            threadId: evidence.threadId,
            cause,
          });
          // Close the durable hold on a refused switch; the normal failure queue remains held.
          if ((yield* store.getEvidence(evidence.providerTurnId))?.state !== "decided")
            yield* store.markEvidence(evidence.providerTurnId, {
              state: "decided",
              decision: "admission_error",
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
        }),
      ),
    );
  const afterFailedRun = Effect.fn("CodexFailover.afterFailedRun")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (!enabled) return;
    for (const evidence of yield* store.listOpenEvidenceForThread(threadId)) {
      if (evidence.runId !== runId) continue;
      yield* react(evidence);
    }
  });
  const afterChildWorkSettled = Effect.fn("CodexFailover.afterChildWorkSettled")(function* (
    threadId: ThreadId,
  ) {
    if (!enabled) return [threadId];
    // Discover ownership without locks, then release each lock before taking an ancestor's.
    // Native descendants publish independently; nesting parent under child would invert delegation.
    const owners = yield* lineage.settleThreadIds(threadId);
    for (const owner of owners)
      yield* locks.withLock(
        owner,
        Effect.gen(function* () {
          for (const evidence of yield* store.listOpenEvidenceForThread(owner)) {
            // Recorded evidence can precede the root terminal projection. Only the
            // failed-run reactor (or startup reconciliation) admits that first reaction.
            if (evidence.state !== "deferred") continue;
            yield* react(evidence);
            yield* input.queueAfterFailure(owner, evidence.runId);
          }
        }),
      );
    return owners;
  });
  const queuedSelection = (threadId: ThreadId, run: RecordedRun) =>
    !enabled || run.threadId !== threadId || run.status !== "queued"
      ? Effect.succeed(null)
      : store.getQueuedOverride(run.id);
  /** Where failover continued this failed run's conversation; null when it did not. */
  const continuedSelection = Effect.fn("CodexFailover.continuedSelection")(function* (
    run: Pick<RecordedRun, "id" | "threadId">,
  ) {
    if (!enabled) return null;
    const step = yield* store.getStepByOrigin(run.id);
    if (step === null || step.threadId !== run.threadId || step.status === "abandoned") return null;
    // A later hop of the same chain moved the conversation again.
    const steps = yield* store.listChainSteps(step.chainRootRunId);
    return (
      steps.findLast((row) => row.threadId === run.threadId && row.status !== "abandoned")
        ?.continuationSelection ?? null
    );
  });
  const followUpSelection = Effect.fn("CodexFailover.followUpSelection")(function* (
    { messageId, sourceRunId }: { readonly messageId: MessageId; readonly sourceRunId: RunId },
    { thread, runs }: Pick<Projection, "thread" | "runs">,
    requested: ModelSelection,
  ) {
    const source = runs.find((run) => run.id === sourceRunId);
    if (source === undefined || (yield* choices.get(thread.id, messageId)) !== "inherited")
      return requested;
    const continued = yield* continuedSelection(source);
    if (continued === null) return requested;
    // The owner may have picked another account for the thread since the move. Only the account
    // changes, so an edited model or option stays, unless that pick also changed the model.
    const { instanceId, model } = thread.modelSelection;
    return continued.instanceId === instanceId || model === requested.model
      ? { ...requested, instanceId }
      : thread.modelSelection;
  });
  const editedSelection = Effect.fn("CodexFailover.editedSelection")(function* (
    edit: QueuedEdit,
    run: RecordedRun,
    current: ModelSelection,
  ) {
    const { modelSelection } = edit;
    if (modelSelection === undefined) return current;
    if (edit.modelSelectionExplicit === true) return modelSelection;
    // An older client does not say, so naming another account than the message shows is a pick.
    if (
      edit.modelSelectionExplicit === undefined &&
      modelSelection.instanceId !== current.instanceId
    )
      return modelSelection;
    // Runs moved by an older server still show the previous account.
    const moved = yield* queuedSelection(run.threadId, run);
    if (moved !== null) return { ...modelSelection, instanceId: moved.instanceId };
    return modelSelection.instanceId === current.instanceId ? modelSelection : current;
  });
  const continuationSourceRunId = (command: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
  }) =>
    !enabled || !command.commandId.startsWith(prefix)
      ? Effect.undefined
      : store
          .getStepByContinueCommand(command.commandId)
          .pipe(
            Effect.map((step) =>
              step?.threadId === command.threadId ? step.originRunId : undefined,
            ),
          );
  const holdsChildResult = Effect.fn("CodexFailover.holdsChildResult")(function* (
    threadId: ThreadId,
    run: RecordedRun | null | undefined,
    taskId?: NodeId,
    ownedRunIds?: ReadonlySet<RunId>,
  ) {
    if (!enabled || run?.threadId !== threadId) return false;
    const projection = yield* projections.getThreadRecords(threadId, ["runs", "attempts"]);
    // A raw-clock hint can belong to an earlier run. Resolve the latest
    // executed run within the caller's task scope when one was supplied.
    const runs =
      ownedRunIds !== undefined
        ? projection.runs.filter((row) => ownedRunIds.has(row.id))
        : taskId === undefined
          ? projection.runs
          : projection.runs.filter((row) => row.delegatedTaskId === taskId);
    const latest = latestCodexExecutedRun(runs);
    if (latest?.status !== "failed") return false;
    const step = yield* store.getStepByOrigin(latest.id);
    if (step?.threadId === threadId && step.status === "switched") return true;
    const turn = projection.attempts.find((row) => row.id === latest.activeAttemptId)
      ?.providerSettlement?.providerTurnId;
    if (turn === undefined) return false;
    const evidence = yield* store.getEvidence(turn);
    return (
      evidence?.threadId === threadId &&
      evidence.runId === latest.id &&
      evidence.state !== "decided"
    );
  });
  /** The queued messages that follow this continuation, each with the selection it will use. */
  const followersOf = Effect.fn("CodexFailover.followersOf")(function* (
    step: Store.CodexFailoverStep,
    before: Projection,
  ) {
    const live = yield* admission(before, step.savedSelection, step.continuationSelection);
    const markers = new Map(
      (yield* store.listInheritedQueuedRuns(step.threadId)).map((row) => [row.runId, row]),
    );
    const messages = new Map(before.messages.map((row) => [row.id, row]));
    const chainSteps = yield* store.listChainSteps(step.chainRootRunId);
    const origin = before.runs.find((run) => run.id === step.originRunId)!;
    const followers: Follower[] = [];
    for (const run of before.runs) {
      const marker = run.status === "queued" ? markers.get(run.id) : undefined;
      if (marker === undefined) continue;
      const queuedMessage = messages.get(run.userMessageId);
      const effectiveSelection =
        marker.overrideSelection ??
        (queuedMessage?.notification?.source.kind === "monitor" &&
        !isBufferedProviderNotification(queuedMessage)
          ? before.thread.modelSelection
          : run.modelSelection);
      const selection = codexFailoverFollowerSelection({
        run,
        marker,
        continuation: {
          chainRootRunId: step.chainRootRunId,
          origin,
          previousStep:
            chainSteps.find((prior) => prior.switchCommandId === marker.overrideSwitchCommandId) ??
            null,
        },
        threadId: step.threadId,
        activeProviderThreadId: before.thread.activeProviderThreadId,
        sourceInstanceId: step.sourceInstanceId,
        targetInstanceId: step.targetInstanceId,
        effectiveSelection,
        targetAdmissible: (selection) => selectionAdmissionReason({ ...live, selection }) === null,
      });
      if (selection !== null) followers.push({ run, selection });
    }
    return followers;
  });
  /**
   * Saves what an edit says about the account. A pick takes the message off failover for good. Any
   * other edit keeps the account, so the stored target takes the edited model and options. An older
   * client does not say, so naming another account than the message shows is a pick.
   */
  const editContext = (edit: QueuedEdit): CodexFailoverCommitContext | undefined => {
    const named = edit.modelSelection;
    let picked = edit.modelSelectionExplicit === true;
    let contentChanged = false;
    return {
      revalidate: Effect.fn("CodexFailover.compareEdit")(function* (envelope: Envelope) {
        const before = yield* projections.getThreadRecords(edit.threadId, ["runs"], {
          runIds: [edit.runId],
        });
        const run = before.runs[0];
        const message =
          run === undefined
            ? undefined
            : (yield* projections.getMessagesById(edit.threadId, [run.userMessageId])).get(
                run.userMessageId,
              );
        contentChanged = message !== undefined && changesContent(edit, message);
        if (edit.modelSelectionExplicit === undefined && named !== undefined) {
          const shown =
            message?.followsThreadSelection === true
              ? before.thread.modelSelection
              : run?.modelSelection;
          picked = shown !== undefined && shown.instanceId !== named.instanceId;
        }
        return envelope.events;
      }, Effect.mapError(unavailable)),
      accept: Effect.fn("CodexFailover.acceptQueuedEdit")(function* (envelope: Envelope) {
        const { runs } = yield* projections.getThreadRecords(edit.threadId, ["runs"], {
          runIds: [edit.runId],
        });
        const run = runs[0];
        if (run === undefined) return;
        // Older clients never send a version. Counting their edits would allow each only one.
        if (contentChanged && edit.basedOnUpdatedAt !== undefined)
          yield* choices.recordContentEdit(edit.threadId, run.userMessageId);
        if (picked) {
          yield* store.deleteQueuedRuns([edit.runId]);
          return yield* choices.set(edit.threadId, run.userMessageId, "picked");
        }
        if (named === undefined) return;
        const [marker] = yield* store.listInheritedQueuedRuns(edit.threadId, edit.runId);
        if (
          marker?.overrideSwitchCommandId == null ||
          !envelope.events.some((event) => event.type === "run.updated")
        )
          return;
        yield* store.setQueuedOverride({
          runId: edit.runId,
          threadId: edit.threadId,
          selection: run.modelSelection,
          switchCommandId: marker.overrideSwitchCommandId,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
      }, Effect.mapError(unavailable)),
    };
  };
  const commitContext = (command: {
    readonly type: string;
    readonly commandId: CommandId;
    readonly threadId?: ThreadId;
  }): CodexFailoverCommitContext | undefined => {
    // Content-version protection also applies when account failover has no provider registry.
    if (command.type === "queued-run.edit") return editContext(command as QueuedEdit);
    if (!enabled || command.type !== "message.dispatch" || command.threadId === undefined)
      return undefined;
    const message = command as Command;
    const isContinuation = command.commandId.startsWith(prefix);
    const followUpOfRunId = message.steerFollowUpOfRunId;
    // A returned steer keeps the choice its message was first sent with.
    const sent = followUpOfRunId === undefined ? sentAccountChoice(message) : undefined;
    if (!isContinuation && sent === undefined && followUpOfRunId === undefined) return undefined;
    // The pre-event snapshot belongs to this one EventSink transaction. Reading the
    // newly inserted continuation would make its own run look like a competing Send.
    let before: Projection | undefined;
    let followers: ReadonlyArray<Follower> = [];
    return {
      ...(isContinuation
        ? {
            revalidate: Effect.fn("CodexFailover.revalidateContinuation")(
              function* (envelope: Envelope) {
                const step = yield* store.getStepByContinueCommand(message.commandId);
                before = yield* snapshot(message.threadId);
                if (
                  step === null ||
                  step.threadId !== message.threadId ||
                  message.messageId !== step.continueMessageId ||
                  message.dispatchMode.type !== "start_immediately" ||
                  message.modelSelection === undefined ||
                  !modelSelectionsEqual(message.modelSelection, step.continuationSelection) ||
                  !(yield* postSwitch(step, before))
                )
                  return yield* new CodexFailoverError({ reason: "continuation_refused" });
                followers = yield* followersOf(step, before);
                // Clients read a queued message's account from its run, so the run moves too.
                const now = yield* DateTime.now;
                const attempts = before.attempts;
                const messages = before.messages;
                return [
                  ...envelope.events,
                  ...followers.flatMap(({ run, selection }) => {
                    const rebound = rebindPreAdmissionRun(
                      run,
                      attempts.find((attempt) => attempt.id === run.activeAttemptId),
                      selection,
                      now,
                    );
                    const queued = messages.find((row) => row.id === run.userMessageId);
                    // A new message version, so an edit opened before the move cannot undo it.
                    const events =
                      rebound.length === 0 || queued === undefined
                        ? rebound
                        : [
                            ...rebound,
                            {
                              type: "message.updated" as const,
                              threadId: run.threadId,
                              runId: run.id,
                              providerInstanceId: selection.instanceId,
                              occurredAt: now,
                              payload: {
                                ...queued,
                                updatedAt: nextMessageVersion(queued.updatedAt, now),
                              },
                            },
                          ];
                    return events.map(
                      (event) =>
                        ({
                          ...event,
                          id: EventId.make(`${step.continueCommandId}:${run.id}:${event.type}`),
                        }) as RecordedLifecycleEvent,
                    );
                  }),
                ];
              },
              Effect.mapError((cause) =>
                isCodexFailoverError(cause) ? cause : unavailable(cause),
              ),
            ),
          }
        : {}),
      accept: Effect.fn("CodexFailover.accept")(
        function* (envelope: Envelope) {
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          if (isContinuation) {
            const step = yield* store.getStepByContinueCommand(message.commandId);
            if (step === null || before === undefined || !(yield* postSwitch(step, before)))
              return yield* new CodexFailoverError({ reason: "continuation_refused" });
            for (const follower of followers)
              if (
                !(yield* store.setQueuedOverride({
                  runId: follower.run.id,
                  threadId: step.threadId,
                  selection: follower.selection,
                  switchCommandId: step.switchCommandId,
                  updatedAt,
                }))
              )
                return yield* new CodexFailoverError({ reason: "continuation_refused" });
            if (!(yield* store.setStepStatus(step.switchCommandId, "continued", updatedAt)))
              return yield* new CodexFailoverError({ reason: "continuation_refused" });
          }
          if (!isContinuation && sent !== undefined && leavesMessageWaiting(envelope.events))
            yield* choices.set(message.threadId, message.messageId, sent);
          const queuedEvents = envelope.events.filter(
            (event) => event.type === "run.created" && event.payload.status === "queued",
          );
          if (queuedEvents.length === 0) return;
          const { providerThreads } = yield* projections.getThreadRecords(message.threadId, [
            "providerThreads",
          ]);
          for (const event of queuedEvents) {
            if (
              event.type !== "run.created" ||
              event.threadId !== message.threadId ||
              event.payload.status !== "queued"
            )
              continue;
            // A returned batch creates one run per message, and each message has its own choice.
            const { userMessageId } = event.payload;
            const choice =
              userMessageId === message.messageId && sent !== undefined
                ? sent
                : yield* choices.get(message.threadId, userMessageId);
            if (choice !== "inherited") continue;
            if (
              !providerThreads.some(
                (row) =>
                  row.id === event.payload.providerThreadId &&
                  row.providerInstanceId === event.payload.providerInstanceId &&
                  row.driver === "codex",
              )
            )
              continue;
            yield* store.insertInheritedQueuedRun({
              runId: event.payload.id,
              threadId: message.threadId,
              inheritedAt: updatedAt,
            });
          }
        },
        Effect.mapError((cause) => (isCodexFailoverError(cause) ? cause : unavailable(cause))),
      ),
    };
  };
  const recoverCodexFailover = Effect.gen(function* () {
    if (!enabled) return;
    const markers = yield* store.listInheritedQueuedRuns();
    const byThread = new Map<ThreadId, (typeof markers)[number][]>();
    for (const marker of markers)
      byThread.set(marker.threadId, [...(byThread.get(marker.threadId) ?? []), marker]);
    for (const [threadId, rows] of byThread)
      yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const current = yield* projections
            .getThreadRecords(threadId, ["runs"])
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            );
          const queued = new Set(
            current === null
              ? []
              : current.runs.filter((run) => run.status === "queued").map((run) => run.id),
          );
          yield* store.deleteQueuedRuns(
            rows.filter((row) => !queued.has(row.runId)).map((row) => row.runId),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Codex failover queue-marker recovery failed", { threadId, cause }),
          ),
        ),
      );
    yield* choices.prune;
    // Snapshot the open list: newly switched steps are dispatched by evaluate itself.
    const switched = yield* store.listSwitchedSteps();
    for (const evidence of yield* store.listOpenEvidence())
      yield* locks.withLock(
        evidence.threadId,
        Effect.gen(function* () {
          yield* react(evidence, true);
          yield* input.queueAfterFailure(evidence.threadId, evidence.runId);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Codex failover evidence recovery failed", {
              threadId: evidence.threadId,
              cause,
            }),
          ),
        ),
      );
    for (const step of switched)
      yield* locks.withLock(
        step.threadId,
        Effect.gen(function* () {
          const receipt = yield* receipts.getByCommandId(step.continueCommandId);
          if (Option.isSome(receipt)) yield* dispatchContinuation(step);
          else {
            const projection = yield* snapshot(step.threadId).pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            );
            if (projection !== null && (yield* postSwitch(step, projection)))
              yield* dispatchContinuation(step);
            else yield* abandon(step);
          }
          yield* input.queueAfterFailure(step.threadId, step.originRunId);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Codex failover continuation recovery failed", {
              threadId: step.threadId,
              cause,
            }),
          ),
        ),
      );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Codex failover recovery is unavailable", { cause }),
    ),
  );
  const hooks: CodexFailoverHooks = {
    queueDecision: Effect.fn("CodexFailover.queueDecision")(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      if (!enabled) return "failed" as const;
      const open = (yield* store.listOpenEvidenceForThread(threadId)).find(
        (row) => row.runId === runId,
      );
      if (open?.state === "recorded" || open?.state === "deferred") return open.state;
      const step = yield* store.getStepByOrigin(runId);
      return step?.threadId === threadId && step.status === "continued"
        ? ("continued" as const)
        : ("failed" as const);
    }, Effect.mapError(unavailable)),
    afterFailedRun: (threadId, runId) =>
      afterFailedRun(threadId, runId).pipe(Effect.mapError(unavailable)),
    afterChildWorkSettled: (threadId) =>
      afterChildWorkSettled(threadId).pipe(Effect.mapError(unavailable)),
    queuedSelection: (threadId, run) =>
      queuedSelection(threadId, run).pipe(Effect.mapError(unavailable)),
    followUpSelection: (message, projection, requested) =>
      followUpSelection(message, projection, requested).pipe(Effect.mapError(unavailable)),
    isOutdatedEdit: (edit, message) =>
      choices.isOutdated(edit, message).pipe(Effect.mapError(unavailable)),
    editedSelection: (edit, run, current) =>
      editedSelection(edit, run, current).pipe(Effect.mapError(unavailable)),
    continuationSourceRunId: (command) =>
      continuationSourceRunId(command).pipe(Effect.mapError(unavailable)),
    holdsChildResult: (threadId, run, taskId, ownedRunIds) =>
      holdsChildResult(threadId, run, taskId, ownedRunIds).pipe(Effect.mapError(unavailable)),
    commitContext,
    recoverCodexFailover,
  };
  return hooks;
});
