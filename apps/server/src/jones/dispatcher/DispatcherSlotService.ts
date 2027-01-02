import { CommandId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DispatcherSlotError,
  type DispatcherDegradation,
  type DispatcherFailoverOrder,
  type DispatcherRunRecord,
  type DispatcherBindInput,
  type DispatcherRotateInput,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { dispatcherDegradationsFromSlot } from "@t3tools/shared/agentAwareness";

import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { ApplicationRecordedLifecycleEvent } from "../../orchestration-v2/RecordedTypes.ts";
import { OrchestrationEventStore } from "../../persistence/OrchestrationEventStore.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { keepRunning } from "../liveness/keepRunning.ts";
import { maintainRuns, readRuns, saveRun } from "./runRecords.ts";
import {
  makeDispatcherRunTelemetry,
  type ObservedDispatcherRun,
  type ToolObservationResult,
} from "./DispatcherRunTelemetry.ts";
import { ROTATION_COOLDOWN_MS } from "./rotationPolicy.ts";
import { readRotationTarget, type RotationTarget } from "./rotationSafety.ts";
import { catalogModels, chooseDispatcherModel, providerReady } from "./dispatcherModel.ts";
import { dispatcherModelSummary } from "./modelSummary.ts";
import { readFailoverOrder, writeFailoverOrder } from "./failoverOrderStore.ts";
import { describeRecovery, makeFailureRecovery } from "./failureRecovery.ts";
import * as RecoveryAccounts from "./RecoveryAccounts.ts";
import { readHeldRequests, readRecoveredRequests } from "./recoveryStore.ts";
import { makeRetiredThreads } from "./retiredThreads.ts";
import { isDegradationPending, markDegradationPublished } from "./degradationAlerts.ts";
import {
  dispatcherDigest,
  type GuardedReplacement,
  nextSlot,
  readSlot,
  readSlotHistory,
  replaySlotRequest,
  ROTATION_COMMAND_PREFIX,
  RotationCommit,
  storageError,
  writeSlot,
} from "./slotStore.ts";

/** The bound thread being replaced, and the model its replacement will use. */
type AutomaticTarget = RotationTarget & { readonly replacementModel: ModelSelection };

const logDefaultUnavailable = Effect.logWarning(
  "The default Dispatcher model's provider is unavailable; the new Dispatcher uses a fallback model",
);

type BeginTool = ReturnType<typeof makeDispatcherRunTelemetry>["beginTool"];
type ToolTicket = NonNullable<ReturnType<BeginTool>>;

export class DispatcherSlotService extends Context.Service<
  DispatcherSlotService,
  {
    readonly get: Effect.Effect<DispatcherSlotState, DispatcherSlotError>;
    readonly subscribe: Stream.Stream<DispatcherSlotState, DispatcherSlotError>;
    /** The newest finished runs first. */
    readonly readRuns: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<DispatcherRunRecord>, DispatcherSlotError>;
    readonly observeDegradation: (
      environmentId: EnvironmentId,
      publish: (event: DispatcherDegradation) => Effect.Effect<boolean>,
    ) => Effect.Effect<void>;
    readonly observeRuns: Effect.Effect<void>;
    /**
     * One upkeep pass: replaces a failed Dispatcher, sends the requests it carried, rotates a
     * healthy Dispatcher that is due, closes replaced ones to other threads, and keeps run records.
     */
    readonly autoRotateIfDue: Effect.Effect<void>;
    readonly observeEvent: (event: OrchestrationV2StoredEvent) => Effect.Effect<void>;
    readonly beginTool: (
      caller: Parameters<BeginTool>[0],
      name: string,
    ) => Effect.Effect<ToolTicket | undefined>;
    readonly finishTool: (ticket: ToolTicket, result: ToolObservationResult) => Effect.Effect<void>;
    readonly getFailoverOrder: Effect.Effect<DispatcherFailoverOrder | null, DispatcherSlotError>;
    readonly setFailoverOrder: (
      input: DispatcherFailoverOrder,
    ) => Effect.Effect<DispatcherFailoverOrder, DispatcherSlotError>;
    readonly bind: (
      input: DispatcherBindInput,
    ) => Effect.Effect<DispatcherSlotState, DispatcherSlotError>;
    readonly rotate: (
      input: DispatcherRotateInput,
    ) => Effect.Effect<DispatcherSlotState, DispatcherSlotError>;
  }
>()("t3/jones/dispatcher/DispatcherSlotService") {}

const sameState = Schema.toEquivalence(DispatcherSlotState);

/** Catches checkout loss and restoration that no event reports, such as a removed directory. */
const CHECK_INTERVAL = "30 seconds";
const RUN_RECORDS_INTERVAL_MS = 10 * 60_000;
/** A transient read failure retries for about 15 seconds before the subscription fails. */
const READ_RETRY = { schedule: Schedule.exponential("500 millis"), times: 5 } as const;
/** A lost event feed resubscribes forever, backing off to one attempt per check interval. */
const FEED_RETRY = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced(CHECK_INTERVAL),
]);

