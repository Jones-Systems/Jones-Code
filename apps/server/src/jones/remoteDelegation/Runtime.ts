import { makePendingAnswers, type PendingAnswer } from "./PendingAnswers.ts";
import type { LinkedDelegatedSendResult } from "./SendProof.ts";
import * as ToolFailures from "../../mcp/ToolFailures.ts";
import { followUpOwnerRun } from "../../orchestration-v2/CommandPolicy.ts";
import * as DurableFollowUp from "./FollowUp.ts";
import {
  CommandId,
  type EnvironmentId,
  NodeId,
  type ProjectId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpTaskCancelResult,
} from "@t3tools/contracts/orchestratorMcp";
import { type ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { callerKeyNamespace } from "../mcp/callerKeyNamespace.ts";
import * as Option from "effect/Option";

import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../../mcp/delegatedTaskModes.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as RemoteLifecycle from "./Lifecycle.ts";
import { delegateLaunchKey } from "./IntentStore.ts";
import * as PeerMonitor from "./PeerMonitor.ts";
import * as FinalText from "./FinalText.ts";
import { goalStopNote } from "./BlockingQuestions.ts";
import * as ObservationSupport from "./ObservationSupport.ts";
import { DELEGATED_TASK_STOP_VERSION, StopDelegatedTaskTool } from "./StopIngress.ts";
import { refuseUnsolicitedSupervision } from "../mcp/delegatedTaskSupervision/DelegatedTaskSupervision.ts";

import type { RemoteDelegation } from "../../peer/RemoteDelegation.ts";
import * as FollowerSupervision from "./FollowerSupervision.ts";
import {
  makeStopDebt,
  owesRemoteStop,
  stopReasonOf,
  type StopReason,
  unconfirmedStop,
} from "./StopDebt.ts";
import { FollowRetrySchedule, makeStopContactGate } from "./retrySchedule.ts";
import { incompleteLinkedProjects, scanLinkedProjects } from "./shared.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";
/** One forwarded call per round: a longer wait would be split into a second, short one. */
const FOLLOW_WAIT_MS = PeerForwarding.FORWARDED_WAIT_CHUNK_MS;
/** A wait there ends only with the run, so a queued one is looked at again soon to see it start. */
const PENDING_WAIT_MS = 15_000;
/** Scan cadence and minimum age for periodic follow-up recovery. */
const UNCERTAIN_SEND_RECONCILE_MS = 2 * 60_000;
/** A follower that hits this many defects in a row ends instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
type ThreadScope = McpInvocationContext.McpThreadInvocationScope;
const missingTarget = (error: OrchestratorMcpFailure) =>
  error.code === "thread_not_found" || error.code === "run_not_found";

/**
 * `orchestrator_capabilities` there. The orchestrator toolkit imports this
 * runtime through RemoteDelegation, so the tool is described here.
 */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const resultLocks = yield* KeyedLock.make<string>();
  const followRetrySchedule = yield* FollowRetrySchedule;
  // Owed Stops to one environment back off together, across tasks and re-activations.
  const stopContact = yield* makeStopContactGate;
  const stopAttempts = new Map<NodeId, number>();
  const stopDebt = yield* makeStopDebt;
  const monitor = yield* PeerMonitor.make;
  const durableFollowUps = yield* DurableFollowUp.make;
  const lifecycle = yield* RemoteLifecycle.make(
    (parentThreadId, taskId) =>
      followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers), Effect.asVoid),
    // Lookup reads projection evidence without the transcript import on management reads.
    projections.getThreadRecords,
  );

  const answerOwner = yield* Effect.serviceOption(DurableFollowUp.FollowUpCommandOwner);
  const answerFailed = () =>
    ToolFailures.orchestrationFailure(
      "follow_up",
      "The answer was sent, but its task could not be recorded. Read the linked thread instead of answering again.",
    );
  // A message answer may start a run just as its original task returns. That task
  // owns the run unless its result still names the unanswered question.
  const pendingAnswers = makePendingAnswers(sql);
  type Answer = Omit<PendingAnswer, "candidates"> & { readonly candidates?: ReadonlyArray<NodeId> };
  const trackAnswer = Effect.fn("RemoteDelegation.trackAnswer")(function* (
    answer: Answer,
  ): Effect.fn.Return<NodeId | undefined, OrchestratorMcpFailure> {
    const { parentThreadId, environmentId, requestId: answeredRequestId } = answer;
    const forget = pendingAnswers
      .remove(answer)
      .pipe(Effect.mapError(answerFailed), Effect.as(undefined));
    const sequence = yield* threads
      .getThreadEventSequence(parentThreadId)
      .pipe(Effect.mapError(answerFailed));
    const parent = yield* threads
      .getThreadRecords(parentThreadId, ["runs", "subagents"], {
        runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
        includeLatestExecutedRun: true,
      })
      .pipe(Effect.mapError(answerFailed));
    const there = parent.subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === answer.threadId,
    );
    if (
      there.some(
        (task) =>
          task.remoteChild?.runId === answer.runId || task.remoteResultRunId === answer.runId,
      )
    )
      return yield* forget;
    const candidates =
      answer.candidates === undefined
        ? there
        : there.filter((task) => answer.candidates?.includes(task.id));
    const known = candidates.find((task) =>
      task.openQuestionRequestIds?.includes(answeredRequestId),
    );
    if (known === undefined) {
      const openIds = candidates.filter((task) => task.result === null).map((task) => task.id);
      if (openIds.length === 0) return yield* forget;
      const pending = { ...answer, candidates: answer.candidates ?? openIds };
      if (answer.candidates === undefined)
        yield* pendingAnswers.save(pending).pipe(Effect.mapError(answerFailed));
      // Replay from the sequence before the read so a close racing this answer is not missed.
      yield* FollowerSupervision.retry(
        Effect.suspend(() => {
          const open = new Set(openIds);
          return threads
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: sequence,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(({ event }) => {
                if (
                  event.type !== "subagent.updated" ||
                  event.payload.result === null ||
                  !open.delete(event.payload.id)
                )
                  return false;
                // A sibling in the same queue can finish before the task that asked.
                return (
                  open.size === 0 ||
                  event.payload.openQuestionRequestIds?.includes(answeredRequestId) === true
                );
              }),
              Stream.runHead,
            );
        }),
        { operation: "answers" },
      ).pipe(
        Effect.flatMap(() =>
          FollowerSupervision.retry(
            resumeAnswer(pending).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Unable to record a late remote answer", { cause }),
              ),
            ),
            { operation: "answers" },
          ),
        ),
        Effect.provideService(FollowRetrySchedule, followRetrySchedule),
        Effect.forkIn(followers),
      );
      return;
    }
    const ownerRun = followUpOwnerRun(parent.runs);
    if (known.status === "cancelled" || known.status === "interrupted") return yield* forget;
    if (
      known.remoteChild === undefined ||
      known.model === null ||
      ownerRun?.rootNodeId == null ||
      Option.isNone(answerOwner)
    )
      return yield* answerFailed();
    const previous = yield* taskBinding(parentThreadId, known.id, known.remoteChild);
    const owner = answerOwner.value;
    const commandId = CommandId.make(
      `command:remote-answer:${yield* random.uuidV4().pipe(Effect.orDie)}`,
    );
    const command = {
      type: "delegated_task.remote.request" as const,
      commandId,
      parentThreadId,
      parentRunId: ownerRun.id,
      parentNodeId: ownerRun.rootNodeId,
      task: answer.message,
      ...(known.title === null ? {} : { title: known.title }),
      driver: known.driver,
      modelSelection: known.modelSelection ?? {
        instanceId: known.providerInstanceId,
        model: known.model,
      },
      remoteChild: {
        environmentId,
        threadId: answer.threadId,
        label: known.remoteChild.label,
        runId: answer.runId,
      },
      completionWake: "always" as const,
      ...(answer.queued === 1 ? { queued: true } : {}),
    };
    const taskId = yield* owner.inParentTransaction(
      parentThreadId,
      Effect.gen(function* () {
        const recorded = yield* owner.dispatch(command);
        const event = recorded.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        )?.event;
        if (
          event === undefined ||
          typeof event.payload !== "object" ||
          event.payload === null ||
          !("id" in event.payload) ||
          typeof event.payload.id !== "string"
        )
          return yield* answerFailed();
        const id = NodeId.make(event.payload.id);
        yield* durableFollowUps.recordAnswer(
          commandId,
          id,
          parentThreadId,
          environmentId,
          answer.threadId,
          answer.runId,
          previous.generation,
        );
        yield* forget;
        return id;
      }),
    );
    yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
    return taskId;
  });

  const resumeAnswer = (
    answer: Answer,
  ): Effect.Effect<NodeId | undefined, OrchestratorMcpFailure> =>
    resultLocks.withLock(
      canonicalJsonDigest([
        answer.parentThreadId,
        answer.environmentId,
        answer.threadId,
        answer.runId,
      ]),
      trackAnswer(answer).pipe(Effect.retry({ times: 2 })),
    );

  const followUp: RemoteDelegation["Service"]["followUp"] = (
    scope,
    environmentId,
    request,
    sent,
  ) => {
    if (scope.thread === undefined) return Effect.succeed(sent);
    if (request.answeredRequestId !== undefined) {
      return resumeAnswer({
        parentThreadId: scope.thread.threadId,
        environmentId,
        threadId: sent.threadId,
        runId: sent.runId,
        requestId: request.answeredRequestId,
        message: request.message,
        queued: sent.status === "queued" ? 1 : 0,
      }).pipe(Effect.map((taskId) => (taskId === undefined ? sent : { ...sent, taskId })));
    }
    // A normal SEND committed its reservation and binding inside peer forwarding.
    if (sent.taskId === undefined) return Effect.succeed(sent);
    return followOne(scope.thread.threadId, sent.taskId).pipe(
      Effect.forkIn(followers),
      Effect.as(sent),
    );
  };

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
    expectedGeneration: string,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    if (identity === null) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const rows = yield* scanLinkedProjects(
      (cursor) =>
        forwarding.call(
          scope,
          ProjectToolkit.tools.t3_project_list,
          environmentId,
          { cursor, limit: 100 },
          { expectedGeneration },
        ),
      (project) => project,
    );
    if (rows === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: incompleteLinkedProjects,
      });
    const matches = projectsWithRepository(rows, identity);
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${identity.canonicalKey}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /**
   * The instance there of the driver the caller named, preferring the one this
   * thread runs on, as a task here does. Read from that side's capabilities, so
   * a model of another driver never runs on this thread's instance id there.
   */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
    expectedGeneration: string,
  ) {
    const { providers } = yield* forwarding.call(
      scope,
      RemoteCapabilitiesTool,
      environmentId,
      {},
      { expectedGeneration },
    );
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const findTaskBinding = Effect.fn("RemoteDelegation.findTaskBinding")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const followUp = yield* durableFollowUps.byTask(taskId);
    const launch = followUp === undefined ? yield* lifecycle.byTask(taskId) : undefined;
    const envelope = followUp?.envelope ?? launch?.envelope;
    if (envelope === undefined && remote.runId !== undefined) {
      const generation = yield* durableFollowUps.answerGeneration(
        taskId,
        parentThreadId,
        remote.environmentId,
        remote.threadId,
        remote.runId,
      );
      return generation === undefined ? undefined : { generation, followUp: undefined };
    }
    if (
      envelope?.linkGeneration === undefined ||
      envelope.environmentId !== remote.environmentId ||
      envelope.scope.thread.threadId !== parentThreadId ||
      (followUp !== undefined && followUp.envelope.send.arguments.threadId !== remote.threadId) ||
      (launch?.launched != null && launch.launched.threadId !== remote.threadId)
    )
      return undefined;
    return { generation: envelope.linkGeneration, followUp };
  });

  const taskBinding = Effect.fn("RemoteDelegation.taskBinding")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const binding = yield* findTaskBinding(parentThreadId, taskId, remote);
    if (binding === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The original linked task binding is unavailable.",
      });
    return binding;
  });

  /**
   * The link generation to read a task's thread through. Reading needs no authority from the link
   * that launched the task, so a renewed link to the same environment takes over. Stop never does:
   * `stopThere` stays bound to the original.
   */
  const readGeneration = (environmentId: EnvironmentId, original: string) =>
    links
      .currentGeneration(environmentId)
      .pipe(Effect.map((current) => Option.getOrElse(current, () => original)));

  const observe: RemoteDelegation["Service"]["observe"] = Effect.fn("RemoteDelegation.observe")(
    function* (scope, task) {
      const remote = task.remoteChild;
      if (remote !== undefined && (task.result === null || owesRemoteStop(task)))
        yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
      if (remote?.runId === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "Remote child progress is unavailable: the original remote run is not attributed.",
        });
      const binding = yield* taskBinding(scope.thread.threadId, task.id, remote);
      const generation = yield* readGeneration(remote.environmentId, binding.generation).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      );
      const snapshot = yield* forwarding.readThread(
        scope,
        remote.environmentId,
        {
          threadId: remote.threadId,
          childProgressForRunId: remote.runId,
          limit: 1,
        },
        generation,
      );
      const observation = snapshot.remoteObservation;
      if (observation === undefined || observation.childProgress === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "Remote child progress is unsupported by this linked environment. Upgrade the receiving server to observe later runs.",
        });
      if (
        observation.environmentId !== remote.environmentId ||
        observation.threadId !== remote.threadId ||
        observation.originalRunId !== remote.runId
      )
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Remote child progress returned a mismatched task binding.",
        });
      const progress = observation.childProgress;
      const latestTerminalSummary =
        progress.latestTerminalRunId === null
          ? null
          : ((yield* lastReply(
              scope,
              remote,
              progress.latestTerminalRunId,
              progress.latestTerminalStatus === "failed",
              progress.latestTerminalStatus === "completed",
              generation,
            )) ?? null);
      return { observation, latestTerminalSummary };
    },
  );

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const key = input.clientRequestId ?? (yield* random.uuidV4().pipe(Effect.orDie));
      const launchKey = delegateLaunchKey(scope.thread.threadId, key);
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(callerKeyNamespace(scope))}:remote-delegate:${encodeURIComponent(key)}`,
      );
      const lookupKey = { clientRequestId: key, environmentId: input.target.environmentId };
      const withFailureEvidence = <A>(effect: Effect.Effect<A, OrchestratorMcpFailure>) =>
        effect.pipe(
          Effect.catch((error) =>
            lifecycle.addFailureEvidence(scope, lookupKey, error).pipe(Effect.flatMap(Effect.fail)),
          ),
        );
      const replayed = yield* withFailureEvidence(lifecycle.replay(commandId, input));
      if (replayed !== undefined) return { ...replayed, ...lookupKey };
      // Intents from before thread-scoped command ids can replay after their parent run ends.
      if (input.clientRequestId !== undefined) {
        const previous = yield* withFailureEvidence(
          lifecycle.byCallerKey(scope.thread.threadId, launchKey, input),
        );
        const resumed =
          previous === undefined
            ? undefined
            : yield* withFailureEvidence(lifecycle.replay(previous.commandId, input));
        if (resumed !== undefined) return { ...resumed, ...lookupKey };
      }
      const parent = yield* threads
        .getThreadRecords(scope.thread.threadId, ["runs"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
        })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
              new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "The calling thread was not found.",
              }),
          ),
        );
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      yield* refuseUnsolicitedSupervision(parent.thread, input);
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      if (input.isolation !== undefined && input.workspaceStrategy !== undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass isolation or workspaceStrategy, not both.",
        });
      const linkGeneration = yield* links.currentGeneration(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to capture the destination link.",
            }),
        ),
      );
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to read the destination link.",
            }),
        ),
      );
      if (link === undefined || linkGeneration === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The destination is not linked.",
        });
      // The destination resolves omitted worktree base/defaults in its normal launch service.
      // A parent commit or uncommitted files from this host never substitute for that base.
      // Shared is explicit so the peer's own new-thread default (possibly worktree) does not apply.
      const workspaceStrategy =
        input.workspaceStrategy ??
        (input.isolation === "worktree"
          ? { type: "worktree" as const }
          : { type: "root" as const });
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
      const instanceId =
        target.driverKind === undefined
          ? (target.providerInstanceId ?? inherited.instanceId)
          : yield* resolveRemoteInstance(
              scope,
              target.environmentId,
              {
                driverKind: target.driverKind,
                providerInstanceId: target.providerInstanceId,
                inheritedInstanceId: inherited.instanceId,
              },
              linkGeneration,
            );
      const model =
        target.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass target.model from orchestrator_capabilities with this environmentId.",
        });
      }
      const inheritedOptions =
        instanceId === inherited.instanceId && model === inherited.model
          ? // Unset here stays unset there, where omitted options mean the ones saved there.
            (inherited.options ?? [])
          : undefined;
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId ?? input.projectId,
        linkGeneration,
      );
      const task = taskPrompt(input);
      // A narrower destination cannot grant the provider's inherited native mode.
      let options = target.options ?? inheritedOptions;
      if (
        target.options === undefined &&
        inheritedOptions !== undefined &&
        (parent.thread.runtimeMode !== "full-access" || link.access !== "full-access")
      ) {
        const providers = Option.isSome(providerRegistry)
          ? yield* providerRegistry.value.getProviders
          : [];
        options = withoutAgentModePicks(
          inheritedOptions,
          providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === instanceId),
          ),
        );
      }
      const modelSelection = { instanceId, model, ...(options === undefined ? {} : { options }) };
      const reserved = yield* lifecycle
        .submit(
          commandId,
          input,
          {
            scope: {
              environmentId: scope.environmentId,
              requestNamespace: scope.requestNamespace,
              thread: scope.thread,
            },
            environmentId: target.environmentId,
            linkedAt: DateTime.formatIso(link.linkedAt),
            linkGeneration,
            label: link.label,
            launch: {
              projectId,
              title: input.title ?? parent.thread.title,
              modelSelection,
              ...(runtimeMode === undefined ? {} : { runtimeMode }),
              ...(interactionMode === undefined ? {} : { interactionMode }),
              workspaceStrategy,
              message: task,
              clientRequestId: launchKey,
              delegatedFrom: {
                environmentId: hereId,
                threadId: parent.thread.id,
                title: parent.thread.title,
              },
            },
            request: {
              type: "delegated_task.remote.request",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task,
              ...(input.title === undefined ? {} : { title: input.title }),
              driver: ProviderDriverKind.make("remote"),
              modelSelection,
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            },
          },
          input.clientRequestId === undefined ? undefined : launchKey,
        )
        .pipe(withFailureEvidence);
      return { ...reserved, ...lookupKey };
    },
  );

  /** When a task was bound to its run there; absent for a task launched before intents were kept. */
  const readMatchedAt = Effect.fn("RemoteDelegation.readMatchedAt")(
    function* (taskId: NodeId) {
      const intent = (yield* lifecycle.byTask(taskId)) ?? (yield* durableFollowUps.byTask(taskId));
      if (intent === undefined) return undefined;
      const receipt = yield* threads.getCommandReceipt(CommandId.make(`${intent.commandId}:bind`));
      return Option.getOrUndefined(receipt)?.acceptedAt;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /**
   * Each completion attempt uses its own command so one failed attempt cannot block its successor.
   * A refusal because cancel, Stop or an earlier report already supplied the result is terminal.
   * stoppedThere discharges remote stop debt even for a task whose result already exists.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | "unconfirmed" | undefined,
    stopCount?: number,
    /** Only what the provider there reported for the result run; never the requested model. */
    executedModel?: string,
    /** The run there whose answer this is, when every task it ends gets that same answer. */
    remoteResultRunId?: RunId,
    openQuestionRequestIds?: ReadonlyArray<RuntimeRequestId>,
  ) {
    const attempt = yield* random.uuidV4().pipe(Effect.orDie);
    const matchedAt = yield* readMatchedAt(taskId);
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(executedModel === undefined ? {} : { executedModel }),
        ...(remoteResultRunId === undefined ? {} : { remoteResultRunId }),
        ...(openQuestionRequestIds?.length ? { openQuestionRequestIds } : {}),
        ...(matchedAt === undefined ? {} : { matchedAt }),
      })
      .pipe(
        Effect.catch((error) =>
          threads
            .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
            .pipe(
              Effect.flatMap(({ subagents }) =>
                subagents.find((task) => task.id === taskId)?.result != null
                  ? Effect.void
                  : Effect.fail(error),
              ),
            ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const stopThere = Effect.fn("RemoteDelegation.stopThere")(function* (
    scope: ThreadScope,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const owed = (reason: StopReason) =>
      unconfirmedStop("The exact linked task Stop remains owed.", reason);
    const unreadable = () => owed("read_unavailable");
    if (remote.runId === undefined) return { parked: "run_unattributed" } as const;
    const binding = yield* findTaskBinding(scope.thread.threadId, taskId, remote).pipe(
      Effect.mapError(unreadable),
    );
    if (binding === undefined) return { parked: "binding_unavailable" } as const;
    const { generation, followUp } = binding;
    // A new link cannot inherit an old Stop. A failed lookup still needs backoff.
    const linkLost = links.currentGeneration(remote.environmentId).pipe(
      Effect.mapError(unreadable),
      Effect.map((current) => {
        if (Option.isNone(current)) return { parked: "link_unavailable" } as const;
        return current.value === generation ? undefined : ({ parked: "link_replaced" } as const);
      }),
    );
    const before = yield* linkLost;
    if (before !== undefined) return before;
    // Replacing the link during a call refuses that call, and nothing is sent to the new one.
    const failed = (error: OrchestratorMcpFailure) =>
      linkLost.pipe(
        Effect.filterOrFail(
          (lost) => lost !== undefined,
          () => owed(stopReasonOf(error)),
        ),
      );
    const options = { existingTask: true, expectedGeneration: generation } as const;
    const capabilities = yield* forwarding
      .call(scope, RemoteCapabilitiesTool, remote.environmentId, {}, options)
      .pipe(Effect.result);
    if (capabilities._tag === "Failure") return yield* failed(capabilities.failure);
    const { features } = capabilities.success;
    if (features.delegatedTaskStopVersion !== DELEGATED_TASK_STOP_VERSION)
      return yield* owed("peer_version_unsupported");
    const target = {
      taskId,
      threadId: remote.threadId,
      originalRunId: remote.runId,
      generation: remote.stopCount ?? 0,
    };
    let sendProof:
      | {
          readonly clientRequestId: string;
          readonly requestDigest: string;
          readonly threadCreatedAt: string;
        }
      | undefined;
    if (followUp !== undefined) {
      const key = followUp.envelope.send.arguments.clientRequestId;
      if (typeof key !== "string") return yield* owed("missing_send_proof");
      sendProof = {
        clientRequestId: key,
        requestDigest: followUp.envelope.requestDigest,
        threadCreatedAt: followUp.envelope.targetCreatedAt,
      };
    }
    const accepted = yield* forwarding
      .call(
        scope,
        StopDelegatedTaskTool,
        remote.environmentId,
        { ...target, ...(sendProof === undefined ? {} : { followUp: sendProof }) },
        options,
      )
      .pipe(Effect.result);
    if (accepted._tag === "Failure") {
      if (missingTarget(accepted.failure)) return { parked: "target_missing" } as const;
      return yield* failed(accepted.failure);
    }
    if (
      accepted.success.threadId !== target.threadId ||
      accepted.success.originalRunId !== target.originalRunId ||
      accepted.success.taskId !== target.taskId ||
      accepted.success.generation !== target.generation
    )
      return yield* owed("response_mismatch");
    return "confirmed" as const;
  });

  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId,
    failed: boolean,
    probeSuccess: boolean,
    expectedGeneration: string,
  ) {
    return yield* FinalText.lastReply(
      (input) => forwarding.readThread(scope, remote.environmentId, input, expectedGeneration),
      remote.threadId,
      runId,
      failed,
      probeSuccess,
    );
  });

  /**
   * `lastReply`, with the model the provider there reported running `runId`,
   * taken from the same reads as the reply. A run those reads do not list, or
   * one whose provider reported nothing, has no executed model here.
   */
  const lastReplyWithExecutedModel = Effect.fn("RemoteDelegation.lastReplyWithExecutedModel")(
    function* (
      scope: ThreadScope,
      remote: OrchestrationV2RemoteTaskChild,
      runId: RunId,
      failed: boolean,
      probeSuccess: boolean,
      acceptedSend: LinkedDelegatedSendResult | undefined,
      expectedGeneration: string,
    ) {
      const observed: { listed: boolean; executedModel: string | undefined } = {
        listed: false,
        executedModel: undefined,
      };
      const text = yield* FinalText.lastReply(
        (input) =>
          forwarding.readThread(scope, remote.environmentId, input, expectedGeneration).pipe(
            Effect.tap((read) =>
              Effect.sync(() => {
                if (acceptedSend !== undefined || observed.listed) return;
                const run = read.recentRuns.find((candidate) => candidate.runId === runId);
                if (run === undefined) return;
                // The first read listing the run is the one the reply's model note uses.
                observed.listed = true;
                observed.executedModel = run.executedModel ?? undefined;
              }),
            ),
          ),
        remote.threadId,
        runId,
        failed,
        probeSuccess,
        acceptedSend,
      );
      return {
        text,
        executedModel:
          acceptedSend === undefined
            ? observed.executedModel
            : (acceptedSend.executedModel ?? undefined),
      };
    },
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  const followFailure = Effect.fn("RemoteDelegation.followFailure")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    environmentId: EnvironmentId,
    generation: string,
    operation: "wait" | "read",
    error: OrchestratorMcpFailure,
  ) {
    const current = yield* links.currentGeneration(environmentId);
    // The link was renewed during the call, so look again through the new one.
    if (Option.isSome(current) && current.value !== generation) return false;
    // Failure of a named wait can end local tracking. A failed reply read or
    // transport refusal cannot establish a missing run. Neither confirms Stop.
    const forgotten = error.code === "invalid_request" && Option.isNone(current);
    if (!forgotten && !(operation === "wait" && missingTarget(error))) return yield* error;
    yield* complete(parentThreadId, taskId, "failed", error.message, "unconfirmed");
    return false;
  });

  // The follower retains stop debt across lost access and stops after consecutive defects.
  // Clearing debt requires an acknowledgement from the original bound receiver.
  const follow = (parentThreadId: ThreadId, taskId: NodeId): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId).pipe(
        Effect.tap(() => noDefect),
        Effect.repeat({ while: (done) => !done }),
        Effect.asVoid,
        Effect.tapError(() => noDefect),
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause) || !Cause.hasDies(cause)) return Effect.failCause(cause);
          defects += 1;
          return defects < FOLLOW_MAX_DEFECTS
            ? Effect.failCause(cause)
            : followGaveUp(parentThreadId, taskId);
        }),
        (operation) => FollowerSupervision.retry(operation, { operation: "follow", taskId }),
        Effect.provideService(FollowRetrySchedule, followRetrySchedule),
      );
    });

  /** A follower that kept hitting defects: the task fails unless it already has its result. */
  const followGaveUp = Effect.fn("RemoteDelegation.followGaveUp")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    const { subagents } = yield* threads.getThreadRecords(parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    });
    const task = subagents.find((candidate) => candidate.id === taskId);
    const remote = task?.remoteChild;
    // A task with its result keeps it; completing it again would owe another stop there.
    if (task === undefined || remote === undefined || task.result !== null) return;
    yield* complete(
      parentThreadId,
      taskId,
      "failed",
      `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`,
      undefined,
    );
  });

  /** Runs a task here once the queued run there that carries it started. */
  const recordStarted = Effect.fn("RemoteDelegation.recordStarted")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    yield* threads
      .dispatch({
        type: "delegated_task.remote.start",
        commandId: CommandId.make(`command:remote-task-start:${taskId}`),
        parentThreadId,
        taskId,
      })
      .pipe(
        // A result or a cancel recorded meanwhile ended it here first.
        Effect.catch((error) =>
          threads
            .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
            .pipe(
              Effect.flatMap(({ subagents }) =>
                subagents.some((task) => task.id === taskId && task.status === "pending")
                  ? Effect.fail(error)
                  : Effect.void,
              ),
            ),
        ),
      );
  });

  /**
   * True ends this activation, including when the original authority is unavailable.
   * Parked work stays in the open-task projection for observation and startup recovery.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const records = yield* threads.getThreadRecords(parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    });
    const task = records.subagents.find((candidate) => candidate.id === taskId);
    if (task?.remoteChild === undefined) {
      stopAttempts.delete(taskId);
      stopDebt.clear(taskId);
      return true;
    }
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: records.thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (owesRemoteStop(task)) {
        const wait = yield* stopDebt.wait(taskId, remote);
        if (wait > 0) {
          // A newer Stop here is a new request, so it does not wait for the old one's retry.
          const newerStop = threads
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: sequence,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.id === taskId &&
                  event.payload.remoteChild?.stopCount !== remote.stopCount,
              ),
              Stream.runHead,
              Effect.flatMap((newer) => (Option.isSome(newer) ? Effect.void : Effect.never)),
            );
          yield* newerStop.pipe(Effect.timeoutOption(wait));
          return false;
        }
        const stopped = yield* stopContact.guard(
          remote.environmentId,
          stopThere(scope, taskId, remote).pipe(
            Effect.tapError((error) => stopDebt.unconfirmed(taskId, remote, stopReasonOf(error))),
          ),
          (outcome) => outcome === "confirmed",
          () => {
            const generation = remote.stopCount ?? 0;
            if (stopAttempts.get(taskId) === generation) return false;
            stopAttempts.set(taskId, generation);
            return true;
          },
        );
        if (stopped !== "confirmed") {
          yield* stopDebt.unconfirmed(taskId, remote, stopped.parked);
          return true;
        }
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        if (!(yield* settled(parentThreadId, taskId))) return false;
      }
      stopAttempts.delete(taskId);
      stopDebt.clear(taskId);
      return true;
    }
    if (remote.runId === undefined) return true;
    const binding = yield* findTaskBinding(parentThreadId, taskId, remote);
    if (binding === undefined) return true;
    const previousObservation =
      threads.readRemoteTaskObservation === undefined
        ? undefined
        : yield* threads.readRemoteTaskObservation(parentThreadId, taskId);
    if (previousObservation !== undefined && threads.reconcileRemoteTaskQuestions !== undefined)
      yield* threads.reconcileRemoteTaskQuestions(parentThreadId, taskId);
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const { followUp: intent } = binding;
    const generation = yield* readGeneration(remote.environmentId, binding.generation);
    // A restart accepted as a queued next turn already owns a distinct run ID.
    const restartedSend =
      intent?.launched?.delivery === "restarted" && intent.launched.status !== "queued"
        ? intent
        : undefined;
    const sendKey = restartedSend?.envelope.send.arguments.clientRequestId;
    if (restartedSend !== undefined && typeof sendKey !== "string")
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The linked task's accepted restart identity is unavailable.",
      });
    const sendProof =
      restartedSend !== undefined && typeof sendKey === "string"
        ? {
            clientRequestId: sendKey,
            requestDigest: restartedSend.envelope.requestDigest,
            threadCreatedAt: restartedSend.envelope.targetCreatedAt,
          }
        : undefined;
    const started = yield* Clock.currentTimeMillis;
    const outcome = yield* monitor(
      remote.environmentId,
      forwarding.waitForThread(
        scope,
        remote.environmentId,
        {
          threadId: remote.threadId,
          runId: remote.runId,
          timeoutMs: task.status === "pending" ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          untilDelegatedWorkSettled: true,
          childProgressForRunId: remote.runId,
          observeBlockingQuestions: true,
          ...(sendProof === undefined ? {} : { remoteTaskSend: sendProof }),
          ...(previousObservation === undefined
            ? {}
            : { questionResumeToken: previousObservation.blockingQuestions.resumeToken }),
        },
        {
          namedSettlementOnly: true,
          expectedGeneration: generation,
        },
      ),
    ).pipe(Effect.result, Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in outcome) return false;
    if (outcome._tag === "Failure") {
      // The receiver ties an accepted restart to the link that sent it, so a renewed link can
      // never confirm that restart's own result. Asking again would leave the task open for good.
      if (
        sendProof !== undefined &&
        generation !== binding.generation &&
        outcome.failure.code === "request_conflict"
      ) {
        yield* complete(
          parentThreadId,
          taskId,
          "failed",
          `The link to ${remote.label} was renewed after this follow-up restarted the run there, so its result cannot be confirmed here. Read thread ${remote.threadId} there for the answer.`,
          "unconfirmed",
        );
        return false;
      }
      return yield* followFailure(
        parentThreadId,
        taskId,
        remote.environmentId,
        generation,
        "wait",
        outcome.failure,
      );
    }
    const waited = outcome.success;
    if (waited.threadId !== remote.threadId)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          "The remote wait returned a mismatched task thread; reconciliation remains pending.",
      });
    if (waited.remoteObservation === undefined && waited.runId !== remote.runId)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          "The remote wait did not identify the original run; reconciliation remains pending.",
      });
    if (
      waited.remoteObservation === undefined &&
      (waited.timedOut ||
        waited.observationChanged === true ||
        !isTerminal(waited.status) ||
        (waited.resultRun !== undefined && !isTerminal(waited.resultRun.status)))
    ) {
      // Only this decoded wait proves missing observation support. A generic
      // capability_denied may be an HTTP 401, which cannot authorize a Stop.
      const failure = ObservationSupport.unsupported();
      yield* complete(parentThreadId, taskId, "failed", failure.message, "unconfirmed");
      return false;
    }
    // A named terminal result can arrive together with a final question change.
    const changedWhileRunning =
      waited.observationChanged === true &&
      (waited.resultRun === undefined || !isTerminal(waited.resultRun.status));
    if (waited.remoteObservation !== undefined) {
      const observation = waited.remoteObservation;
      if (
        observation.environmentId !== remote.environmentId ||
        observation.threadId !== remote.threadId ||
        observation.originalRunId !== remote.runId
      )
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The remote question observation returned a mismatched task binding.",
        });
      if (threads.observeRemoteTask === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Remote question observation storage is unavailable.",
        });
      // A question still open on a terminal reply travels with the result. Do
      // not queue a second wake for that same observation.
      if (waited.timedOut || changedWhileRunning || !isTerminal(waited.status))
        yield* threads.observeRemoteTask({ parentThreadId, taskId, observation });
    }
    // A run that ended without being seen to start is completed from pending below.
    if (task.status === "pending" && waited.status !== "queued" && !isTerminal(waited.status))
      yield* recordStarted(parentThreadId, taskId);
    // Normal long polls and new question tokens can be followed immediately.
    // A peer that returns early without progress must go through the retry schedule.
    if (waited.timedOut || changedWhileRunning || !isTerminal(waited.status)) {
      if (
        (waited.observationChanged === true &&
          waited.remoteObservation?.blockingQuestions.resumeToken !==
            previousObservation?.blockingQuestions.resumeToken) ||
        (waited.timedOut && (yield* Clock.currentTimeMillis) - started >= 2_000)
      )
        return false;
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The remote wait returned without progress; reconciliation remains pending.",
      });
    }
    // Missing run attribution is unresolved, never an empty successful completion.
    if (waited.runId === null)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The remote task's run could not be attributed; reconciliation remains pending.",
      });
    if (waited.resultRun !== undefined && !isTerminal(waited.resultRun.status))
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          "The remote wait selected an unfinished result run; reconciliation remains pending.",
      });
    if (
      waited.resultRun?.originalRunId !== undefined &&
      waited.resultRun.originalRunId !== remote.runId
    )
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The remote wait returned a result for a different original run.",
      });
    const exactResult =
      waited.resultRun?.originalRunId === remote.runId ? waited.resultRun : undefined;
    // A legacy peer still returns the selected run and its restart chain. Its
    // thread-wide resultRun cannot attest which task produced that reply.
    const resultRun = exactResult ?? {
      runId: waited.runId,
      status: waited.status,
    };
    const acceptedSend = exactResult?.acceptedSend;
    if (
      restartedSend !== undefined &&
      (acceptedSend === undefined || acceptedSend.messageId !== restartedSend.launched?.messageId)
    )
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The linked peer returned no result for the accepted restart.",
      });
    const finish = Effect.fn("RemoteDelegation.finish")(function* (
      report: { readonly text: string; readonly executedModel: string | undefined },
      remoteResultRunId?: RunId,
    ) {
      // Persist final progress while the binding is still open. The completion below owns
      // the question IDs, so this observation must not independently wake the parent.
      if (
        waited.remoteObservation?.childProgress !== undefined &&
        threads.observeRemoteTask !== undefined
      )
        yield* threads.observeRemoteTask({
          parentThreadId,
          taskId,
          observation: {
            ...waited.remoteObservation,
            blockingQuestions: { resumeToken: "[]", requests: [] },
          },
        });
      yield* complete(
        parentThreadId,
        taskId,
        terminalStatus(resultRun.status),
        report.text,
        "ran-out",
        undefined,
        report.executedModel,
        remoteResultRunId,
        waited.pendingQuestionRequestIds ??
          [
            ...(waited.remoteObservation?.blockingQuestions.requests ?? []),
            ...(waited.remoteObservation?.blockingQuestions.attention?.messageRequests ?? []),
          ].map((request) => request.requestId),
      );
      if (threads.reconcileRemoteTaskQuestions !== undefined)
        yield* threads.reconcileRemoteTaskQuestions(parentThreadId, taskId);
      return yield* settled(parentThreadId, taskId);
    });
    const readAnswer = lastReplyWithExecutedModel(
      scope,
      remote,
      resultRun.runId,
      resultRun.status === "failed",
      resultRun.status === "completed",
      acceptedSend,
      generation,
    ).pipe(
      Effect.map((reply) => ({
        text: `${reply.text ?? noReply}${goalStopNote(waited.remoteObservation?.blockingQuestions)}`,
        executedModel: reply.executedModel,
      })),
      Effect.result,
    );
    const readFailed = (failure: OrchestratorMcpFailure) =>
      followFailure(parentThreadId, taskId, remote.environmentId, generation, "read", failure);
    // An accepted send names its own reply, so tasks that share a run can still differ.
    if (acceptedSend !== undefined) {
      const answer = yield* readAnswer;
      return answer._tag === "Failure"
        ? yield* readFailed(answer.failure)
        : yield* finish(answer.success);
    }
    // Promoting queued sends can give several tasks one answer. Serialize only that answer
    // through the first commit so late followers (including after restart) can reuse it.
    const { environmentId, threadId } = remote;
    const { runId } = resultRun;
    return yield* resultLocks.withLock(
      canonicalJsonDigest([parentThreadId, environmentId, threadId, runId]),
      Effect.gen(function* () {
        const {
          subagents: [owner],
        } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentRemoteResult: { environmentId, threadId, runId },
        });
        if (owner?.result != null)
          return yield* finish({ text: owner.result, executedModel: owner.executedModel }, runId);
        const answer = yield* readAnswer;
        return answer._tag === "Failure"
          ? yield* readFailed(answer.failure)
          : yield* finish(answer.success, runId);
      }),
    );
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(
        Effect.map(
          ({ subagents }) =>
            subagents.find((task) => task.id === taskId)?.remoteChild?.stoppedThere === true,
        ),
      );

  const following = new Map<NodeId, { again: boolean }>();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (parentThreadId: ThreadId, taskId: NodeId) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        running.again = true;
        return Effect.void;
      }
      const state = { again: false };
      following.set(taskId, state);
      return follow(parentThreadId, taskId).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      // Keep the receipt identity stable across late binding and the first result.
      // Only the follower sends Stop, binding each reply to its read of stopCount.
      const prefix = `command:remote-cancel:${task.id}:cancel:`;
      const requestId = input.clientRequestId;
      const namespace =
        requestId === undefined ? scope.requestNamespace : callerKeyNamespace(scope);
      let commandId = CommandId.make(
        `${prefix}${encodeURIComponent(namespace)}:${requestId ?? (yield* random.uuidV4().pipe(Effect.orDie))}`,
      );
      if (scope.registryIssued && requestId !== undefined) {
        // Old receipts used the registry's UUID v4. Match its exact position so
        // a colon or SQL wildcard in a task ID or request key cannot alias it.
        const suffix = `:${requestId}`;
        const legacy = yield* sql<{ command_id: string }>`
          SELECT command_id FROM orchestration_command_receipts
          WHERE aggregate_kind = 'thread' AND aggregate_id = ${task.threadId}
            AND command_type = 'delegated_task.remote.complete' AND status = 'accepted'
            AND command_id >= ${prefix} AND command_id < ${prefix.slice(0, -1) + ";"}
            AND length(CAST(command_id AS BLOB)) =
              length(CAST(${prefix} AS BLOB)) + 36 + length(CAST(${suffix} AS BLOB))
            AND substr(CAST(command_id AS BLOB), -length(CAST(${suffix} AS BLOB))) =
              CAST(${suffix} AS BLOB)
          ORDER BY result_sequence
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to read the remote cancellation receipt.",
              }),
          ),
        );
        const matched = legacy.find(({ command_id }) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            command_id.slice(prefix.length, -suffix.length),
          ),
        );
        if (matched !== undefined) commandId = CommandId.make(matched.command_id);
      }
      const remote = task.remoteChild;
      if (remote === undefined) {
        if (yield* durableFollowUps.cancel(task.id, commandId, input.reason))
          return { taskId: task.id, status: "cancel_requested" as const };
        return yield* lifecycle.cancelPending(task, commandId, input.reason);
      }
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.complete",
          commandId,
          parentThreadId: task.threadId,
          taskId: task.id,
          status: "cancelled",
          result: `${input.reason === undefined ? "Cancelled." : `Cancelled: ${input.reason}.`} Stop requested in ${remote.label}.`,
        })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to record the remote cancellation.",
              }),
          ),
        );
      if (!recorded.replayed)
        yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
      const event = recorded.storedEvents.find(
        ({ event }) => event.type === "subagent.updated" && event.payload.id === task.id,
      )?.event;
      const cancelled = recorded.storedEvents.some(
        ({ event }) => event.type === "node.updated" && event.payload.id === task.id,
      );
      return {
        taskId: task.id,
        status:
          cancelled || event?.type !== "subagent.updated"
            ? "cancel_requested"
            : terminalStatus(event.payload.status),
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        yield* durableFollowUps.start;
        yield* FollowerSupervision.retry(lifecycle.start, { operation: "startup" });
        // A failed answer read keeps retrying here without delaying the other remote tasks.
        yield* FollowerSupervision.retry(pendingAnswers.list, { operation: "answers" }).pipe(
          Effect.flatMap((pending) =>
            Effect.forEach(
              pending,
              (answer) =>
                resumeAnswer(answer).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Unable to recover a pending remote answer", { cause }),
                  ),
                  Effect.forkIn(followers),
                ),
              { discard: true },
            ),
          ),
          Effect.forkIn(followers),
        );
        // Recover saved acceptances and missing SEND responses while this server stays up.
        yield* Effect.sleep(UNCERTAIN_SEND_RECONCILE_MS).pipe(
          Effect.andThen(durableFollowUps.reconcileUncertain(UNCERTAIN_SEND_RECONCILE_MS)),
          Effect.flatMap((bound) =>
            Effect.forEach(
              bound,
              ({ parentThreadId, taskId }) =>
                followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers)),
              { discard: true },
            ),
          ),
          // Stopping the followers runs no handler, so an interrupt here is one failed pass.
          Effect.catchCause((cause) =>
            Effect.logWarning("Remote follow-up reconciliation failed; it runs again.", { cause }),
          ),
          Effect.forever,
          Effect.forkIn(followers),
        );
        if (threads.recoverRemoteTaskQuestions !== undefined)
          yield* threads.recoverRemoteTaskQuestions.pipe(
            (operation) => FollowerSupervision.retry(operation, { operation: "questions" }),
            Effect.forkIn(followers),
          );
        yield* FollowerSupervision.subscribe(
          Stream.runForEach(threads.streamDomainEvents, (event) => {
            if (event.type !== "subagent.updated") return Effect.void;
            const task = event.payload;
            if (task.remoteChild?.stoppedThere === false)
              return followOne(event.threadId, task.id).pipe(
                Effect.forkIn(followers),
                Effect.asVoid,
              );
            if (
              task.origin === "app_owned" &&
              task.driver === "remote" &&
              task.remoteChild === undefined &&
              task.result !== null
            )
              return lifecycle.taskEnded(task.id).pipe(
                Effect.andThen(durableFollowUps.resumeStopped(task.id)),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Unable to resume remote delegation reconciliation.", {
                    cause,
                  }),
                ),
                Effect.forkIn(followers),
                Effect.asVoid,
              );
            return Effect.void;
          }),
          FollowerSupervision.retry(projections.getOpenRemoteDelegatedTasks, {
            operation: "scan",
          }).pipe(
            Effect.flatMap((open) =>
              Effect.forEach(
                open,
                ({ parentThreadId, taskId }) =>
                  followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers)),
                { concurrency: "unbounded", discard: true },
              ),
            ),
          ),
        ).pipe(Effect.forkIn(followers, { startImmediately: true }));
      }).pipe(Effect.provideService(FollowRetrySchedule, followRetrySchedule)),
    ).pipe(Effect.tap(() => bootWorkerStarted("remote-delegation-follower")));

  const unboundWaitReason: RemoteDelegation["Service"]["unboundWaitReason"] = Effect.fn(
    "RemoteDelegation.unboundWaitReason",
  )(function* (task) {
    const launch = yield* lifecycle.byTask(task.id).pipe(Effect.orElseSucceed(() => undefined));
    const intent =
      launch ??
      (yield* durableFollowUps.byTask(task.id).pipe(Effect.orElseSucceed(() => undefined)));
    if (intent === undefined || intent.envelope.request.parentThreadId !== task.threadId)
      return undefined;
    const held =
      intent.admission?.status === "held" &&
      (launch === undefined ||
        task.progress === RemoteLifecycle.admissionProgress(intent.envelope.label));
    return {
      kind: held ? "admission" : "reconciliation",
      environmentId: intent.envelope.environmentId,
    } as const;
  });

  const runStatus: RemoteDelegation["Service"]["runStatus"] = Effect.fn(
    "RemoteDelegation.runStatus",
  )(function* (scope, task) {
    const refreshed =
      task.remoteChild === undefined
        ? yield* durableFollowUps.refresh(task.id).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const remote = (refreshed ?? task).remoteChild;
    if (remote?.runId === undefined)
      return refreshed?.result === null ? ("starting" as const) : null;
    if (refreshed !== undefined)
      yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
    const binding = yield* taskBinding(scope.thread.threadId, task.id, remote).pipe(Effect.option);
    if (Option.isNone(binding)) return null;
    return yield* readGeneration(remote.environmentId, binding.value.generation).pipe(
      Effect.flatMap((generation) =>
        forwarding.readThread(
          scope,
          remote.environmentId,
          {
            threadId: remote.threadId,
            runLimit: 50,
            limit: 1,
          },
          generation,
        ),
      ),
      Effect.map(
        (read) => read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null,
      ),
      Effect.orElseSucceed(() => null),
    );
  });

  const unconfirmedStopOf: RemoteDelegation["Service"]["unconfirmedStop"] = (task) =>
    Effect.sync(() => {
      const reason =
        task.remoteChild === undefined ? undefined : stopDebt.reason(task.id, task.remoteChild);
      return reason === undefined ? undefined : { reason };
    });

  return {
    lookup: lifecycle.lookup,
    unconfirmedStop: unconfirmedStopOf,
    observe,
    delegate,
    followUp,
    runStatus,
    unboundWaitReason,
    cancel,
    start,
  } satisfies RemoteDelegation["Service"];
});

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";
