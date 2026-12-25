import {
  CommandId,
  type IsoDateTime,
  MessageId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { SlotPoolTemplate } from "@t3tools/contracts/jones/slotPool";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
} from "../../mcp/delegatedTaskModes.ts";
import { firstLineTitle } from "../../mcp/firstLineTitle.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as DelegatedTaskWorkspace from "../mcp/delegatedTaskWorkspace/DelegatedTaskWorkspace.ts";
import { refuseUnsolicitedSupervision } from "../mcp/delegatedTaskSupervision/DelegatedTaskSupervision.ts";
import { deriveLocalTaskLiveness, deriveRemoteTaskLiveness } from "../taskRoster/liveness.ts";
import { leafEnding } from "./leafEnding.ts";
import { slotPoolLaunchCommandId } from "./refillAuthorization.ts";
import {
  type SlotAdmissionTarget,
  type SlotInspectionOutcome,
  type SlotLaunchOutcome,
  SlotPoolLauncher,
  SlotPoolNotifier,
  type SlotPoolWakeEvent,
} from "./SlotPoolPorts.ts";
import type {
  SlotPoolRecord,
  SlotPoolSlotRecord,
  StoredSlotPoolTemplate,
} from "./SlotPoolStore.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({ code, message });

const errorMessage = (error: unknown): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.length > 0
  ) {
    return error.message;
  }
  return String(error);
};

/** Each try adds at most one rejection, so this only ends a loop that should never happen. */
const MAX_WAKE_REJECTIONS = 1_000;

/** The pool acts as its parent thread, under its own request names. */
const delegationScope = (pool: SlotPoolRecord) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((issuedAt): McpThreadInvocationScope => ({
      environmentId: pool.parentEnvironmentId,
      capabilities: new Set(["orchestration"]),
      issuedAt,
      requestNamespace: `slot-pool:${pool.poolId}`,
      thread: {
        threadId: pool.parentThreadId,
        providerInstanceId: pool.parentProviderInstanceId,
        providerSessionId: pool.parentProviderSessionId,
      },
      client: undefined,
    })),
  );

