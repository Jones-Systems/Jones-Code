import { CommandId, type RunAttemptId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  type ProviderAdapterError,
  ProviderAdapterProtocolError,
  ProviderAdapterTurnStartError,
  ProviderAdapterEnsureThreadError,
  hasUnknownRuntimeBinding,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CodexAccountVerificationError,
  CodexPreDispatchError,
} from "@t3tools/provider-core/server/jones/startRefusal";
import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProviderSessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { preparedStartBirth } from "../provider/PreparedStartBirth.ts";
import { UnappliedEnsureThread } from "../provider/StartAdmission.ts";
import { PromptNotApplied } from "../provider/codex/HistoryDeliveryOutcome.ts";
import {
  CurrentEffectClaim,
  findEffectClaimLost,
} from "../workspaceLifecycle/ActiveEffectClaim.ts";
import {
  type AccountBinding,
  type AutoLaunchWorkspace,
  isPhysicalLaunchWorkspaceCurrent,
} from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import { CodexRoutedAccountUsageLimit } from "./codexEvidence.ts";
import { selectAutoAccount } from "./selectAutoAccount.ts";

export interface Replacement {
  readonly attemptId: RunAttemptId;
  readonly thread: OrchestrationV2AppThread;
  readonly binding: AccountBinding;
  readonly workspace: AutoLaunchWorkspace;
  readonly cwd: string;
}

// This is the persisted attempt shape written by replace. Recognize it without
// consulting the mutable account binding or a potentially pruned birth event.
export function isReplacement(
  run: OrchestrationV2Run,
  attempt: OrchestrationV2RunAttempt,
  provider: OrchestrationV2ProviderThread,
) {
  return (
    provider.driver === "codex" &&
    run.ordinal === 1 &&
    attempt.reason === "retry" &&
    attempt.attemptOrdinal === 2
  );
}

interface Source {
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly provider: OrchestrationV2ProviderThread;
  readonly digest: string;
  readonly cwd: string;
  readonly revalidate: (
    owner: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, ProviderAdapterError>;
}

const isProviderAdapterEnsureThreadError = Schema.is(ProviderAdapterEnsureThreadError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapterProtocolError);
const isCodexAccountVerificationError = Schema.is(CodexAccountVerificationError);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapterTurnStartError);
const isPromptNotApplied = Schema.is(PromptNotApplied);
const isCodexRoutedAccountUsageLimit = Schema.is(CodexRoutedAccountUsageLimit);
const isCodexPreDispatchError = Schema.is(CodexPreDispatchError);

// Require the current adapter's own proof, never error text, a nested native
// payload, or even a definitive JSON-RPC rejection after the offer.
export function refusedCodexVerification(error: unknown) {
  return (
    isProviderAdapterEnsureThreadError(error) &&
    error.driver === "codex" &&
    error.cause instanceof UnappliedEnsureThread &&
    error.cause.threadId === error.threadId &&
    isProviderAdapterProtocolError(error.cause.cause) &&
    (isCodexAccountVerificationError(error.cause.cause.cause) ||
      isCodexRoutedAccountUsageLimit(error.cause.cause.cause))
  );
}

function codexRefusal(error: unknown, source: Pick<Source, "run" | "provider">) {
  if (Cause.isCause(error)) {
    if (error.reasons.length !== 1 || !error.reasons.every(Cause.isFailReason)) return false;
    error = Cause.squash(error);
  }
  if (
    hasUnknownRuntimeBinding(error) ||
    findProviderControlOutcomeUnknown(error) ||
    findEffectClaimLost(error)
  )
    return false;
  let reason: unknown;
  if (
    isProviderAdapterTurnStartError(error) &&
    error.driver === "codex" &&
    error.threadId === source.run.threadId &&
    error.providerThreadId === source.provider.id &&
    error.runId === source.run.id &&
    error.refusedBeforePrompt === true &&
    isPromptNotApplied(error.cause)
  ) {
    reason = error.cause.cause;
  } else if (
    isProviderAdapterEnsureThreadError(error) &&
    error.driver === "codex" &&
    error.threadId === source.run.threadId &&
    error.cause instanceof UnappliedEnsureThread &&
    error.cause.threadId === source.run.threadId
  ) {
    reason = error.cause.cause;
  } else return false;
  if (isProviderAdapterProtocolError(reason) && reason.driver === "codex") reason = reason.cause;
  if (isCodexRoutedAccountUsageLimit(reason)) return "exhausted";
  if (isCodexPreDispatchError(reason)) return reason.reason;
  if (
    isCodexAccountVerificationError(reason) &&
    (reason.reason === "timeout" ||
      reason.reason === "overloaded" ||
      reason.reason === "process_exit")
  )
    return reason.reason;
  return false;
}

