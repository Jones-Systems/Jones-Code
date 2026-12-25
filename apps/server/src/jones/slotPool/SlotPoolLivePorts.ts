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
import {
  deriveLocalTaskLiveness,
  deriveRemoteTaskLiveness,
  isTerminalDelegatedStatus,
  latestIsoTimestamp,
} from "../taskRoster/liveness.ts";
import { slotPoolLaunchCommandId } from "./refillAuthorization.ts";
import {
  type SlotAdmissionTarget,
  type SlotInspectionOutcome,
  type SlotLaunchOutcome,
  SlotPoolLauncher,
  SlotPoolNotifier,
  type SlotPoolWakeEvent,
} from "./SlotPoolPorts.ts";
import type { StoredSlotPoolTemplate } from "./SlotPoolStore.ts";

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

/** Refusals the linked delegation gives before it records a task, so nothing was launched. */
const REFUSED_BEFORE_LAUNCH: ReadonlySet<OrchestratorMcpFailure["code"]> = new Set([
  "invalid_request",
  "runtime_mode_escalation_denied",
  "interaction_mode_escalation_denied",
  "parent_not_active",
  "target_required",
  "provider_unavailable",
  "thread_not_found",
]);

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
      const issuedAt = yield* Clock.currentTimeMillis;
      const scope: McpThreadInvocationScope = {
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
      };
      const result = yield* remoteDelegationOption.value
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
        const recordedTaskId = err.delegationLookup?.taskId;
        if (recordedTaskId === undefined && REFUSED_BEFORE_LAUNCH.has(err.code)) {
          return { kind: "failed", error: err.message };
        }
        // Ambiguous remote launch failure (timeout/transport) fences only this slot.
        return {
          kind: "unknown",
          taskId: recordedTaskId,
          error: err.message,
          lastEvidenceAt: null,
        };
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
    const parentResult = yield* projections
      .getThreadRecords(pool.parentThreadId, ["subagents"])
      .pipe(Effect.result);
    if (parentResult._tag === "Failure") {
      return {
        kind: "unknown",
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        childRunId: slot.childRunId,
        error: "Unable to load parent thread projection during slot pool recovery.",
        lastEvidenceAt: slot.lastEvidenceAt,
      };
    }

    let taskId = slot.taskId;
    if (taskId === null && pool.storedTemplate.resolved?.kind === "local") {
      const commandId = slotPoolLaunchCommandId({
        parentThreadId: pool.parentThreadId,
        poolId: pool.poolId,
        slotIndex: slot.slotIndex,
        generation: slot.generation,
      });
      taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
    }
    const task =
      taskId === null
        ? undefined
        : parentResult.success.subagents.find((candidate) => candidate.id === taskId);

    if (task === undefined && taskId !== null && slot.taskId === null) {
      // A local launch records its task in the same step, so without one the leaf never started.
      return {
        kind: "terminal",
        taskId,
        childThreadId: null,
        childRunId: null,
        // UNKNOWN: the launch itself reported an error. LAUNCHING: the server stopped before it.
        status: slot.state === "UNKNOWN" ? "failed" : "cancelled",
        error: slot.lastError ?? "The leaf was never launched.",
        lastEvidenceAt: slot.lastEvidenceAt,
      };
    }
    if (task === undefined) {
      return {
        kind: "unknown",
        taskId: slot.taskId,
        childThreadId: slot.childThreadId,
        childRunId: slot.childRunId,
        error: "Slot launch evidence missing after restart; fencing slot as UNKNOWN.",
        lastEvidenceAt: slot.lastEvidenceAt,
      };
    }

    if (
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled" ||
      task.status === "interrupted"
    ) {
      if (isTerminalDelegatedStatus(task.status)) {
        return {
          kind: "terminal",
          taskId: task.id,
          childThreadId: task.childThreadId,
          childRunId: slot.childRunId,
          status: task.status,
          error: task.status === "failed" ? (task.result ?? "Delegated leaf failed.") : null,
          lastEvidenceAt: latestIsoTimestamp([task.completedAt, task.updatedAt, task.startedAt]),
        };
      }
    }

    if (task.childThreadId === null) {
      const awaitingAdmission =
        task.remoteChild === undefined && task.status === "waiting" && task.result === null;
      const issuedAt = yield* Clock.currentTimeMillis;
      const scope: McpThreadInvocationScope = {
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
      };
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
      if (liveness === "unknown") {
        return {
          kind: "unknown",
          taskId: task.id,
          childThreadId: null,
          childRunId: null,
          error: "Remote delegated leaf liveness could not be verified.",
          lastEvidenceAt,
        };
      }
      if (liveness === "terminal") {
        return {
          kind: "terminal",
          taskId: task.id,
          childThreadId: null,
          childRunId: null,
          status: "completed",
          error: null,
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
    if (liveness === "unknown") {
      return {
        kind: "unknown",
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: childRun?.id ?? slot.childRunId,
        error: "Delegated leaf run evidence is missing.",
        lastEvidenceAt,
      };
    }
    if (liveness === "terminal") {
      return {
        kind: "terminal",
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: childRun?.id ?? slot.childRunId,
        status: "completed",
        error: null,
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

  return SlotPoolLauncher.of({
    preparePoolCreation,
    resolveAdmissionTarget,
    launchSlot,
    inspectSlot,
  });
});

export const layerLauncher = Layer.effect(SlotPoolLauncher, makeLauncher);

const wakeMessageForEvent = (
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
        key: `unknown:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}`,
        summary: `Slot pool "${event.poolId}" slot ${event.slotIndex} fenced as UNKNOWN`,
        text: `Slot pool "${event.poolId}" fenced slot ${event.slotIndex} (gen ${event.generation}${event.taskId ? `, task ${event.taskId}` : ""}) as UNKNOWN without blocking remaining slots: ${event.error}. Inspect pool_status({ poolId: "${event.poolId}" }).`,
        outcome: "updated",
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
    const notTold = (error: unknown) => failure("orchestration_error", errorMessage(error));
    const parent = yield* projections
      .findThread(event.parentThreadId)
      .pipe(Effect.mapError(notTold));
    if (parent === null || parent.archivedAt !== null || parent.deletedAt !== null) {
      return;
    }
    const payload = wakeMessageForEvent(event);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:slot-pool-wake:${payload.key}`),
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
      })
      .pipe(Effect.mapError(notTold));
  });

  return SlotPoolNotifier.of({ wakeParent });
});

export const layerNotifier = Layer.effect(SlotPoolNotifier, makeNotifier);
