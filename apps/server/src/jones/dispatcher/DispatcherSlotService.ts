import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DispatcherSlotError,
  type DispatcherDegradation,
  type EnvironmentId,
  type DispatcherFailoverOrder,
  ThreadId,
  type DispatcherBindInput,
  type DispatcherRotateInput,
  DispatcherSlotState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { dispatcherDegradationFromSlot } from "@t3tools/shared/agentAwareness";

import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { dispatcherModelSummary } from "./modelSummary.ts";
import { readFailoverOrder, writeFailoverOrder } from "./failoverOrderStore.ts";
import { isDegradationPending, markDegradationPublished } from "./degradationAlerts.ts";
import {
  dispatcherDigest,
  nextSlot,
  readSlot,
  replaySlotRequest,
  ROTATION_COMMAND_PREFIX,
  RotationCommit,
  writeSlot,
} from "./slotStore.ts";

export class DispatcherSlotService extends Context.Service<
  DispatcherSlotService,
  {
    readonly get: Effect.Effect<DispatcherSlotState, DispatcherSlotError>;
    readonly subscribe: Stream.Stream<DispatcherSlotState, DispatcherSlotError>;
    readonly observeDegradation: (
      environmentId: EnvironmentId,
      publish: (event: DispatcherDegradation) => Effect.Effect<boolean>,
    ) => Effect.Effect<void>;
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

const isDispatcherSlotError = Schema.is(DispatcherSlotError);
const sameState = Schema.toEquivalence(DispatcherSlotState);
const storageError = (cause: unknown) =>
  isDispatcherSlotError(cause) ? cause : new DispatcherSlotError({ code: "storage_unavailable" });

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
  const folders = yield* ManagedProjectFolders;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const bindings = yield* PubSub.sliding<void>(1);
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
    Effect.Error<ReturnType<typeof projections.getThreadShell>>
  > {
    if (!slot.binding)
      return { state: { ...slot, status: "unbound", modelSummary: null }, worktreePath: null };
    const shell = yield* projections.getThreadShell(slot.binding.threadId);
    if (!eligible(shell) || DateTime.formatIso(shell.createdAt) !== slot.binding.threadCreatedAt)
      return {
        state: {
          ...slot,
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
    return {
      worktreePath: shell.worktreePath,
      state: {
        ...slot,
        // A moved thread keeps its identity. Resolve its project from the same live projection.
        binding: { ...slot.binding, projectId: shell.projectId },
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

  const get = Effect.gen(function* () {
    const { state, worktreePath } = yield* describe(yield* readSlot());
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
          return next;
        }),
      );
      yield* PubSub.publish(bindings, undefined);
      return result;
    },
    Effect.uninterruptible,
    withSql,
    Effect.mapError(storageError),
  );

  const rotate = Effect.fn("DispatcherSlotService.rotate")(
    function* (input: DispatcherRotateInput) {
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

      const defaults = resolveProjectSettings(
        yield* settings.getSettings,
        projectId,
        Option.getOrUndefined(preferredProject),
      ).settings;
      const catalog = yield* providers.getProviders;
      const first =
        catalog.find(
          (provider) => provider.enabled && provider.installed && provider.models.length > 0,
        ) ?? catalog.find((provider) => provider.enabled && provider.models.length > 0);
      const firstModel = first?.models[0];
      const selection =
        input.modelSelection ??
        backing?.modelSelection ??
        defaults.defaultModelSelection ??
        defaults.fallbackModelSelection ??
        (first && firstModel
          ? { instanceId: first.instanceId, model: firstModel.slug }
          : undefined);
      if (
        selection === undefined ||
        !catalog.some(
          (provider) => provider.enabled && provider.instanceId === selection.instanceId,
        )
      )
        return yield* new DispatcherSlotError({ code: "model_unavailable" });

      const key = dispatcherDigest(request.clientRequestId);
      const commandId = CommandId.make(ROTATION_COMMAND_PREFIX + key);
      const result = yield* orchestrator
        .dispatch({
          type: "thread.create",
          commandId,
          threadId: ThreadId.make("dispatcher:" + key),
          projectId,
          modelSelection: selection,
          runtimeMode: backing?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          title: "Dispatcher",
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
          }),
          Effect.result,
        );
      // A concurrent matching request or a lost acknowledgement can already have committed.
      const recorded = yield* replaySlotRequest(request);
      if (recorded) return recorded;
      if ((yield* readSlot()).revision !== slot.revision)
        return yield* new DispatcherSlotError({ code: "revision_conflict" });
      if (result._tag === "Failure") return yield* result.failure;
      return yield* new DispatcherSlotError({ code: "storage_unavailable" });
    },
    withSql,
    Effect.mapError(storageError),
  );

  const subscribe = Stream.unwrap(
    Effect.gen(function* () {
      const bound = yield* PubSub.subscribe(bindings);
      const afterSequence = yield* events.latestSequence();
      let current = yield* get;
      const changes = Stream.merge(
        Stream.fromSubscription(bound),
        events.stream({ afterSequence, bounded: true }).pipe(
          Stream.filter(
            ({ event, commandId }) =>
              (event.type === "thread.created" &&
                commandId?.startsWith(ROTATION_COMMAND_PREFIX) === true) ||
              (event.threadId === current.binding?.threadId &&
                (event.type.startsWith("thread.") ||
                  event.type.startsWith("run.") ||
                  event.type === "runtime-request.updated" ||
                  event.type === "provider-thread.updated")),
          ),
          Stream.map(() => undefined),
        ),
      );
      return Stream.concat(
        Stream.succeed(current),
        changes.pipe(
          Stream.mapEffect(() => get),
          Stream.filter((next) => {
            if (sameState(next, current)) return false;
            current = next;
            return true;
          }),
        ),
      );
    }),
  ).pipe(Stream.mapError(storageError));

  const observeDegradation = Effect.fn("DispatcherSlotService.observeDegradation")(function (
    environmentId: EnvironmentId,
    publish: (event: DispatcherDegradation) => Effect.Effect<boolean>,
  ) {
    // Thread events wake this worker immediately. The timer detects filesystem-only
    // breakage and retries publication while a degradation is still current.
    return Stream.merge(
      subscribe,
      Stream.tick("30 seconds").pipe(Stream.mapEffect(() => get)),
    ).pipe(
      Stream.runForEach((state) =>
        Effect.gen(function* () {
          const event = dispatcherDegradationFromSlot(state);
          if (!event || !(yield* isDegradationPending(environmentId, event).pipe(readOnly))) return;
          const observed = { ...event, observedAt: DateTime.formatIso(yield* DateTime.now) };
          if (yield* publish(observed)) {
            yield* markDegradationPublished(environmentId, observed);
          }
        }).pipe(withSql),
      ),
      Effect.catch(() => Effect.logWarning("Could not observe Dispatcher slot degradation")),
      Effect.repeat(Schedule.spaced("30 seconds")),
      Effect.asVoid,
    );
  });

  return DispatcherSlotService.of({
    get,
    bind,
    rotate,
    subscribe,
    observeDegradation,
    getFailoverOrder: readFailoverOrder().pipe(readOnly, withSql, Effect.mapError(storageError)),
    setFailoverOrder: Effect.fn("DispatcherSlotService.setFailoverOrder")(
      (input: DispatcherFailoverOrder) =>
        writeFailoverOrder(input).pipe(withSql, Effect.mapError(storageError)),
    ),
  });
});

export const layer = Layer.effect(DispatcherSlotService, make);