export const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const sessions = yield* ProviderSessions.ProviderSessionManagerV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const unblocked = Effect.fn("CodexAuto.unblocked")(function* (run: OrchestrationV2Run) {
    if (yield* projections.hasRunInterruptRequest(run.threadId, run.id)) return false;
    const { runtimeRequests } = yield* projections.getThreadRecords(run.threadId, [
      "runtimeRequests",
    ]);
    return !runtimeRequests.some((request) => request.status === "pending");
  });

  // Releasing and reacquiring workspace ownership creates a second race
  // window after the atomic switch. Recheck the committed target all the way
  // through the adapter's last admission before enqueue.
  const stillCurrent = Effect.fn("CodexAuto.stillCurrent")(function* (
    replacement: Replacement,
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
  ) {
    const { binding, workspace, thread: original } = replacement;
    if (
      Option.isNone(projects) ||
      thread.projectId !== original.projectId ||
      thread.branch !== original.branch ||
      thread.worktreePath !== original.worktreePath ||
      thread.runtimeMode !== original.runtimeMode ||
      thread.interactionMode !== original.interactionMode ||
      thread.providerInstanceId !== binding.instanceId ||
      run.providerInstanceId !== binding.instanceId ||
      run.activeAttemptId !== replacement.attemptId ||
      !modelSelectionsEqual(thread.modelSelection, {
        ...original.modelSelection,
        instanceId: binding.instanceId,
      }) ||
      !modelSelectionsEqual(thread.modelSelection, run.modelSelection)
    )
      return false;
    const project = yield* projects.value.get(thread.projectId);
    if (
      Option.isNone(project) ||
      project.value.deletedAt != null ||
      project.value.workspaceRoot !== workspace.projectRoot
    )
      return false;
    const digest = yield* (
      sink.readAutoAccountBinding?.(thread.id, binding.instanceId) ?? Effect.undefined
    );
    return (
      digest === binding.digest &&
      (yield* unblocked(run)) &&
      (yield* isPhysicalLaunchWorkspaceCurrent(workspace).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      ))
    );
  });

  const replace = Effect.fn("CodexAuto.replace")(
    function* (source: Source, error: unknown) {
      const { thread, run, attempt, provider, digest, cwd } = source;
      const refusal = codexRefusal(error, source);
      if (
        provider.driver !== "codex" ||
        run.ordinal !== 1 ||
        attempt.reason !== "initial" ||
        attempt.attemptOrdinal !== 1 ||
        run.restartContinuationOfRunId ||
        run.manualContinuationOfRunId ||
        run.usageLimitContinuationOfRunId ||
        run.contextHandoffId ||
        run.delegatedTaskId ||
        thread.forkedFrom ||
        thread.historyOrigin ||
        provider.forkedFrom ||
        provider.goal ||
        !refusal ||
        Option.isNone(registry) ||
        Option.isNone(projects) ||
        Option.isNone(folders) ||
        Option.isNone(sql)
      )
        return;
      const claim = yield* Effect.serviceOption(CurrentEffectClaim);
      if (Option.isNone(claim)) return;
      const original = yield* claim.value.use(Effect.succeed);
      if (
        original.request.type !== "provider-turn.start" ||
        original.request.runId !== run.id ||
        original.threadId !== thread.id ||
        original.nativeCreationExecutionReference !== undefined
      )
        return;
      // A thread binding alone is insufficient. The same accepted launch must
      // have created this exact run, excluding later explicit sends on an empty thread.
      let launchId = original.commandId;
      let birthId = original.commandId;
      if (run.workspacePreparation !== undefined) {
        // Prepared launches run under a release command. Its retained
        // receipt proves the exact run, attempt, message and checkout,
        // including a launch with a separate initial-message command.
        const db = sql.value;
        const [row, other] = yield* preparedStartBirth(db, {
          threadId: db`${thread.id}`,
          runId: db`${run.id}`,
          releaseCommandId: db`${original.commandId}`,
        });
        if (!row || other || row.parent_id !== null) return;
        launchId = CommandId.make(original.commandId.slice(0, -":release".length));
        birthId = CommandId.make(row.command_id);
      }
      const creation = yield* sink.readByCommandId({ commandId: launchId }).pipe(Stream.runCollect);
      const birth =
        birthId === launchId
          ? creation
          : yield* sink.readByCommandId({ commandId: birthId }).pipe(Stream.runCollect);
      if (
        !creation.some(
          ({ event }) =>
            event.type === "thread.created" &&
            event.threadId === thread.id &&
            modelSelectionsEqual(event.payload.modelSelection, run.modelSelection),
        ) ||
        !birth.some(
          ({ event }) =>
            event.type === "run.created" &&
            event.payload.id === run.id &&
            event.payload.activeAttemptId === attempt.id &&
            event.payload.userMessageId === run.userMessageId,
        )
      )
        return;
      // Process exit invalidates the producer generation. Only an error on
      // this same session can clear it, never a different live generation.
      let expected = provider;
      if (refusal === "process_exit") {
        const live = yield* projections.getTurnStartContext(thread.id, run.id);
        const stopped = live.providerThreads.find((t) => t.id === provider.id);
        if (
          stopped &&
          stopped.runtimeIdentity?.runtimeGeneration === undefined &&
          stopped.providerSessionId === provider.providerSessionId &&
          stopped.nativeThreadRef?.nativeId === provider.nativeThreadRef?.nativeId &&
          live.providerSessions.some(
            (s) => s.id === provider.providerSessionId && s.status === "error",
          )
        )
          expected = stopped;
      }
      yield* source.revalidate(expected);
      if (!(yield* unblocked(run))) return;
      const prepared = yield* (
        sink.readAutoAccountPreparationWorkspace?.(thread.id, run.id) ?? Effect.undefined
      );
      const select = selectAutoAccount({
        ...(prepared === undefined
          ? {}
          : {
              expectedWorkspace: {
                ...prepared,
                worktreePath: prepared.worktreePath ?? thread.worktreePath,
              },
            }),
        projectId: thread.projectId,
        cwd,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        modelSelection: run.modelSelection,
        excludedAccountDigest: digest,
        candidateAllowed: (candidate, selection) =>
          candidate.driver === "codex" &&
          candidate.instanceId !== run.providerInstanceId &&
          modelSelectionsEqual(selection, {
            ...run.modelSelection,
            instanceId: candidate.instanceId,
          }),
      }).pipe(
        Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, registry.value),
        Effect.provideService(ServerSettings.ServerSettingsService, settings),
        Effect.provideService(ProjectStore.ProjectStoreV2, projects.value),
        Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders.value),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const next = yield* Option.isSome(git)
        ? select.pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git.value))
        : select;
      const providerInstanceId = next.binding.instanceId;
      if (next.binding.digest === digest || providerInstanceId === run.providerInstanceId) return;
      const bindings = makeAccountBindingStore(sql.value, makeJonesTablePresence(sql.value));
      const threadId = thread.id;
      const runId = run.id;
      const ordinal = { runId, attemptOrdinal: 2 };
      const attemptId = ids.derive.runAttempt(ordinal);
      const nodeId = ids.derive.rootNodeAttempt(ordinal);
      const driver = provider.driver;
      const providerThreadId = ids.derive.pendingProviderThread({ driver, attemptId });
      const providerSessionId = ids.derive.providerSession({ providerInstanceId });
      const checkpointScopeId = yield* ids.allocate.checkpointScope({ threadId, name: "root" });
      const modelSelection = { ...run.modelSelection, instanceId: providerInstanceId };
      yield* source.revalidate(expected);
      // Same custody and transaction as writeWithStartClaim. No native request
      // or catalog observation runs under the writer lock.
      const unbound =
        provider.nativeThreadRef === null &&
        provider.runtimeIdentity == null &&
        provider.status === "not_loaded";
      const replaced = yield* claim.value.use(() =>
        sink.withProviderBatch(
          Effect.gen(function* () {
            yield* claim.value.check;
            yield* sink.assertRuntimeStopStartAllowed({ threadId, runId });
            if (!(yield* unblocked(run))) return;
            const fresh = yield* projections.getTurnStartContext(threadId, runId);
            const current = fresh.runs.find((row) => row.id === runId);
            const active = fresh.attempts.find((row) => row.id === attempt.id);
            const owner = fresh.providerThreads.find((row) => row.id === provider.id);
            const root = fresh.nodes.find((row) => row.id === run.rootNodeId);
            const project = yield* projects.value.get(thread.projectId);
            if (
              Option.isNone(project) ||
              project.value.workspaceRoot !== next.workspace.projectRoot ||
              project.value.deletedAt != null ||
              fresh.thread.projectId !== thread.projectId ||
              fresh.thread.worktreePath !== thread.worktreePath ||
              fresh.thread.branch !== thread.branch ||
              fresh.thread.archivedAt ||
              fresh.thread.deletedAt ||
              fresh.thread.settledAt ||
              fresh.thread.runtimeMode !== thread.runtimeMode ||
              fresh.thread.interactionMode !== thread.interactionMode ||
              fresh.thread.providerInstanceId !== run.providerInstanceId ||
              (fresh.thread.activeProviderThreadId !== null &&
                fresh.thread.activeProviderThreadId !== provider.id) ||
              !modelSelectionsEqual(fresh.thread.modelSelection, run.modelSelection) ||
              current?.status !== run.status ||
              current.activeAttemptId !== attempt.id ||
              current.providerThreadId !== provider.id ||
              current.providerInstanceId !== run.providerInstanceId ||
              current.userMessageId !== run.userMessageId ||
              !modelSelectionsEqual(current.modelSelection, run.modelSelection) ||
              active?.status !== attempt.status ||
              active.providerTurnId !== null ||
              active.providerSettlement != null ||
              active.providerThreadId !== provider.id ||
              active.providerInstanceId !== run.providerInstanceId ||
              owner?.providerSessionId !== provider.providerSessionId ||
              owner.providerInstanceId !== run.providerInstanceId ||
              owner.runtimeIdentity?.runtimeGeneration !==
                expected.runtimeIdentity?.runtimeGeneration ||
              (expected !== provider &&
                !fresh.providerSessions.some(
                  (s) => s.id === provider.providerSessionId && s.status === "error",
                )) ||
              owner.nativeThreadRef?.nativeId !== provider.nativeThreadRef?.nativeId ||
              owner.goal ||
              owner.pendingBackgroundTasks?.length ||
              owner.unconfirmedBackgroundTasks?.length ||
              fresh.providerThreads.length !== 1 ||
              fresh.providerTurns.length ||
              fresh.attempts.length !== 1 ||
              fresh.contextHandoffs.length ||
              !root ||
              root.id !== active.rootNodeId ||
              current.rootNodeId !== root.id ||
              root.providerTurnId !== null ||
              root.completedAt !== null
            )
              return;

            const now = yield* DateTime.now;
            const target = { threadId, providerInstanceId, occurredAt: now };
            const previous = {
              ...target,
              providerInstanceId: run.providerInstanceId,
              runId,
              nodeId: root.id,
            };
            const replacement = { ...target, runId, nodeId };
            const eventId = ids.allocate.event({ threadId });
            const events: OrchestrationV2DomainEvent[] = [
              {
                ...previous,
                id: yield* eventId,
                type: "run-attempt.updated",
                payload: { ...active, status: "superseded", completedAt: now },
              },
              {
                ...previous,
                id: yield* eventId,
                type: "node.updated",
                payload: { ...root, status: "interrupted", completedAt: now },
              },
              {
                ...previous,
                id: yield* eventId,
                type: "provider-thread.updated",
                driver,
                payload: {
                  ...owner,
                  status: owner.nativeThreadRef === null ? "not_loaded" : "idle",
                  updatedAt: now,
                },
              },
              {
                ...target,
                id: yield* eventId,
                type: "thread.provider-switched",
                payload: {
                  ...fresh.thread,
                  providerInstanceId,
                  modelSelection,
                  activeProviderThreadId: providerThreadId,
                  updatedAt: now,
                },
              },
              {
                ...target,
                id: yield* eventId,
                type: "provider-thread.updated",
                driver,
                payload: {
                  id: providerThreadId,
                  driver,
                  providerInstanceId,
                  providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: "not_loaded",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                ...replacement,
                id: yield* eventId,
                type: "run.updated",
                payload: {
                  ...current,
                  modelSelection,
                  providerInstanceId,
                  providerThreadId,
                  activeAttemptId: attemptId,
                  rootNodeId: nodeId,
                  status: "starting",
                  startedAt: null,
                },
              },
              {
                ...replacement,
                id: yield* eventId,
                type: "run-attempt.created",
                payload: {
                  ...ordinal,
                  id: attemptId,
                  rootNodeId: nodeId,
                  providerInstanceId,
                  providerThreadId,
                  providerTurnId: null,
                  providerSettlement: null,
                  status: "pending",
                  reason: "retry",
                  startedAt: null,
                  completedAt: null,
                },
              },
              {
                ...replacement,
                id: yield* eventId,
                type: "node.updated",
                payload: {
                  ...root,
                  id: nodeId,
                  rootNodeId: nodeId,
                  providerThreadId,
                  status: "pending",
                  checkpointScopeId,
                  startedAt: null,
                },
              },
              {
                ...replacement,
                id: yield* eventId,
                type: "checkpoint-scope.created",
                payload: {
                  id: checkpointScopeId,
                  threadId,
                  runId,
                  nodeId,
                  parentScopeId: null,
                  providerThreadId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd,
                  createdAt: now,
                },
              },
            ];
            // UnappliedEnsureThread proves thread/start never ran. No writer
            // exists to retire. Loaded threads always take normal retirement.
            if (unbound && provider.providerSessionId !== null)
              events.push({
                ...previous,
                id: yield* eventId,
                type: "provider-session.detached",
                driver,
                payload: {
                  providerSessionId: provider.providerSessionId,
                  detachedAt: now,
                  reason: "Auto verification refused before thread creation.",
                },
              });
            const result = yield* sink.writeIfRunCurrent({
              threadId,
              runId,
              activeAttemptId: attempt.id,
              expectedStatus: run.status,
              expectedProviderThreadId: provider.id,
              events,
            });
            if (!result.committed) return;
            yield* bindings.replace(
              threadId,
              { instanceId: run.providerInstanceId, digest },
              next.binding,
            );
            return attemptId;
          }),
        ),
      );
      if (replaced && unbound && provider.providerSessionId !== null) {
        yield* sessions
          .detach({
            providerSessionId: provider.providerSessionId,
            threadId,
            revokeMcpCredential: true,
            detail: "Auto verification refused before thread creation.",
          })
          .pipe(Effect.ignore);
      }
      return replaced
        ? { attemptId: replaced, thread, binding: next.binding, workspace: next.workspace, cwd }
        : undefined;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );
  return { replace, stillCurrent };
});