const mergeOptions = (
  inherited: ReadonlyArray<ProviderOptionSelection> | undefined,
  overrides: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined => {
  if (overrides === undefined) return inherited;
  if (overrides.length === 0) return undefined;
  const byId = new Map<string, ProviderOptionSelection>();
  for (const option of inherited ?? []) byId.set(option.id, option);
  for (const option of overrides) byId.set(option.id, option);
  return Array.from(byId.values());
};

const normalizeTemplate = (template: SlotPoolTemplate): SlotPoolTemplate => {
  if (template.options === undefined || template.target?.options !== undefined) {
    return template;
  }
  return {
    ...template,
    target: {
      ...template.target,
      options: template.options,
    },
  };
};

const resolveLocalModelSelection = Effect.fn("SlotPoolLauncher.resolveLocalModelSelection")(
  function* (input: {
    readonly parentSelection: ModelSelection;
    readonly target: SlotPoolTemplate["target"];
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly projectId: ProjectId;
    readonly serverSettings: Parameters<typeof resolveProjectProviderInstanceEnabled>[0];
  }): Effect.fn.Return<
    {
      readonly modelSelection: ModelSelection;
      readonly supportedRuntimeModes:
        | ReadonlyArray<NonNullable<ServerProvider["supportedRuntimeModes"]>[number]>
        | undefined;
    },
    OrchestratorMcpFailure
  > {
    const requested = input.target;
    const enabledProviders = input.providers.filter(
      (provider) =>
        isProviderAvailable(provider) &&
        resolveProjectProviderInstanceEnabled(
          input.serverSettings,
          input.projectId,
          provider.instanceId,
        ),
    );
    const chosenProvider =
      requested?.providerInstanceId !== undefined
        ? enabledProviders.find((p) => p.instanceId === requested.providerInstanceId)
        : requested?.driverKind !== undefined
          ? enabledProviders.find((p) => p.driver === requested.driverKind)
          : (enabledProviders.find((p) => p.instanceId === input.parentSelection.instanceId) ??
            input.providers.find((p) => p.instanceId === input.parentSelection.instanceId));

    if (chosenProvider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Requested provider (${requested?.providerInstanceId ?? requested?.driverKind ?? input.parentSelection.instanceId}) is unavailable or disabled for this project.`,
      );
    }

    const sameInstance = chosenProvider.instanceId === input.parentSelection.instanceId;
    const requestedModel = requested?.model;
    const resolvedModel =
      requestedModel ??
      (sameInstance
        ? input.parentSelection.model
        : (chosenProvider.models[0]?.slug ?? input.parentSelection.model));
    const sameModel = sameInstance && resolvedModel === input.parentSelection.model;
    const options = mergeOptions(
      sameModel ? input.parentSelection.options : undefined,
      requested?.options,
    );
    const modelSelection: ModelSelection =
      options === undefined || options.length === 0
        ? {
            instanceId: chosenProvider.instanceId,
            model: resolvedModel,
          }
        : {
            instanceId: chosenProvider.instanceId,
            model: resolvedModel,
            options,
          };
    return {
      modelSelection,
      supportedRuntimeModes: chosenProvider.supportedRuntimeModes,
    };
  },
);

/** The slot was taken for a launch that never happened, and no longer can. */
const neverStarted = (slot: SlotPoolSlotRecord): SlotInspectionOutcome => ({
  kind: "terminal",
  taskId: null,
  childThreadId: null,
  childRunId: null,
  // LAUNCHING: the server stopped before it got to the launch, so nothing went wrong with it.
  status: slot.state === "LAUNCHING" ? "cancelled" : "failed",
  error: slot.lastError ?? "The delegated leaf was never launched.",
  lastEvidenceAt: slot.lastEvidenceAt,
});

const isPendingApprovalKind = (kind: string): kind is ProviderRequestKind =>
  kind === "command" ||
  kind === "file-change" ||
  kind === "file-read" ||
  kind === "mcp-elicitation" ||
  kind === "permission";

const makeLauncher = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const remoteDelegationOption = yield* Effect.serviceOption(RemoteDelegation.RemoteDelegation);

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) => failure("orchestration_error", error.message)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failure("invalid_request", `Project ${projectId} not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const preparePoolCreation: SlotPoolLauncher["Service"]["preparePoolCreation"] = Effect.fn(
    "SlotPoolLauncher.preparePoolCreation",
  )(function* (scope, rawTemplate) {
    const template = normalizeTemplate(rawTemplate);
    const parent = yield* threadManagement
      .getThreadRecords(scope.thread.threadId, ["runs"])
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    const parentRun = ThreadManagementService.latestActiveRun(parent);
    if (
      parent.thread.deletedAt !== null ||
      parent.thread.archivedAt !== null ||
      parentRun === undefined ||
      parentRun.rootNodeId === null ||
      parentRun.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "Creating a slot pool requires an active run owned by this MCP provider session.",
      );
    }

    const caller = {
      parentThreadId: scope.thread.threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId,
      parentProviderInstanceId: scope.thread.providerInstanceId,
      parentProviderSessionId: scope.thread.providerSessionId,
      parentEnvironmentId: scope.environmentId,
    } as const;

    const remoteEnvironmentId =
      template.target === undefined
        ? undefined
        : PeerForwarding.remoteTarget(scope, template.target.environmentId);
    if (remoteEnvironmentId !== undefined) {
      if (Option.isNone(remoteDelegationOption)) {
        return yield* failure(
          "invalid_request",
          "Remote delegation is unavailable in this server environment.",
        );
      }
      return {
        caller,
        storedTemplate: {
          template,
          resolved: { kind: "remote", environmentId: remoteEnvironmentId },
        } satisfies StoredSlotPoolTemplate,
      };
    }

    if (
      template.target?.projectId !== undefined &&
      template.target.projectId !== parent.thread.projectId
    ) {
      return yield* failure(
        "invalid_request",
        "A local pool runs in this thread's project. Omit target.projectId, or pass target.environmentId to run in a linked environment.",
      );
    }

    yield* refuseUnsolicitedSupervision(parent.thread, template);

    const childProject = yield* DelegatedTaskWorkspace.resolveDelegatedTaskProject({
      request: template,
      parentProjectId: parent.thread.projectId,
      loadProject: requireProject,
    });
    let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined =
      yield* DelegatedTaskWorkspace.resolveExplicitDelegatedTaskWorkspace({
        request: template,
        project: requireProject(childProject.projectId),
        git: gitDriver,
        launches: threadLaunch,
      });

    if (template.isolation === "worktree") {
      const project = yield* requireProject(parent.thread.projectId);
      const nonGit = yield* threadLaunch
        .isNonGitProject(project.id)
        .pipe(Effect.orElseSucceed(() => false));
      if (nonGit) {
        workspaceStrategy = { type: "worktree", baseRef: "HEAD" };
      } else {
        const base = yield* gitDriver
          .resolveCommit({
            cwd: parent.thread.worktreePath ?? project.workspaceRoot,
            revision: "HEAD",
          })
          .pipe(
            Effect.mapError(() =>
              failure("invalid_request", "Unable to resolve the parent checkout commit."),
            ),
          );
        const branch = parent.thread.branch;
        const branchAtBase =
          branch !== null &&
          (yield* gitDriver
            .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
            .pipe(
              Effect.map((resolved) => resolved.commitSha === base.commitSha),
              Effect.orElseSucceed(() => false),
            ));
        workspaceStrategy = {
          type: "worktree",
          baseRef: branchAtBase ? branch : base.commitSha,
          startFromOrigin: false,
        };
      }
    }

    const providers = yield* providerRegistry.getProviders;
    const serverSettings = yield* serverSettingsService.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const target = yield* resolveLocalModelSelection({
      parentSelection: parent.thread.modelSelection,
      target: template.target,
      providers,
      projectId: childProject.projectId,
      serverSettings,
    });
    const interactionMode = yield* resolveInteractionMode(
      parent.thread.interactionMode,
      template.interactionMode,
    );
    const runtimeMode = yield* resolveRuntimeMode(
      parent.thread.runtimeMode,
      template.runtimeMode,
      target,
    );

    return {
      caller,
      storedTemplate: {
        template,
        resolved: {
          kind: "local",
          modelSelection: target.modelSelection,
          runtimeMode,
          interactionMode,
          projectId: childProject.projectId,
          ...(childProject.commandProjectId === undefined
            ? {}
            : { commandProjectId: childProject.commandProjectId }),
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        },
      } satisfies StoredSlotPoolTemplate,
    };
  });

  const resolveAdmissionTarget: SlotPoolLauncher["Service"]["resolveAdmissionTarget"] = ({
    pool,
    slotIndex,
    generation,
  }): SlotAdmissionTarget => {
    if (pool.storedTemplate.resolved?.kind === "remote") {
      return { skipLocalBroker: true };
    }
    const commandId = slotPoolLaunchCommandId({
      parentThreadId: pool.parentThreadId,
      poolId: pool.poolId,
      slotIndex,
      generation,
    });
    const childThreadId = IdAllocator.derive.delegatedTaskThread({ commandId });
    const childRunId = IdAllocator.derive.run({ threadId: childThreadId, ordinal: 1 });
    return {
      skipLocalBroker: false,
      key: `run:${childRunId}`,
      threadId: childThreadId,
      runId: childRunId,
    };
  };

  const launchSlot: SlotPoolLauncher["Service"]["launchSlot"] = Effect.fn(
    "SlotPoolLauncher.launchSlot",
  )(function* (request): Effect.fn.Return<SlotLaunchOutcome> {
    const { pool, slotIndex, generation } = request;
    const resolved = pool.storedTemplate.resolved;
    const template = pool.storedTemplate.template;
    const title = firstLineTitle(request.title);

    if (resolved?.kind === "remote") {
      if (Option.isNone(remoteDelegationOption)) {
        return {
          kind: "failed",
          error: "Remote delegation is unavailable in this server environment.",
        };
      }
      const remoteDelegation = remoteDelegationOption.value;
      const scope = yield* delegationScope(pool);
      const result = yield* remoteDelegation
        .delegate(scope, {
          ...template,
          task: request.prompt,
          ...(title === undefined ? {} : { title }),
          clientRequestId: request.clientRequestId,
          target: { ...template.target, environmentId: resolved.environmentId },
        })
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        const err = result.failure;
        const taskId = err.delegationLookup?.taskId;
        if (taskId === undefined) {
          const found = yield* remoteDelegation.lookup(scope, {
            environmentId: resolved.environmentId,
            clientRequestId: request.clientRequestId,
          });
          // Refused, or that computer is asleep: nothing was saved, so nothing was sent.
          if (found.launchSaved === false) return { kind: "failed", error: err.message };
        }
        // Ambiguous remote launch failure (timeout/transport) fences only this slot.
        return { kind: "unknown", taskId, error: err.message, lastEvidenceAt: null };
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
      return {
        kind: "accepted",
        taskId: result.success.taskId,
        childThreadId: null,
        childRunId: null,
        liveness: "starting",
        lastEvidenceAt: nowIso,
      };
    }

    if (resolved?.kind !== "local") {
      return {
        kind: "failed",
        error: "Slot pool is missing resolved launch parameters.",
      };
    }

    const commandId = slotPoolLaunchCommandId({
      parentThreadId: pool.parentThreadId,
      poolId: pool.poolId,
      slotIndex,
      generation,
    });
    const dispatchResult = yield* threadManagement
      .dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "server",
        commandId,
        parentThreadId: pool.parentThreadId,
        parentRunId: pool.parentRunId,
        parentNodeId: pool.parentNodeId,
        task: taskPrompt({ task: request.prompt, role: template.role }),
        ...(title === undefined ? {} : { title }),
        modelSelection: resolved.modelSelection,
        runtimeMode: resolved.runtimeMode,
        interactionMode: resolved.interactionMode,
        ...(resolved.workspaceStrategy === undefined
          ? {}
          : { workspaceStrategy: resolved.workspaceStrategy }),
        ...(resolved.commandProjectId === undefined
          ? {}
          : { projectId: resolved.commandProjectId }),
        completionWake: "always",
      })
      .pipe(Effect.result);

    if (dispatchResult._tag === "Failure") {
      const err = dispatchResult.failure;
      const message = userFacingDispatchErrorMessage(err) ?? errorMessage(err);
      if (
        err._tag === "ThreadManagementProviderInstanceDisabledError" ||
        err._tag === "OrchestratorDispatchError"
      ) {
        return { kind: "failed", error: message };
      }
      return { kind: "unknown", error: message, lastEvidenceAt: null };
    }

    const taskEvent = dispatchResult.success.storedEvents.find(
      (stored) =>
        stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
    );
    if (taskEvent?.event.type !== "subagent.updated") {
      return {
        kind: "unknown",
        error: "Delegated task command did not emit a subagent projection event.",
        lastEvidenceAt: null,
      };
    }
    const taskId = taskEvent.event.payload.id;
    const childThreadId = taskEvent.event.payload.childThreadId;
    const childRunEvent = dispatchResult.success.storedEvents.find(
      (stored) => stored.event.type === "run.created" && stored.event.threadId === childThreadId,
    );
    const childRunId =
      childRunEvent?.event.type === "run.created" ? childRunEvent.event.payload.id : null;
    if (
      childThreadId !== null &&
      childRunEvent?.event.type === "run.created" &&
      childRunEvent.event.payload.workspacePreparation !== undefined
    ) {
      yield* threadLaunch
        .prepareRun({
          commandId,
          threadId: childThreadId,
          runId: childRunEvent.event.payload.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Slot pool worktree preparation dispatch failed", {
              poolId: pool.poolId,
              slotIndex,
              generation,
              cause,
            }),
          ),
        );
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    return {
      kind: "accepted",
      taskId,
      childThreadId,
      childRunId,
      liveness: "starting",
      lastEvidenceAt: nowIso,
    };
  });

  const inspectSlot: SlotPoolLauncher["Service"]["inspectSlot"] = Effect.fn(
    "SlotPoolLauncher.inspectSlot",
  )(function* (pool, slot): Effect.fn.Return<SlotInspectionOutcome> {
    const resolved = pool.storedTemplate.resolved;
    const scope = yield* delegationScope(pool);
    const lookup =
      resolved?.kind === "remote" &&
      Option.isSome(remoteDelegationOption) &&
      slot.clientRequestId !== null
        ? remoteDelegationOption.value.lookup(scope, {
            environmentId: resolved.environmentId,
            clientRequestId: slot.clientRequestId,
          })
        : undefined;
    let taskId = slot.taskId;
    let launchSaved = true;
    if (taskId === null && resolved?.kind === "local") {
      const commandId = slotPoolLaunchCommandId({
        parentThreadId: pool.parentThreadId,
        poolId: pool.poolId,
        slotIndex: slot.slotIndex,
        generation: slot.generation,
      });
      taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
    } else if (taskId === null && lookup !== undefined) {
      const found = yield* lookup;
      // Closed for good, so this launch can't start anything later either.
      if (found.localTask === null && found.outcome === "known_no_effect")
        return neverStarted(slot);
      taskId = found.localTask?.taskId ?? null;
      launchSaved = found.launchSaved !== false;
    }

    const parentResult = yield* projections
      .getThreadRecords(pool.parentThreadId, ["subagents"])
      .pipe(Effect.result);
    if (parentResult._tag === "Failure") {
      return {
        kind: "unknown",
        taskId,
        childThreadId: slot.childThreadId,
        childRunId: slot.childRunId,
        error: "Unable to load parent thread projection during slot pool recovery.",
        lastEvidenceAt: slot.lastEvidenceAt,
      };
    }

    const task =
      taskId === null
        ? undefined
        : parentResult.success.subagents.find((candidate) => candidate.id === taskId);

    if (task === undefined) {
      // A launch here saves its task in the same step, and one on a linked computer is saved before
      // it is sent. The parent's other tasks were read just now, so nothing was cleaned up either.
      if (slot.taskId === null && (resolved?.kind === "local" || !launchSaved))
        return neverStarted(slot);
      return {
        kind: "unknown",
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        childRunId: slot.childRunId,
        error: "Slot launch evidence missing after restart; fencing slot as UNKNOWN.",
        lastEvidenceAt: slot.lastEvidenceAt,
      };
    }

    let ending = leafEnding(task);
    if (ending.kind === "unconfirmed" && lookup !== undefined) {
      ending = leafEnding(task, (yield* lookup).stopDuty === "none");
    }
    if (ending.kind !== "open") {
      const leaf = {
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: slot.childRunId,
      };
      return ending.kind === "ended"
        ? { ...ending, ...leaf, kind: "terminal" }
        : { ...ending, ...leaf, kind: "unknown" };
    }

    if (task.childThreadId === null) {
      const awaitingAdmission =
        task.remoteChild === undefined && task.status === "waiting" && task.result === null;
      const remoteRunStatus =
        Option.isSome(remoteDelegationOption) && task.remoteChild !== undefined
          ? yield* remoteDelegationOption.value
              .runStatus(scope, task)
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const observedAt = remoteRunStatus !== null ? yield* DateTime.now : null;
      const waitReason =
        awaitingAdmission && Option.isSome(remoteDelegationOption)
          ? yield* remoteDelegationOption.value.unboundWaitReason(task)
          : undefined;
      const { liveness, lastEvidenceAt } = deriveRemoteTaskLiveness({
        task,
        status:
          remoteRunStatus === "starting"
            ? "starting"
            : remoteRunStatus === "queued"
              ? "queued"
              : "running",
        remoteRunStatus,
        awaitingAdmission,
        hasPendingQuestion: false,
        waitReason,
        observedAt,
      });
      // The task above is still open, and only a task says that its leaf ended.
      if (liveness === "unknown" || liveness === "terminal") {
        return {
          kind: "unknown",
          taskId: task.id,
          childThreadId: null,
          childRunId: null,
          error: "Remote delegated leaf liveness could not be verified.",
          lastEvidenceAt,
        };
      }
      return {
        kind: "live",
        taskId: task.id,
        childThreadId: null,
        childRunId: null,
        liveness,
        lastEvidenceAt,
      };
    }

    const childResult = yield* projections
      .getThreadRecords(task.childThreadId, [
        "runs",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
      ])
      .pipe(Effect.result);
    if (childResult._tag === "Failure") {
      return {
        kind: "unknown",
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: slot.childRunId,
        error: "Child thread projection is unreadable during recovery.",
        lastEvidenceAt: null,
      };
    }

    const child = childResult.success;
    // Only the task row above says the leaf ended. An open task outlives its first run when the leaf
    // carries on in a new one after a restart or an account change, or waits on work it started.
    const activeRun = ThreadManagementService.latestActiveRun(child);
    const childRun = activeRun ?? child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
    const hasPendingQuestion = child.runtimeRequests.some(
      (req) => req.status === "pending" && req.kind === "user_input",
    );
    const pendingApprovalReq = child.runtimeRequests.find(
      (req): req is typeof req & { readonly kind: ProviderRequestKind } =>
        req.status === "pending" && isPendingApprovalKind(req.kind),
    );
    const runStatus = childRun?.status;
    const { liveness, lastEvidenceAt } = deriveLocalTaskLiveness({
      task,
      childLoaded: true,
      childRun,
      effectiveRun: childRun,
      activeRun,
      status:
        runStatus === "queued"
          ? "queued"
          : runStatus === "preparing" || runStatus === "starting"
            ? "starting"
            : "running",
      workState: "working",
      hasPendingQuestion,
      pendingApproval:
        pendingApprovalReq === undefined || childRun === undefined
          ? null
          : {
              requestId: pendingApprovalReq.id,
              kind: pendingApprovalReq.kind,
              runId: childRun.id,
            },
      childThreadUpdatedAt: child.thread.updatedAt,
      providerThreads: child.providerThreads,
      providerTurns: child.providerTurns,
      runtimeRequests: child.runtimeRequests,
    });
    if (liveness === "unknown" || liveness === "terminal") {
      return {
        kind: "unknown",
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: childRun?.id ?? slot.childRunId,
        error: "Delegated leaf run evidence is missing.",
        lastEvidenceAt,
      };
    }
    return {
      kind: "live",
      taskId: task.id,
      childThreadId: task.childThreadId,
      childRunId: childRun?.id ?? slot.childRunId,
      liveness,
      lastEvidenceAt,
    };
  });

  const readEnding: SlotPoolLauncher["Service"]["readEnding"] = Effect.fn(
    "SlotPoolLauncher.readEnding",
  )(function* (pool, taskId) {
    const task = yield* projections
      .getThreadRecords(pool.parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(
        Effect.map(({ subagents }) => subagents.find((candidate) => candidate.id === taskId)),
        Effect.orElseSucceed(() => undefined),
      );
    if (task !== undefined) return leafEnding(task);
    return {
      kind: "unconfirmed",
      error: "The delegated leaf's saved task can't be read.",
      lastEvidenceAt: null,
    };
  });

  const isThreadStopped: SlotPoolLauncher["Service"]["isThreadStopped"] = Effect.fn(
    "SlotPoolLauncher.isThreadStopped",
  )(function* (threadId) {
    const thread = yield* projections
      .getThread(threadId)
      .pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));
    return thread.archivedAt !== null || thread.deletedAt !== null;
  });

  return SlotPoolLauncher.of({
    preparePoolCreation,
    resolveAdmissionTarget,
    launchSlot,
    inspectSlot,
    readEnding,
    isThreadStopped,
  });
});