/** The project whose deletion or root change can make a bound checkout unavailable. */
const changedProject = (event: ApplicationRecordedLifecycleEvent) =>
  "aggregateKind" in event &&
  (event.type === "project.deleted" || event.type === "project.meta-updated")
    ? event.payload.projectId
    : undefined;

export function nextDispatcherThreadTitle(
  now: DateTime.Utc,
  previousTitle?: string | null,
): string {
  const parts = DateTime.toParts(DateTime.setZone(now, DateTime.zoneMakeLocal()));
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  const base = `Dispatcher-${month}/${day}`;
  const prior = previousTitle?.trim();
  if (prior === base) return `${base} (2)`;
  if (prior?.startsWith(`${base} (`) && prior.endsWith(")")) {
    const index = Number.parseInt(prior.slice(base.length + 2, -1), 10);
    if (Number.isInteger(index) && index >= 2 && `${base} (${index})` === prior) {
      return `${base} (${index + 1})`;
    }
  }
  return base;
}

const eligible = <T extends { archivedAt: unknown; deletedAt: unknown }>(
  thread: T | null,
): thread is T => thread !== null && thread.archivedAt === null && thread.deletedAt === null;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectStoreV2;
  const events = yield* EventSinkV2;
  // Project events are application events; the thread event sink does not carry them.
  const applicationEvents = yield* OrchestrationEventStore;
  const folders = yield* ManagedProjectFolders;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const accounts = yield* RecoveryAccounts.RecoveryAccounts;
  const bindings = yield* PubSub.sliding<void>(1);
  const telemetry = makeDispatcherRunTelemetry();
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);

  const directoryAvailable = (path: string) =>
    fileSystem
      .stat(path)
      .pipe(
        Effect.match({ onFailure: () => false, onSuccess: (info) => info.type === "Directory" }),
      );

  const describe = Effect.fn("DispatcherSlotService.describe")(function* (
    slot: Effect.Success<ReturnType<typeof readSlot>>,
  ): Effect.fn.Return<
    { state: DispatcherSlotState; worktreePath: string | null },
    | Effect.Error<ReturnType<typeof projections.getThreadShell>>
    | Effect.Error<ReturnType<typeof readSlotHistory>>,
    SqlClient.SqlClient
  > {
    const history = yield* readSlotHistory(slot);
    const withHistory = history.length > 0 ? { history } : {};
    if (!slot.binding)
      return {
        state: { ...slot, ...withHistory, status: "unbound", modelSummary: null },
        worktreePath: null,
      };
    const shell = yield* projections.getThreadShell(slot.binding.threadId);
    if (!eligible(shell) || DateTime.formatIso(shell.createdAt) !== slot.binding.threadCreatedAt)
      return {
        state: {
          ...slot,
          ...withHistory,
          status: "needs_reset",
          issueReason: "thread_unavailable",
          modelSummary: null,
        },
        worktreePath: null,
      };
    const request =
      shell.pendingRuntimeRequest?.kind === "user_input"
        ? yield* projections.getRuntimeRequest(shell.id, shell.pendingRuntimeRequest.id)
        : undefined;
    const checkoutRecovery =
      request?.responseCapability.type === "message" && request.responseCapability.checkoutRecovery;
    const active = shell.activeRunId;
    const run = active === null ? null : yield* projections.getRun(shell.id, active);
    const issueReason = checkoutRecovery
      ? "checkout_unavailable"
      : active === null && shell.status === "failed"
        ? "run_failed"
        : undefined;
    const threadTitle = shell.title.trim();
    return {
      worktreePath: shell.worktreePath,
      state: {
        ...slot,
        ...withHistory,
        // A moved thread keeps its identity. Resolve its project from the same live projection.
        binding: {
          ...slot.binding,
          projectId: shell.projectId,
          ...(threadTitle.length > 0 ? { threadTitle } : {}),
        },
        status: issueReason ? "needs_reset" : active !== null ? "routing" : "ready",
        ...(issueReason ? { issueReason } : {}),
        modelSummary: dispatcherModelSummary(
          run?.modelSelection ?? shell.modelSelection,
          run?.providerThreadId != null && run.providerThreadId === shell.activeProviderThreadId
            ? shell.runtimeIdentity
            : undefined,
        ),
      },
    };
  });

  /** What failure recovery adds to the slot: its progress, and the requests it has handled. */
  const describeRequests = Effect.fn("DispatcherSlotService.describeRequests")(function* (
    state: DispatcherSlotState,
  ) {
    const shell =
      state.issueReason === "run_failed" && state.binding
        ? yield* projections.getThreadShell(state.binding.threadId)
        : null;
    const progress = shell ? yield* describeRecovery(shell) : undefined;
    const heldRequests = yield* readHeldRequests();
    const recoveredRequests = yield* readRecoveredRequests();
    return {
      ...state,
      ...(progress && { recovery: progress }),
      ...(heldRequests.length > 0 && { heldRequests }),
      ...(recoveredRequests.length > 0 && { recoveredRequests }),
    } satisfies DispatcherSlotState;
  });

  const get = Effect.gen(function* () {
    const { state: described, worktreePath } = yield* describe(yield* readSlot());
    const state = yield* describeRequests(described);
    if (!state.binding || state.issueReason === "thread_unavailable")
      return { state, workspace: undefined };
    const project = yield* projects.get(state.binding.projectId);
    return {
      state,
      workspace: Option.isSome(project) ? (worktreePath ?? project.value.workspaceRoot) : null,
    };
  }).pipe(
    sql.withTransaction,
    readOnly,
    // Check the filesystem after releasing the database snapshot.
    Effect.flatMap(({ state, workspace }) =>
      workspace === undefined
        ? Effect.succeed(state)
        : (workspace === null ? Effect.succeed(false) : directoryAvailable(workspace)).pipe(
            Effect.map((available): DispatcherSlotState =>
              available
                ? state
                : { ...state, status: "needs_reset", issueReason: "checkout_unavailable" },
            ),
          ),
    ),
    withSql,
    Effect.mapError(storageError),
  );

  const closeRetired = makeRetiredThreads({ sql, projections, orchestrator });
  const recovery = makeFailureRecovery({
    sql,
    projections,
    projects,
    orchestrator,
    settings,
    accounts,
    directoryAvailable,
    replace: (input, guard) => rotateInternal(input, guard),
  });

  const step = <E>(name: string, effect: Effect.Effect<void, E>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`Dispatcher upkeep could not ${name}`, { cause }),
      ),
    );
  /** Follows every slot change. The periodic pass repeats whatever this does not finish. */
  const settleReplacement = step("send a carried request", recovery.deliverPending()).pipe(
    Effect.andThen(step("close replaced Dispatchers to other threads", closeRetired())),
  );

  const bind = Effect.fn("DispatcherSlotService.bind")(
    function* (input: DispatcherBindInput) {
      const request = {
        clientRequestId: input.clientRequestId,
        digest: dispatcherDigest({ operation: "bind", input }),
      };
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const replay = yield* replaySlotRequest(request);
          if (replay) return replay;
          const slot = yield* readSlot();
          if (input.expectedRevision !== undefined && input.expectedRevision !== slot.revision)
            return yield* new DispatcherSlotError({ code: "revision_conflict" });
          const thread = yield* projections.findThread(input.threadId);
          if (!eligible(thread))
            return yield* new DispatcherSlotError({ code: "thread_ineligible" });
          const failed =
            slot.binding?.threadId === thread.id ? null : yield* recovery.readFailedToCarry;
          const { state: next } = yield* describe(
            nextSlot(
              slot,
              {
                threadId: thread.id,
                threadCreatedAt: DateTime.formatIso(thread.createdAt),
                projectId: thread.projectId,
              },
              DateTime.formatIso(yield* DateTime.now),
            ),
          );
          yield* writeSlot(request, next);
          if (failed)
            yield* recovery.carryRequested(failed, {
              threadId: thread.id,
              slotRevision: next.revision,
              selection: thread.modelSelection,
            });
          return next;
        }),
      );
      yield* PubSub.publish(bindings, undefined);
      return result;
    },
    Effect.uninterruptible,
    Effect.tap(() => settleReplacement),
    withSql,
    Effect.mapError(storageError),
  );

  const readAutomaticTarget = Effect.fn("DispatcherSlotService.readAutomaticTarget")(function* (
    expected?: RotationTarget,
  ) {
    const target = yield* readRotationTarget(
      projections,
      orchestrator.hasUnsettledCheckpointCapture,
      expected,
    );
    if (!target) return null;
    const [project, shell, catalog, serverSettings] = yield* Effect.all([
      projects.get(target.projectId),
      projections.getThreadShell(target.threadId),
      providers.getProviders,
      settings.getSettings,
    ]);
    const { selection: replacementModel = target.modelSelection, defaultUnavailable } =
      chooseDispatcherModel({
        settings: serverSettings,
        projectId: target.projectId,
        catalog,
        fallbacks: [target.modelSelection],
      });
    if (!shell || Option.isNone(project) || !providerReady(catalog, replacementModel.instanceId))
      return null;
    if (!(yield* directoryAvailable(project.value.workspaceRoot))) return null;
    if (shell.worktreePath !== null && !(yield* directoryAvailable(shell.worktreePath)))
      return null;
    return { ...target, replacementModel, defaultUnavailable };
  });

  const rotateInternal = Effect.fn("DispatcherSlotService.rotate")(
    function* (input: DispatcherRotateInput, guard: GuardedReplacement) {
      const request = {
        clientRequestId: input.clientRequestId,
        digest: dispatcherDigest({ operation: "rotate", input }),
      };
      const snapshot = yield* Effect.gen(function* () {
        const replay = yield* replaySlotRequest(request);
        if (replay) return { kind: "replay", result: replay } as const;
        const slot = yield* readSlot();
        if (input.expectedRevision !== undefined && input.expectedRevision !== slot.revision)
          return yield* new DispatcherSlotError({ code: "revision_conflict" });
        const prior =
          slot.binding === null ? null : yield* projections.findThread(slot.binding.threadId);
        const backing =
          prior !== null && DateTime.formatIso(prior.createdAt) === slot.binding?.threadCreatedAt
            ? prior
            : null;
        return { kind: "new", slot, backing } as const;
      }).pipe(sql.withTransaction, readOnly);
      if (snapshot.kind === "replay") return snapshot.result;
      const { slot, backing } = snapshot;

      const preferredProjectId = input.projectId ?? backing?.projectId ?? slot.binding?.projectId;
      const registeredProject =
        preferredProjectId === undefined ? Option.none() : yield* projects.get(preferredProjectId);
      const preferredProject =
        Option.isSome(registeredProject) &&
        (yield* directoryAvailable(registeredProject.value.workspaceRoot))
          ? registeredProject
          : Option.none();
      if (input.projectId !== undefined && Option.isNone(preferredProject))
        return yield* new DispatcherSlotError({ code: "project_unavailable" });
      const projectId = Option.isSome(preferredProject)
        ? preferredProject.value.projectId
        : (yield* folders.ensureScratchProject).projectId;

      const serverSettings = yield* settings.getSettings;
      const defaults = resolveProjectSettings(
        serverSettings,
        projectId,
        Option.getOrUndefined(preferredProject),
      ).settings;
      const catalog = yield* providers.getProviders;
      const first =
        catalog.find(
          (provider) => provider.enabled && provider.installed && provider.models.length > 0,
        ) ?? catalog.find((provider) => provider.enabled && provider.models.length > 0);
      const choice = input.modelSelection
        ? { selection: input.modelSelection, defaultUnavailable: false }
        : chooseDispatcherModel({
            settings: serverSettings,
            projectId,
            catalog,
            fallbacks: [
              backing?.modelSelection,
              defaults.defaultModelSelection,
              defaults.fallbackModelSelection,
              ...catalogModels(first ? [first, ...catalog] : catalog),
            ],
          });
      if (choice.defaultUnavailable) yield* logDefaultUnavailable;
      const { selection } = choice;
      if (
        selection === undefined ||
        !catalog.some(
          (provider) => provider.enabled && provider.instanceId === selection.instanceId,
        )
      )
        return yield* new DispatcherSlotError({ code: "model_unavailable" });

      const key = dispatcherDigest(request.clientRequestId);
      const commandId = CommandId.make(ROTATION_COMMAND_PREFIX + key);
      const title = nextDispatcherThreadTitle(yield* DateTime.now, backing?.title);
      const result = yield* orchestrator
        .dispatch({
          type: "thread.create",
          commandId,
          threadId: ThreadId.make("dispatcher:" + key),
          projectId,
          modelSelection: selection,
          runtimeMode: backing?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          title,
          titleRenamed: true,
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(RotationCommit, {
            commandId,
            request,
            expectedRevision: slot.revision,
            ...guard,
          }),
          Effect.result,
        );
      // A concurrent matching request or a lost acknowledgement can already have committed.
      const recorded = yield* replaySlotRequest(request);
      if (recorded) {
        // Subscribers otherwise rely on the thread event feed, which can lag or overflow.
        yield* PubSub.publish(bindings, undefined);
        return recorded;
      }
      if ((yield* readSlot()).revision !== slot.revision)
        return yield* new DispatcherSlotError({ code: "revision_conflict" });
      if (result._tag === "Failure") return yield* result.failure;
      return yield* new DispatcherSlotError({ code: "storage_unavailable" });
    },
    withSql,
    Effect.mapError(storageError),
  );

  const rotate = (input: DispatcherRotateInput) =>
    recovery.requestedReplacement.pipe(
      Effect.flatMap((guard) => rotateInternal(input, guard)),
      Effect.tap(() => settleReplacement),
    );
  /** An automatic rotation commits only if the source thread is still due and unchanged. */
  const rotationGuard = (automatic: AutomaticTarget): GuardedReplacement => ({
    automaticPrecondition: Effect.fn("DispatcherSlotService.revalidateRotation")(function* (
      created,
    ) {
      if (created.projectId !== automatic.projectId) return false;
      const current = yield* readAutomaticTarget(automatic).pipe(withSql);
      return (
        current !== null &&
        dispatcherDigest(created.modelSelection) === dispatcherDigest(current.replacementModel)
      );
    }, Effect.mapError(storageError)),
    onCommit: () => Effect.void,
  });
  let evaluating = false;
  let lastAttempt: { readonly revision: number; readonly at: number } | undefined;
  const evaluateRotation = Effect.fn("DispatcherSlotService.autoRotateIfDue")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const target = yield* Effect.gen(function* () {
        const { revision } = yield* readSlot();
        if (lastAttempt?.revision === revision && now - lastAttempt.at < ROTATION_COOLDOWN_MS)
          return null;
        return yield* readAutomaticTarget();
      }).pipe(sql.withTransaction, readOnly);
      if (!target) return;
      const { threadId, threadCreatedAt, revision, projectId, replacementModel } = target;
      if (target.defaultUnavailable) yield* logDefaultUnavailable;
      lastAttempt = { revision, at: now };
      yield* rotateInternal(
        {
          clientRequestId:
            "dispatcher-auto-v1:" + dispatcherDigest({ threadId, threadCreatedAt, revision }),
          expectedRevision: revision,
          projectId,
          modelSelection: replacementModel,
        },
        rotationGuard(target),
      );
    },
    withSql,
    Effect.catchCause(() => Effect.logWarning("Dispatcher automatic rotation evaluation failed")),
  );
  let maintainedAt: number | undefined;
  const keepRunRecords = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (maintainedAt !== undefined && now - maintainedAt < RUN_RECORDS_INTERVAL_MS) return;
    maintainedAt = now;
    yield* step("maintain its run records", maintainRuns(projections).pipe(withSql));
  });
  const autoRotateIfDue = Effect.suspend(() => {
    if (evaluating) return Effect.void;
    evaluating = true;
    return Effect.all(
      [
        step("replace the failed Dispatcher", recovery.recoverIfFailed()),
        evaluateRotation(),
        settleReplacement,
        keepRunRecords,
      ],
      { discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          evaluating = false;
        }),
      ),
    );
  });

  /** Routing never waits on, or fails with, a record that cannot be saved. */
  const recordRun = (observed: ObservedDispatcherRun | undefined) =>
    observed ? step("save a run record", saveRun(observed).pipe(withSql)) : Effect.void;
  // Per-event and tool callbacks share the observer or MCP tool span.
  const observeEvent = Effect.fnUntraced(
    function* (event: OrchestrationV2StoredEvent) {
      yield* recordRun(telemetry.observeEvent(event));
    },
    (effect) => Effect.ignoreCause(effect),
  );
  const finishTool = Effect.fnUntraced(
    function* (ticket: ToolTicket, result: ToolObservationResult) {
      yield* recordRun(ticket(result));
    },
    (effect) => Effect.ignoreCause(effect),
  );

  const observeRuns = Effect.fn("DispatcherSlotService.observeRuns")(
    function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const bound = yield* PubSub.subscribe(bindings);
          const evaluations = yield* Queue.sliding<void>(1);
          yield* keepRunning(
            "dispatcher-slot.evaluations",
            Effect.forever(
              Queue.take(evaluations).pipe(
                Effect.andThen(
                  autoRotateIfDue.pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Dispatcher upkeep evaluation failed", { cause }),
                    ),
                  ),
                ),
              ),
            ),
          );
          const readBinding = readSlot().pipe(readOnly, withSql);
          const snapshot = Effect.fn("DispatcherSlotService.telemetrySnapshot")(
            function* (threadId: NonNullable<DispatcherSlotState["binding"]>["threadId"]) {
              const slot = yield* readSlot();
              const afterSequence = yield* events.latestSequence({ threadId });
              if (slot.binding?.threadId !== threadId) return null;
              const shell = yield* projections.getThreadShell(threadId);
              if (
                !shell ||
                DateTime.formatIso(shell.createdAt) !== slot.binding.threadCreatedAt ||
                shell.archivedAt !== null ||
                shell.deletedAt !== null
              )
                return null;
              const providerId = shell.activeProviderThreadId;
              const provider =
                providerId === null
                  ? undefined
                  : yield* projections.getThreadRecords(
                      threadId,
                      ["providerThreads", "providerTurns"],
                      {
                        providerThreadIds: [providerId],
                        providerTurnThreadIds: [providerId],
                        latestProviderTurnUsageOnly: true,
                      },
                    );
              const run =
                shell.activeRunId === null
                  ? undefined
                  : yield* projections.getRun(threadId, shell.activeRunId);
              return {
                afterSequence,
                seed: {
                  thread: provider?.providerThreads[0],
                  turn: provider?.providerTurns[0],
                  run: run ?? undefined,
                },
              };
            },
            (effect) => effect.pipe(sql.withTransaction, readOnly, withSql),
          );

          const wakes = Stream.merge(
            Stream.fromSubscription(bound),
            Stream.tick(CHECK_INTERVAL).pipe(Stream.map((): void => undefined)),
          );
          yield* Stream.concat(Stream.succeed(undefined), wakes).pipe(
            Stream.mapEffect(() => readBinding),
            Stream.tap(() => Queue.offer(evaluations, undefined)),
            Stream.changesWith((previous, next) => previous.revision === next.revision),
            Stream.switchMap(({ binding }) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  telemetry.bind();
                  if (!binding) return Stream.empty;
                  const current = yield* snapshot(binding.threadId);
                  if (!current) return Stream.empty;
                  telemetry.bind(binding.threadId, current.seed);
                  return events.stream({
                    threadId: binding.threadId,
                    afterSequence: current.afterSequence,
                  });
                }),
              ),
            ),
            // Per-event processing stays in the observer span. Only relevant commits wake evaluation.
            Stream.runForEach(
              Effect.fnUntraced(function* (stored) {
                yield* observeEvent(stored);
                const { event } = stored;
                if (
                  (event.type === "run.updated" && event.payload.completedAt !== null) ||
                  event.type === "runtime-request.updated" ||
                  event.type === "subagent.updated" ||
                  event.type === "provider-session.detached" ||
                  event.type === "thread.pull-request-link-updated" ||
                  (event.type === "provider-thread.updated" &&
                    (event.payload.pendingBackgroundTasks?.length ?? 0) === 0)
                )
                  yield* Queue.offer(evaluations, undefined);
              }),
            ),
          );
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => telemetry.bind())));
    },
    (effect) =>
      effect.pipe(
        // Any cause: an interrupt inherited from shared work must not end the observer.
        Effect.catchCause((cause) =>
          Effect.logWarning("Dispatcher run observer disconnected", { cause }),
        ),
        Effect.repeat(Schedule.spaced(CHECK_INTERVAL)),
        Effect.asVoid,
      ),
  );

  const read = get.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read the Dispatcher slot; retrying", error),
    ),
    Effect.retry(READ_RETRY),
  );

  /**
   * Keeps an event feed open across overflow and transient failure. Events committed while the
   * feed was down are not replayed; once it is back, one wake asks for a full read instead.
   */
  const reconnecting = <E>(
    name: string,
    wake: Queue.Queue<void>,
    open: Effect.Effect<Stream.Stream<unknown, E>, E>,
  ) =>
    Effect.map(Ref.make(false), (lost) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const feed = yield* open;
          if (yield* Ref.getAndSet(lost, false)) yield* Queue.offer(wake, undefined);
          return feed;
        }),
      ).pipe(
        Stream.tapError((error) =>
          Effect.logWarning(`Dispatcher ${name} feed was lost; resubscribing`, error).pipe(
            Effect.andThen(Ref.set(lost, true)),
          ),
        ),
        Stream.retry(FEED_RETRY),
        Stream.map((): void => undefined),
        Stream.mapError(storageError),
      ),
    );

  interface VersionedSlotState {
    readonly version: number;
    readonly state: DispatcherSlotState;
  }

  type SlotWatcherEvent =
    | { readonly _tag: "state"; readonly version: number; readonly state: DispatcherSlotState }
    | { readonly _tag: "checked"; readonly version: number; readonly state: DispatcherSlotState }
    | { readonly _tag: "failed"; readonly error: DispatcherSlotError };

  interface SlotWatcher {
    readonly scope: Scope.Closeable;
    readonly initial: Deferred.Deferred<VersionedSlotState, DispatcherSlotError>;
    readonly latest: Ref.Ref<VersionedSlotState | null>;
    readonly failed: Ref.Ref<DispatcherSlotError | null>;
    readonly updates: PubSub.PubSub<SlotWatcherEvent>;
    subscribers: number;
    closed: boolean;
  }

  const watcherLock = yield* Semaphore.make(1);
  let activeWatcher: SlotWatcher | null = null;

  const failWatcher = (watcher: SlotWatcher, error: DispatcherSlotError) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        yield* watcherLock.withPermits(1)(
          Effect.gen(function* () {
            yield* Ref.set(watcher.failed, error);
            if (activeWatcher === watcher) activeWatcher = null;
          }),
        );
        yield* Deferred.fail(watcher.initial, error);
        yield* PubSub.publish(watcher.updates, { _tag: "failed", error });
      }),
    );

  const runWatcher = (watcher: SlotWatcher) =>
    Effect.scoped(
      Effect.gen(function* () {
        const bound = yield* PubSub.subscribe(bindings);
        const resynced = yield* Queue.sliding<void>(1);
        // Capture feed cursors before the initial read so events committed during startup are not lost.
        const initialThreadSequence = yield* events.latestSequence().pipe(Effect.option);
        const initialApplicationSequence = yield* applicationEvents.latestApplicationSequence.pipe(
          Effect.option,
        );
        const first = yield* read;
        const initial: VersionedSlotState = { version: 1, state: first };
        yield* Ref.set(watcher.latest, initial);
        yield* Deferred.succeed(watcher.initial, initial);
        // The feed filters read the latest slot state while reads replace it.
        const latestState = Effect.map(Ref.get(watcher.latest), (entry) => entry?.state ?? null);
        const periodicCheckPending = yield* Ref.make(false);
        let firstThreadOpen = true;
        const threadEvents = yield* reconnecting(
          "thread event",
          resynced,
          Effect.gen(function* () {
            const isFirst = firstThreadOpen;
            firstThreadOpen = false;
            const afterSequence =
              isFirst && Option.isSome(initialThreadSequence)
                ? initialThreadSequence.value
                : yield* events.latestSequence();
            if (isFirst && Option.isNone(initialThreadSequence)) {
              yield* Queue.offer(resynced, undefined);
            }
            return events
              .stream({ afterSequence, bounded: true })
              .pipe(
                Stream.filterEffect(({ event, commandId }) =>
                  Effect.map(
                    latestState,
                    (state) =>
                      (event.type === "thread.created" &&
                        commandId?.startsWith(ROTATION_COMMAND_PREFIX) === true) ||
                      event.type === "thread.unarchived" ||
                      (event.threadId === state?.binding?.threadId &&
                        (event.type.startsWith("thread.") ||
                          event.type.startsWith("run.") ||
                          event.type === "runtime-request.updated" ||
                          event.type === "provider-thread.updated")) ||
                      ((event.type === "thread.metadata-updated" ||
                        event.type === "thread.archived" ||
                        event.type === "thread.deleted") &&
                        (state?.history?.some((entry) => entry.threadId === event.threadId) ??
                          false)),
                  ),
                ),
              );
          }),
        );
        // Deleting the bound project, or moving its root, changes checkout availability.
        let firstProjectOpen = true;
        const projectEvents = yield* reconnecting(
          "project event",
          resynced,
          Effect.gen(function* () {
            const isFirst = firstProjectOpen;
            firstProjectOpen = false;
            const afterSequence =
              isFirst && Option.isSome(initialApplicationSequence)
                ? initialApplicationSequence.value
                : yield* applicationEvents.latestApplicationSequence;
            if (isFirst && Option.isNone(initialApplicationSequence)) {
              yield* Queue.offer(resynced, undefined);
            }
            return applicationEvents
              .streamProjectedApplicationEvents({
                afterSequence,
                project: (event) => ({
                  sequence: event.sequence,
                  projectId: changedProject(event),
                }),
                filter: (event) => changedProject(event) !== undefined,
              })
              .pipe(
                Stream.filterEffect(({ projectId }) =>
                  Effect.map(latestState, (state) => projectId === state?.binding?.projectId),
                ),
              );
          }),
        );
        const wakes = Stream.mergeAll(
          [
            Stream.fromSubscription(bound),
            Stream.fromQueue(resynced),
            threadEvents,
            projectEvents,
            Stream.tick(CHECK_INTERVAL).pipe(
              Stream.drop(1),
              Stream.tap(() => Ref.set(periodicCheckPending, true)),
            ),
          ],
          { concurrency: "unbounded" },
        );
        yield* wakes.pipe(
          // Wakes during a read collapse into one more read.
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
          Stream.mapEffect(() =>
            Effect.gen(function* () {
              const periodic = yield* Ref.getAndSet(periodicCheckPending, false);
              const state = yield* read;
              return { periodic, state };
            }),
          ),
          Stream.runForEach(({ periodic, state: next }) =>
            Effect.gen(function* () {
              const update = yield* Ref.modify(watcher.latest, (current) => {
                const unchanged = current !== null && sameState(next, current.state);
                if (unchanged && !periodic) return [null, current] as const;
                const version = (current?.version ?? 0) + 1;
                const nextEntry: VersionedSlotState = {
                  version,
                  state: unchanged ? current.state : next,
                };
                const event: SlotWatcherEvent = unchanged
                  ? { _tag: "checked", version, state: current.state }
                  : { _tag: "state", version, state: next };
                return [event, nextEntry] as const;
              });
              if (update !== null) yield* PubSub.publish(watcher.updates, update);
            }),
          ),
        );
      }),
    ).pipe(
      Effect.andThen(
        failWatcher(watcher, new DispatcherSlotError({ code: "storage_unavailable" })),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.suspend(() =>
            watcher.closed
              ? Effect.void
              : failWatcher(watcher, new DispatcherSlotError({ code: "storage_unavailable" })),
          );
        }
        return (
          Cause.hasDies(cause)
            ? Effect.logWarning("Dispatcher slot watcher failed unexpectedly", { cause })
            : Effect.void
        ).pipe(Effect.andThen(failWatcher(watcher, storageError(Cause.squash(cause)))));
      }),
    );

  const acquireWatcher = Effect.acquireRelease(
    watcherLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = activeWatcher;
        if (existing !== null && (yield* Ref.get(existing.failed)) === null) {
          existing.subscribers++;
          return existing;
        }
        const scope = yield* Scope.make();
        const watcher: SlotWatcher = {
          scope,
          initial: yield* Deferred.make<VersionedSlotState, DispatcherSlotError>(),
          latest: yield* Ref.make<VersionedSlotState | null>(null),
          failed: yield* Ref.make<DispatcherSlotError | null>(null),
          updates: yield* PubSub.sliding<SlotWatcherEvent>(64),
          subscribers: 1,
          closed: false,
        };
        activeWatcher = watcher;
        yield* Effect.forkIn(runWatcher(watcher), scope);
        return watcher;
      }),
    ),
    (watcher) =>
      watcherLock
        .withPermits(1)(
          Effect.sync(() => {
            watcher.subscribers--;
            if (watcher.subscribers > 0) return false;
            watcher.closed = true;
            if (activeWatcher === watcher) activeWatcher = null;
            return true;
          }),
        )
        .pipe(
          Effect.flatMap((shouldClose) =>
            shouldClose ? Scope.close(watcher.scope, Exit.void) : Effect.void,
          ),
        ),
  );

  const watchSlot = (includePeriodicChecks: boolean) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const watcher = yield* acquireWatcher;
        // Subscribe before reading initial/latest so no transition is missed.
        const subscription = yield* PubSub.subscribe(watcher.updates);
        const first = (yield* Ref.get(watcher.latest)) ?? (yield* Deferred.await(watcher.initial));
        const failed = yield* Ref.get(watcher.failed);
        if (failed !== null) return yield* failed;
        const lastVersion = yield* Ref.make(first.version);
        const lastEmitted = yield* Ref.make(first.state);
        return Stream.concat(
          Stream.succeed(first.state),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((event) => includePeriodicChecks || event._tag !== "checked"),
            Stream.mapEffect((event) =>
              event._tag === "failed" ? Effect.fail(event.error) : Effect.succeed(event),
            ),
            Stream.filterEffect((event) =>
              Ref.modify(lastVersion, (seen) =>
                event.version <= seen ? [false, seen] : [true, event.version],
              ),
            ),
            Stream.filterEffect((event) =>
              event._tag === "checked"
                ? Ref.set(lastEmitted, event.state).pipe(Effect.as(true))
                : Ref.modify(lastEmitted, (current) =>
                    sameState(event.state, current) ? [false, current] : [true, event.state],
                  ),
            ),
            Stream.map((event) => event.state),
          ),
        );
      }),
    ).pipe(Stream.mapError(storageError));

  const subscribe = watchSlot(false);

  const observeDegradation = Effect.fn("DispatcherSlotService.observeDegradation")(function (
    environmentId: EnvironmentId,
    publish: (event: DispatcherDegradation) => Effect.Effect<boolean>,
  ) {
    // The shared watcher reports each change and re-emits after each 30s check read so
    // pending degradations retry against fresh checkout state without extra slot reads.
    return watchSlot(true).pipe(
      Stream.runForEach((state) =>
        Effect.gen(function* () {
          for (const event of dispatcherDegradationsFromSlot(state)) {
            if (!(yield* isDegradationPending(environmentId, event).pipe(readOnly))) continue;
            const observed = { ...event, observedAt: DateTime.formatIso(yield* DateTime.now) };
            if (yield* publish(observed)) yield* markDegradationPublished(environmentId, observed);
          }
        }).pipe(withSql),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not observe Dispatcher slot degradation", { cause }),
      ),
      Effect.repeat(Schedule.spaced("30 seconds")),
      Effect.asVoid,
    );
  });

  return DispatcherSlotService.of({
    get,
    bind,
    rotate,
    subscribe,
    readRuns: Effect.fn("DispatcherSlotService.readRuns")(
      (limit) => readRuns(limit),
      (effect) => effect.pipe(readOnly, withSql, Effect.mapError(storageError)),
    ),
    observeDegradation,
    observeRuns: observeRuns(),
    autoRotateIfDue,
    observeEvent,
    // The enclosing MCP span covers each tool call.
    beginTool: Effect.fnUntraced(
      function* (caller, name) {
        return telemetry.beginTool(caller, name, yield* Clock.currentTimeMillis);
      },
      (effect) => Effect.catchCause(effect, () => Effect.undefined),
    ),
    finishTool,
    getFailoverOrder: readFailoverOrder().pipe(readOnly, withSql, Effect.mapError(storageError)),
    setFailoverOrder: Effect.fn("DispatcherSlotService.setFailoverOrder")(
      (input: DispatcherFailoverOrder) =>
        writeFailoverOrder(input).pipe(withSql, Effect.mapError(storageError)),
    ),
  });
});

export const layerWithRecoveryAccounts = Layer.effect(DispatcherSlotService, make);

export const layer = layerWithRecoveryAccounts.pipe(Layer.provide(RecoveryAccounts.layer));