export const layerLauncher = Layer.effect(SlotPoolLauncher, makeLauncher);

export const wakeMessageForEvent = (
  event: SlotPoolWakeEvent,
): {
  readonly key: string;
  readonly summary: string;
  readonly text: string;
  readonly outcome: "failed" | "updated" | "completed";
  readonly taskId: SlotPoolWakeEvent extends never ? never : string | null;
  readonly childThreadId: SlotPoolWakeEvent extends never ? never : string | null;
} => {
  switch (event.kind) {
    case "breaker_tripped":
      return {
        key: `breaker:${event.poolId}:trip:${event.tripCount}`,
        summary: `Slot pool "${event.poolId}" paused by circuit breaker`,
        text: `Slot pool "${event.poolId}" entered paused_breaker: ${event.reason} (${event.countsSummary}). Inspect pool_status({ poolId: "${event.poolId}" }) and call pool_set_target with resumeBreaker: true after reviewing.`,
        outcome: "failed",
        taskId: null,
        childThreadId: null,
      };
    case "slot_failed":
      return {
        key: `failed:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}`,
        summary: `Slot pool "${event.poolId}" slot ${event.slotIndex} failed`,
        text: `Slot pool "${event.poolId}" slot ${event.slotIndex} (gen ${event.generation}${event.taskId ? `, task ${event.taskId}` : ""}${event.childThreadId ? `, thread ${event.childThreadId}` : ""}) failed: ${event.error}. Inspect pool_status({ poolId: "${event.poolId}" }) to review failures.`,
        outcome: "failed",
        taskId: event.taskId,
        childThreadId: event.childThreadId,
      };
    case "slot_needs_input":
      return {
        key: `needs-input:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}:${event.dedupeKey}`,
        summary: `Slot pool "${event.poolId}" slot ${event.slotIndex} needs input`,
        text: `Slot pool "${event.poolId}" slot ${event.slotIndex} (gen ${event.generation}${event.taskId ? `, task ${event.taskId}` : ""}${event.childThreadId ? `, thread ${event.childThreadId}` : ""}) is NEEDS_INPUT: ${event.detail}. Inspect pool_status({ poolId: "${event.poolId}" }).`,
        outcome: "updated",
        taskId: event.taskId,
        childThreadId: event.childThreadId,
      };
    case "slot_unknown":
      return {
        key: `unknown:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}:${event.since}`,
        summary: `Slot pool "${event.poolId}" slot ${event.slotIndex} fenced as UNKNOWN`,
        text: `Slot pool "${event.poolId}" fenced slot ${event.slotIndex} (gen ${event.generation}${event.taskId ? `, task ${event.taskId}` : ""}) as UNKNOWN without blocking remaining slots: ${event.error}. Inspect pool_status({ poolId: "${event.poolId}" }).`,
        outcome: "updated",
        taskId: event.taskId,
        childThreadId: event.childThreadId,
      };
    case "slot_quarantined":
      return {
        key: `quarantined:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}:${event.since}`,
        summary: `Slot pool "${event.poolId}" slot ${event.slotIndex} needs you to check it`,
        text: `Slot pool "${event.poolId}" can't find out what became of the leaf in slot ${event.slotIndex} (gen ${event.generation}${event.taskId ? `, task ${event.taskId}` : ""}): ${event.error} The slot is now QUARANTINED and stays taken, because that leaf may still be running. Check it, stop it if needed, then free the slot with pool_set_target({ poolId: "${event.poolId}", releaseQuarantined: true, slotIndex: ${event.slotIndex}, generation: ${event.generation} }).`,
        outcome: "failed",
        taskId: event.taskId,
        childThreadId: event.childThreadId,
      };
    case "pool_drained":
      return {
        key: `drained:${event.poolId}`,
        summary: `Slot pool "${event.poolId}" drained`,
        text: `Slot pool "${event.poolId}" finished draining (completed=${event.completed}, failed=${event.failed}).`,
        outcome: "completed",
        taskId: null,
        childThreadId: null,
      };
  }
};

const makeNotifier = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const wakeParent: SlotPoolNotifier["Service"]["wakeParent"] = Effect.fn(
    "SlotPoolNotifier.wakeParent",
  )(function* (event) {
    const notSent = (error: unknown) => failure("orchestration_error", errorMessage(error));
    const parent = yield* projections
      .findThread(event.parentThreadId)
      .pipe(Effect.mapError(notSent));
    if (parent === null || parent.archivedAt !== null || parent.deletedAt !== null) {
      return;
    }
    const payload = wakeMessageForEvent(event);
    const send = (rejections: number) =>
      engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(
          `server:slot-pool-wake:${payload.key}${rejections === 0 ? "" : `:retry:${rejections}`}`,
        ),
        threadId: event.parentThreadId,
        messageId: MessageId.make(`message:slot-pool-wake:${payload.key}`),
        text: payload.text,
        notification: {
          source:
            event.kind !== "breaker_tripped" &&
            event.kind !== "pool_drained" &&
            event.taskId !== null
              ? {
                  kind: "delegated_task",
                  taskIds: [event.taskId],
                  ...(event.childThreadId === null ? {} : { childThreadId: event.childThreadId }),
                }
              : { kind: "system" },
          outcome: payload.outcome,
          summary: payload.summary,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    // A rejection is final for its command ID, so only then is the next ID safe to use. After any
    // other failure the message may have arrived, and the same ID can't deliver it twice.
    for (let rejections = 0; rejections < MAX_WAKE_REJECTIONS; rejections += 1) {
      const wasRejected = yield* send(rejections).pipe(
        Effect.as(false),
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed(true),
        }),
        Effect.mapError(notSent),
      );
      if (!wasRejected) return;
    }
    return yield* notSent("The parent thread rejected this message every time.");
  });

  return SlotPoolNotifier.of({ wakeParent });
});

export const layerNotifier = Layer.effect(SlotPoolNotifier, makeNotifier);
