import * as LaunchNotices from "../../../mcp/LaunchNotices.ts";
/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import {
  clientLaunchTestAdapter,
  makeClientLaunchHarness as makeHarness,
} from "./ClientLaunch.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as LinkedThreads from "../../linkedThreads/LinkedThreads.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  RunId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import { type Caller } from "../../../mcp/threadAccess.ts";
import type { ThreadStartGate } from "../../../mcp/McpToolAccess.ts";
import * as ClientLaunch from "./ClientLaunchService.ts";
import * as FileSystem from "effect/FileSystem";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as OrchestrationMcp from "../../../mcp/OrchestratorMcpService.ts";
import { launchThread } from "../../../mcp/toolkits/project/handlers.ts";
import { clientLaunchDigest, clientLaunchIds } from "./ClientLaunchIdentity.ts";
import { readClaim } from "./ClientLaunchKeys.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as Git from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import { claudeLaunchFixture } from "../../accountRouting/claudeLaunch.testkit.ts";
import * as Selector from "../../accountRouting/selectAutoAccount.ts";
import {
  AccountLaunchIntent,
  withAccountLaunchBinding,
  type AccountLaunchAdmission,
} from "../../accountRouting/accountBinding.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderInstances from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../../../provider/unavailableProviderSnapshot.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import { ProjectToolkit } from "../../../mcp/toolkits/project/tools.ts";
import * as OriginDelivery from "../../remoteAdmissionOrigin/OriginDelivery.ts";
import * as OriginBindings from "../../remoteAdmissionOrigin/OriginPeerBindings.ts";
import { makeOriginStore } from "../../remoteAdmissionOrigin/OriginStore.ts";
import { forwardedRequestId } from "../callerKeyNamespace.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const namespace = "synthetic-launch-service";
const modes = {
  runtimeMode: "full-access",
  interactionMode: "default",
  linkOrigin: undefined,
} as const;
const gate: ThreadStartGate = {
  start: Effect.succeed(modes),
  continueWithin: (_target, effect) => effect,
};
const input = { clientRequestId: "key", projectId, title: "Launch", message: "Do the task" };
const caller = Effect.gen(function* () {
  return {
    scope: {
      environmentId: EnvironmentId.make("synthetic"),
      requestNamespace: namespace,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
      thread: undefined,
      client: { sessionId: "synthetic", label: "test", access: "full-access" as const },
    },
    threads: yield* ThreadManagement.ThreadManagementService,
    caller: undefined,
    limits: modes,
  } satisfies Caller;
});

it.effect("routes legacy Claude effort through both launch handlers and delegated children", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "jones-claude-auto-" });
    const config = yield* ProviderReplayHarness.makeReplayServerConfig("claude-auto").pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        makeTempDirectory: () => Effect.succeed(cwd),
      }),
    );
    const model = "claude-opus";
    const fixture = claudeLaunchFixture(cwd, model);
    const adapters = [
      { ...clientLaunchTestAdapter, instanceId: fixture.instanceId, driver: fixture.driver },
    ];
    const serverConfigLayer = Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd });
    const project = {
      ...autoProject(cwd),
      defaultModelSelection: { instanceId: fixture.instanceId, model },
    };
    const h = makeHarness({
      adapters,
      providers: [fixture.provider],
      projectRecord: project,
      serverConfigLayer,
    });
    const dependencies = Layer.mergeAll(
      Layer.mock(LaunchNotices.LaunchNotices)({}),
      h.layer,
      fixture.layer,
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      serverConfigLayer,
      DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
    );
    yield* Effect.gen(function* () {
      const context = yield* caller;
      yield* createAutoProject(project);
      const options = [{ id: "effort", value: "ultracode" }];
      const expected = [
        { id: "effort", value: "xhigh" },
        { id: "ultracode", value: true },
      ];
      const request = {
        projectId,
        title: "Claude Auto",
        message: "Synthetic",
        workspaceStrategy: { type: "root" as const },
        modelSelection: { family: "claudeAgent" as const, model, options },
      };
      const launch = (input: Parameters<typeof launchThread>[0]) =>
        launchThread(input, gate).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope),
        );
      const parent = yield* launch(request);
      assert.deepEqual(parent.modelSelection?.options, expected);
      const keyed = yield* launch({ ...request, clientRequestId: "legacy" });
      assert.deepEqual(keyed.modelSelection?.options, expected);
      const service = yield* OrchestrationMcp.OrchestratorMcpService;
      const scope = {
        ...context.scope,
        client: undefined,
        thread: {
          threadId: parent.threadId,
          providerInstanceId: fixture.instanceId,
          providerSessionId: "test",
        },
      };
      const target = {
        driverKind: fixture.driver,
        model,
        options: [...options, { id: "ultracode", value: "false" }],
      };
      const child = yield* service.delegateTask(scope, {
        task: "Synthetic",
        target,
        clientRequestId: "child",
      });
      assert.deepEqual(child.options, [
        { id: "effort", value: "xhigh" },
        { id: "ultracode", value: false },
      ]);
      const fast = [{ id: "fastMode", value: true }];
      const concrete = yield* launch({
        ...request,
        modelSelection: { instanceId: fixture.instanceId, model, options: fast },
      });
      assert.deepEqual(concrete.modelSelection?.options, fast);
      const denied = yield* service
        .delegateTask(
          { ...scope, thread: { ...scope.thread, threadId: concrete.threadId } },
          { task: "No inherited credits", target: { driverKind: fixture.driver, model } },
        )
        .pipe(Effect.flip);
      assert.equal(denied.details?.accountRouting?.code, "fast_mode_disallowed");
    }).pipe(Effect.provide(OrchestrationMcp.layer.pipe(Layer.provideMerge(dependencies))));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const autoProject = (cwd: string) => ({
  id: projectId,
  title: "Auto",
  workspaceRoot: cwd,
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
});
const createAutoProject = (project: Project) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projectCommand = (operation: string) => {
      const commandId = CommandId.make(`command:test:auto-project-${operation}`);
      return {
        eventId: EventId.make(`${commandId}:event`),
        aggregateKind: "project" as const,
        aggregateId: projectId,
        occurredAt: project.updatedAt,
        commandId,
        causationEventId: null,
        correlationId: null,
        metadata: {},
      };
    };
    const createdProject = projectCommand("create");
    yield* sink.commitProjectCommand({
      commandId: createdProject.commandId,
      projectId,
      commandType: "project.create",
      acceptedAt: yield* DateTime.now,
      event: {
        ...createdProject,
        type: "project.created",
        payload: {
          projectId,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: project.defaultModelSelection,
          scripts: project.scripts,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      },
    });
    return projectCommand;
  });

it.effect.each([true, "true"] as const)(
  "an upgraded server refuses unfinished Claude Auto Fast Mode (%j) but reads completed launches",
  (value) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "jones-claude-resume-" });
      const project = autoProject(cwd);
      const model = "claude-opus";
      const fixture = claudeLaunchFixture(cwd, model);
      const h = makeHarness({
        projectRecord: project,
        adapters: [
          { ...clientLaunchTestAdapter, instanceId: fixture.instanceId, driver: fixture.driver },
        ],
        providers: [fixture.provider],
      });
      const workspace = {
        projectRoot: cwd,
        physicalRoot: yield* fs.realPath(cwd),
        worktreePath: null,
      };
      yield* Effect.gen(function* () {
        yield* createAutoProject(project);
        const context = yield* caller;
        const sql = yield* SqlClient.SqlClient;
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launch = vi.fn(launches.launch);
        using select = vi.spyOn(Selector, "selectAutoAccount");
        const selection = {
          instanceId: fixture.instanceId,
          model,
          options: [{ id: "fastMode", value }],
        };
        const binding = { instanceId: fixture.instanceId, digest: "original-account" };
        // Seed the bytes an older server admitted, without using today's selection policy.
        for (const step of ["complete", "claim", "thread"] as const) {
          const request = {
            ...input,
            clientRequestId: step,
            message: step === "complete" ? undefined : input.message,
            accountRouting: { mode: "auto" as const },
            modelSelection: selection,
          };
          const { commandId, threadId } = clientLaunchIds(namespace, step);
          const stored = JSON.stringify({
            ...workspace,
            ...modes,
            modelSelection: selection,
            accountDigest: binding.digest,
          });
          yield* sql`INSERT INTO jones_mcp_client_launch_requests
            (command_id, thread_id, request_digest, request_version, message_requested, recorded_at, auto_admission)
            VALUES (${commandId}, ${threadId}, ${clientLaunchDigest(request, projectId)}, 1,
              ${request.message === undefined ? 0 : 1}, ${project.createdAt}, ${stored})`;
          if (step !== "claim") {
            yield* withAccountLaunchBinding(
              context.threads.dispatch({
                type: "thread.create",
                commandId,
                threadId,
                projectId,
                title: request.title,
                modelSelection: selection,
                runtimeMode: modes.runtimeMode,
                interactionMode: modes.interactionMode,
                branch: null,
                worktreePath: null,
                createdBy: "agent",
                creationSource: "mcp",
              }),
              commandId,
              binding,
              workspace,
            );
          }
          const retry = ClientLaunch.launch(request, context, modes, gate).pipe(
            Effect.provideService(ThreadLaunch.ThreadLaunchService, { ...launches, launch }),
          );
          if (step === "complete") {
            const replay = yield* retry;
            assert.isTrue(replay.replayed);
            assert.deepEqual(replay.modelSelection, selection);
            assert.equal((yield* ClientLaunch.lookupForCaller(context, step)).threadId, threadId);
          } else {
            const denied = yield* retry.pipe(Effect.flip);
            assert.equal(denied.details?.accountRouting?.code, "fast_mode_disallowed");
            const lookup = yield* ClientLaunch.lookupForCaller(context, step);
            assert.equal(lookup.threadId, step === "claim" ? null : threadId);
            assert.equal(lookup.initialMessage, "pending");
          }
          assert.equal((yield* readClaim(commandId))?.auto_admission, stored);
          assert.lengthOf(launch.mock.calls, 0);
          assert.lengthOf(select.mock.calls, 0);
        }
      }).pipe(Effect.provide(Layer.merge(h.layer, fixture.layer)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("Auto launches and local delegation bind a concrete account before replay", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "jones-mcp-auto-" });
    const config = yield* ProviderReplayHarness.makeReplayServerConfig("mcp-auto").pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        makeTempDirectory: () => Effect.succeed(cwd),
      }),
    );
    const winnerId = ProviderInstanceId.make("codex-routed");
    const representative: ServerProvider = {
      ...(yield* buildUnavailableProviderSnapshot({
        driverKind: "codex",
        instanceId: modelSelection.instanceId,
        reason: "Synthetic fixture",
      })),
      availability: "available",
      enabled: true,
      installed: true,
      status: "ready",
    };
    const firstWinner = { ...representative, instanceId: winnerId };
    let currentWinner = firstWinner;
    const physicalRoot = yield* fs.realPath(cwd);
    let expectedCwd = physicalRoot;
    let beforeSelectionReturns: Effect.Effect<void> = Effect.void;
    const selected = { ...modelSelection, instanceId: winnerId };
    const provenance = { policyRevision: 1, familyEpoch: 2, ruleId: "synthetic", phaseIndex: 1 };
    using select = vi.spyOn(Selector, "selectAutoAccount").mockImplementation((request) =>
      Effect.gen(function* () {
        assert.equal(request.projectId, projectId);
        assert.equal(request.cwd, expectedCwd);
        assert.deepEqual(
          request.modelSelection,
          "family" in request.modelSelection
            ? { family: "codex", model: modelSelection.model }
            : modelSelection,
        );
        const selection = { ...modelSelection, instanceId: currentWinner.instanceId };
        assert.isTrue(request.candidateAllowed?.(currentWinner, selection));
        const workspace = {
          projectRoot: project.workspaceRoot,
          physicalRoot,
          worktreePath: request.cwd === cwd || request.cwd === physicalRoot ? null : request.cwd!,
        };
        yield* beforeSelectionReturns;
        return {
          modelSelection: selection,
          binding: {
            instanceId: selection.instanceId,
            digest: "synthetic",
            provenance,
          },
          workspace,
        };
      }),
    );
    const adapters = [
      clientLaunchTestAdapter,
      { ...clientLaunchTestAdapter, instanceId: winnerId },
    ];
    const project = autoProject(cwd);
    const h = makeHarness({
      adapters,
      providers: [representative, firstWinner],
      projectRecord: project,
      serverSettings: {
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [winnerId]: { enabled: true } } },
        },
      },
      serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd }),
    });
    const dependencies = Layer.mergeAll(
      Layer.mock(LaunchNotices.LaunchNotices)({}),
      h.layer,
      Layer.mock(ProviderInstances.ProviderInstanceRegistry)({ getCatalogSource: () => undefined }),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd }),
      DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
    );
    yield* Effect.gen(function* () {
      const context = yield* caller;
      const sink = yield* EventSink.EventSinkV2;
      const projectCommand = yield* createAutoProject(project);
      const auto = {
        projectId,
        title: "Auto",
        modelSelection,
        message: "Start some work",
        accountRouting: { mode: "auto" as const },
        workspaceStrategy: { type: "root" as const },
      };
      const launch = (request: Parameters<typeof launchThread>[0]) =>
        launchThread(request, gate).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope),
        );
      const keyed = yield* launch({ ...auto, clientRequestId: "auto-1" });
      assert.deepEqual(keyed.modelSelection, selected);
      const lookup = yield* ClientLaunch.lookupForCaller(context, "auto-1");
      assert.equal(lookup.state, "launched");
      assert.equal(lookup.initialMessage, "accepted");
      currentWinner = representative;
      const replayed = yield* launch({ ...auto, clientRequestId: "auto-1" });
      assert.equal(replayed.threadId, keyed.threadId);
      assert.deepEqual(replayed.modelSelection, selected);
      const conflict = yield* launch({
        ...auto,
        clientRequestId: "auto-1",
        accountRouting: undefined,
        modelSelection: selected,
      }).pipe(Effect.flip);
      assert.equal(conflict.code, "request_conflict");
      assert.lengthOf(select.mock.calls, 1);
      expectedCwd = cwd;
      const unkeyed = yield* launch(auto);
      assert.deepEqual(unkeyed.modelSelection, modelSelection);
      assert.lengthOf(select.mock.calls, 2);

      const mcp = yield* OrchestrationMcp.OrchestratorMcpService;
      const scope = {
        ...context.scope,
        client: undefined,
        thread: {
          threadId: unkeyed.threadId,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: "synthetic-active-parent",
        },
      };
      assert.isTrue((yield* mcp.capabilities(scope)).features.accountAutoRouting);
      currentWinner = firstWinner;
      const task = {
        task: "Delegate fresh work",
        clientRequestId: "auto-child",
        accountRouting: auto.accountRouting,
        target: { providerInstanceId: modelSelection.instanceId, model: modelSelection.model },
      };
      const denied = yield* mcp
        .delegateTask(scope, {
          ...task,
          target: { ...task.target, environmentId: EnvironmentId.make("linked-peer") },
        })
        .pipe(Effect.flip);
      assert.equal(denied.code, "invalid_request");
      const freshCheckout = yield* mcp.delegateTask(scope, {
        task: "Choose a family account and prepare a new worktree",
        clientRequestId: "family-auto-worktree",
        target: { driverKind: ProviderDriverKind.make("codex"), model: modelSelection.model },
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      assert.equal(freshCheckout.providerInstanceId, winnerId);
      assert.lengthOf(select.mock.calls, 3);
      const child = yield* mcp.delegateTask(scope, task);
      assert.equal(child.providerInstanceId, winnerId);
      currentWinner = representative;
      const retried = yield* mcp.delegateTask(scope, task);
      assert.equal(retried.taskId, child.taskId);
      assert.equal(retried.providerInstanceId, winnerId);
      assert.lengthOf(select.mock.calls, 4);

      const firstCheckout = `${yield* fs.realPath(cwd)}/checkout-a`;
      const otherCheckout = `${yield* fs.realPath(cwd)}/checkout-b`;
      const alias = `${cwd}/checkout-alias`;
      yield* fs.makeDirectory(firstCheckout);
      yield* fs.makeDirectory(otherCheckout);
      const git = yield* Git.GitVcsDriver;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const registered = Effect.provideService(Git.GitVcsDriver, {
        ...git,
        listWorktreePaths: () => Effect.succeed([firstCheckout, otherCheckout]),
      });
      for (const step of ["claim", "thread"] as const) {
        yield* fs.symlink(firstCheckout, alias);
        expectedCwd = firstCheckout;
        currentWinner = firstWinner;
        const worktree = {
          ...auto,
          clientRequestId: `auto-worktree-alias-${step}`,
          workspaceStrategy: { type: "existing_worktree" as const, worktreePath: alias },
        };
        const stop = failAfter(launches, step);
        const interrupted = yield* launch(worktree).pipe(
          registered,
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...stop,
            launch: (request) =>
              stop
                .launch(request)
                .pipe(
                  Effect.provideService(ThreadManagement.ThreadManagementService, context.threads),
                ),
          }),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(interrupted));
        const state = yield* ClientLaunch.lookupForCaller(context, worktree.clientRequestId);
        assert.isTrue(state.claimed);
        assert.equal(state.state, step === "claim" ? "absent" : "launched");
        assert.equal(state.initialMessage, "pending");
        yield* fs.remove(alias);
        yield* fs.symlink(otherCheckout, alias);
        expectedCwd = otherCheckout;
        currentWinner = representative;
        const observeRetry = failAfter(launches, "claim");
        let observed:
          | {
              request: ThreadLaunch.ThreadLaunchInput;
              admission: AccountLaunchAdmission | undefined;
            }
          | undefined;
        yield* launch(worktree).pipe(
          registered,
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...observeRetry,
            launch: (request) =>
              Effect.gen(function* () {
                observed = { request, admission: yield* AccountLaunchIntent };
                return yield* observeRetry
                  .launch(request)
                  .pipe(
                    Effect.provideService(
                      ThreadManagement.ThreadManagementService,
                      context.threads,
                    ),
                  );
              }),
          }),
          Effect.exit,
        );
        assert.deepEqual(observed?.request.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: firstCheckout,
        });
        assert.deepEqual(observed?.request.modelSelection, selected);
        assert.deepEqual(observed?.admission?.binding, {
          instanceId: winnerId,
          digest: "synthetic",
          provenance,
        });
        yield* fs.remove(alias);
      }
      assert.lengthOf(select.mock.calls, 6);

      const reachedProbe = yield* Deferred.make<void>();
      const releaseProbe = yield* Deferred.make<void>();
      const reachedLaunch = yield* Deferred.make<void>();
      const releaseLaunch = yield* Deferred.make<void>();
      const attempts: Array<{
        request: ThreadLaunch.ThreadLaunchInput;
        admission: AccountLaunchAdmission | undefined;
      }> = [];
      const interruptedLaunches = failAfter(launches, "claim");
      const race = {
        ...auto,
        clientRequestId: "auto-worktree-race",
        workspaceStrategy: { type: "existing_worktree" as const, worktreePath: alias },
      };
      const attempt = launch(race).pipe(
        registered,
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...interruptedLaunches,
          launch: (request) =>
            Effect.gen(function* () {
              attempts.push({ request, admission: yield* AccountLaunchIntent });
              yield* Deferred.succeed(reachedLaunch, undefined);
              yield* Deferred.await(releaseLaunch);
              return yield* interruptedLaunches
                .launch(request)
                .pipe(
                  Effect.provideService(ThreadManagement.ThreadManagementService, context.threads),
                );
            }),
        }),
        Effect.exit,
      );
      yield* fs.symlink(firstCheckout, alias);
      expectedCwd = firstCheckout;
      currentWinner = firstWinner;
      beforeSelectionReturns = Deferred.succeed(reachedProbe, undefined).pipe(
        Effect.andThen(Deferred.await(releaseProbe)),
      );
      const first = yield* attempt.pipe(Effect.forkScoped);
      yield* Deferred.await(reachedProbe);
      yield* fs.remove(alias);
      yield* fs.symlink(otherCheckout, alias);
      expectedCwd = otherCheckout;
      currentWinner = representative;
      beforeSelectionReturns = Effect.void;
      const second = yield* attempt.pipe(Effect.forkScoped);
      yield* Deferred.await(reachedLaunch);
      yield* Deferred.succeed(releaseProbe, undefined);
      yield* Deferred.succeed(releaseLaunch, undefined);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(first)));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(second)));
      assert.lengthOf(attempts, 2);
      for (const { request, admission } of attempts) {
        assert.deepEqual(request.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: otherCheckout,
        });
        assert.deepEqual(request.modelSelection, modelSelection);
        assert.equal(admission?.binding.instanceId, modelSelection.instanceId);
      }
      assert.lengthOf(select.mock.calls, 8);

      expectedCwd = physicalRoot;
      const reservedRequest = { ...auto, message: undefined, clientRequestId: "auto-claim-owner" };
      const stopAfterClaim = failAfter(launches, "claim");
      const disconnected = yield* launch(reservedRequest).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...stopAfterClaim,
          launch: (request) =>
            stopAfterClaim
              .launch(request)
              .pipe(
                Effect.provideService(ThreadManagement.ThreadManagementService, context.threads),
              ),
        }),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(disconnected));
      const reserved = clientLaunchIds(
        context.scope.requestNamespace,
        reservedRequest.clientRequestId,
      );
      const claimed = yield* ClientLaunch.lookupForCaller(context, reservedRequest.clientRequestId);
      assert.isTrue(claimed.claimed);
      assert.equal(claimed.state, "absent");
      const competing = yield* context.threads
        .dispatch({
          type: "thread.create",
          commandId: reserved.commandId,
          threadId: reserved.threadId,
          projectId,
          title: "Competing explicit launch",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(competing));
      assert.isNull(yield* context.threads.getThreadShell(reserved.threadId));
      const competingProject = yield* sink
        .commitRejectedProjectCommand({
          commandId: reserved.commandId,
          projectId,
          commandType: "project.update",
          rejectedAt: yield* DateTime.now,
          error: "Competing project command",
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(competingProject));
      assert.equal(
        (yield* ClientLaunch.lookupForCaller(context, reservedRequest.clientRequestId)).state,
        "absent",
      );
      const recovered = yield* launch(reservedRequest);
      assert.equal(recovered.threadId, reserved.threadId);
      assert.deepEqual(recovered.modelSelection, {
        ...modelSelection,
        instanceId: currentWinner.instanceId,
      });

      expectedCwd = cwd;
      const parentTasks = context.threads.getThreadRecords(unkeyed.threadId, ["subagents"]);
      const originalTasks = (yield* parentTasks).subagents.map(({ id }) => id);
      beforeSelectionReturns = context.threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:test:auto-move-parent"),
          threadId: unkeyed.threadId,
          worktreePath: otherCheckout,
        })
        .pipe(Effect.asVoid, Effect.orDie);
      const movedParent = yield* mcp
        .delegateTask(scope, { ...task, clientRequestId: "moved-parent" })
        .pipe(Effect.exit);
      assert.equal(
        (yield* context.threads.getThreadShell(unkeyed.threadId))?.worktreePath,
        otherCheckout,
      );
      const currentTasks = (yield* parentTasks).subagents.map(({ id }) => id);

      const updatedProject = projectCommand("move");
      beforeSelectionReturns = sink
        .commitProjectCommand({
          commandId: updatedProject.commandId,
          projectId,
          commandType: "project.update",
          acceptedAt: yield* DateTime.now,
          event: {
            ...updatedProject,
            type: "project.meta-updated",
            payload: { projectId, workspaceRoot: otherCheckout, updatedAt: project.updatedAt },
          },
        })
        .pipe(
          Effect.tap(() => Effect.sync(() => (project.workspaceRoot = otherCheckout))),
          Effect.asVoid,
          Effect.orDie,
        );
      let attempted: ThreadLaunch.ThreadLaunchInput | undefined;
      const movedProject = yield* launch(auto).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...launches,
          launch: (request) => {
            attempted = request;
            return launches.launch(request);
          },
        }),
        Effect.exit,
      );
      assert.equal(project.workspaceRoot, otherCheckout);
      assert.isDefined(attempted?.threadId);
      const movedShell = yield* context.threads.getThreadShell(attempted!.threadId!);
      assert.deepEqual(
        {
          parentMoveRefused: Exit.isFailure(movedParent),
          currentTasks,
          projectMoveRefused: Exit.isFailure(movedProject),
          movedShell: movedShell?.id ?? null,
        },
        {
          parentMoveRefused: true,
          currentTasks: originalTasks,
          projectMoveRefused: true,
          movedShell: null,
        },
      );

      const rootAlias = `${cwd}/root-alias`;
      yield* fs.symlink(firstCheckout, rootAlias);
      const aliasedProject = projectCommand("register-alias");
      yield* sink.commitProjectCommand({
        commandId: aliasedProject.commandId,
        projectId,
        commandType: "project.update",
        acceptedAt: yield* DateTime.now,
        event: {
          ...aliasedProject,
          type: "project.meta-updated",
          payload: { projectId, workspaceRoot: rootAlias, updatedAt: project.updatedAt },
        },
      });
      project.workspaceRoot = rootAlias;
      select.mockImplementationOnce((request) =>
        Effect.gen(function* () {
          assert.equal(request.cwd, rootAlias);
          const selection = { ...modelSelection, instanceId: currentWinner.instanceId };
          assert.isTrue(request.candidateAllowed?.(currentWinner, selection));
          const physicalRoot = yield* fs.realPath(rootAlias).pipe(Effect.orDie);
          assert.equal(physicalRoot, firstCheckout);
          return {
            modelSelection: selection,
            binding: {
              instanceId: selection.instanceId,
              digest: "synthetic",
              provenance,
            },
            workspace: { projectRoot: rootAlias, physicalRoot, worktreePath: null },
          };
        }),
      );
      let aliasLaunch: ThreadLaunch.ThreadLaunchInput | undefined;
      const retargetedRoot = yield* launch(auto).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...launches,
          launch: (request) => {
            aliasLaunch = request;
            return fs
              .remove(rootAlias)
              .pipe(
                Effect.andThen(fs.symlink(otherCheckout, rootAlias)),
                Effect.orDie,
                Effect.andThen(launches.launch(request)),
              );
          },
        }),
        Effect.exit,
      );
      assert.equal(project.workspaceRoot, rootAlias);
      assert.equal(yield* fs.realPath(rootAlias), otherCheckout);
      assert.isDefined(aliasLaunch?.threadId);
      assert.isTrue(Exit.isFailure(retargetedRoot));
      assert.isNull(yield* context.threads.getThreadShell(aliasLaunch!.threadId!));

      const parentRun = (yield* context.threads.getThreadRecords(unkeyed.threadId, ["runs"]))
        .runs[0]!;
      yield* context.threads.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:test:stop-auto-parent"),
        threadId: unkeyed.threadId,
        runId: parentRun.id,
        holdQueue: true,
      });
      const selections = select.mock.calls.length;
      const checkouts = h.createWorktree.mock.calls.length;
      const afterStop = yield* mcp.delegateTask(scope, {
        ...task,
        mode: "wait",
        clientRequestId: "family-auto-worktree",
      });
      assert.equal(afterStop.taskId, freshCheckout.taskId);
      assert.equal(afterStop.childThreadId, freshCheckout.childThreadId);
      assert.lengthOf(select.mock.calls, selections);
      assert.lengthOf(h.createWorktree.mock.calls, checkouts);
    }).pipe(Effect.provide(OrchestrationMcp.layer.pipe(Layer.provideMerge(dependencies))));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
const failAfter = (
  launches: ThreadLaunch.ThreadLaunchService["Service"],
  step: "claim" | "thread" | "message",
) => ({
  ...launches,
  launch: (request: ThreadLaunch.ThreadLaunchInput) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      if (step !== "claim")
        yield* threads
          .dispatch({
            type: "thread.create",
            commandId: request.commandId,
            threadId: request.threadId!,
            projectId,
            title: request.title,
            modelSelection: request.modelSelection,
            runtimeMode: request.runtimeMode,
            interactionMode: request.interactionMode,
            branch: null,
            worktreePath:
              request.workspaceStrategy.type === "existing_worktree"
                ? request.workspaceStrategy.worktreePath
                : null,
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.orDie);
      if (step === "message") {
        const message = request.initialMessage;
        yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${request.commandId}:initial-message`),
            threadId: request.threadId!,
            messageId: message!.messageId!,
            text: message!.text,
            attachments: [],
            modelSelection: request.modelSelection,
            dispatchMode: { type: "defer_start", workspaceStrategy: request.workspaceStrategy },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.orDie);
      }
      return yield* new ThreadLaunch.ThreadLaunchError({
        operation: "create-thread",
        commandId: request.commandId,
        projectId,
        cause: "synthetic interruption",
      });
    }),
});

it.effect.each(["runtime", "interaction"] as const)(
  "F1: a %s mode refusal after real creation retains an unknown launch outcome",
  (raisedMode) =>
    Effect.gen(function* () {
      const created = yield* Deferred.make<ThreadId>();
      const resume = yield* Deferred.make<void>();
      const h = makeHarness({
        afterCreate: (threadId) =>
          Deferred.succeed(created, threadId).pipe(Effect.andThen(Deferred.await(resume))),
      });
      yield* Effect.gen(function* () {
        const restricted = {
          runtimeMode: "approval-required",
          interactionMode: "plan",
          linkOrigin: undefined,
        } as const;
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const guarded: ThreadStartGate = {
          start: Effect.succeed(restricted),
          continueWithin: (_target, effect) =>
            effect.pipe(
              Effect.provideService(DispatchModeLimit, { ...restricted, refused }),
              Effect.catch((error) =>
                Effect.flatMap(Ref.get(refused), (refusal) =>
                  Effect.fail(
                    refusal === undefined
                      ? error
                      : new OrchestratorMcpFailure({
                          code:
                            refusal.mode === "runtime"
                              ? "runtime_mode_escalation_denied"
                              : "interaction_mode_escalation_denied",
                          message: "Synthetic caller observes the real dispatch refusal.",
                        }),
                  ),
                ),
              ),
            ),
        };
        const context = { ...(yield* caller), limits: restricted };
        const pending = yield* ClientLaunch.launch(input, context, restricted, guarded).pipe(
          Effect.flip,
          Effect.forkChild,
        );
        const threadId = yield* Deferred.await(created);
        yield* context.threads.dispatch(
          raisedMode === "runtime"
            ? {
                type: "thread.runtime-mode.set",
                commandId: CommandId.make("synthetic-user-raise"),
                threadId,
                runtimeMode: "full-access",
              }
            : {
                type: "thread.interaction-mode.set",
                commandId: CommandId.make("synthetic-user-raise"),
                threadId,
                interactionMode: "default",
              },
        );
        yield* Deferred.succeed(resume, undefined);
        const error = yield* Fiber.join(pending);
        assert.equal((yield* Ref.get(refused))?.mode, raisedMode);
        assert.equal(error.code, "orchestration_error");
        const state = yield* ClientLaunch.lookup(namespace, input.clientRequestId);
        assert.equal(state.state, "launched");
        assert.equal(state.threadId, threadId);
        assert.equal(state.initialMessage, "pending");
        assert.equal(state.runId, null);
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect.each(["runtime", "interaction"] as const)(
  "agent launch preserves a stricter inherited %s limit before its initial message",
  (broaderMode) =>
    Effect.gen(function* () {
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { commandId, threadId, messageId } = clientLaunchIds(namespace, "strict-inherited");
      const error = yield* launches
        .launch({
          commandId,
          threadId,
          projectId,
          title: "Inherited limit",
          modelSelection,
          runtimeMode: broaderMode === "runtime" ? "full-access" : "approval-required",
          interactionMode: broaderMode === "interaction" ? "default" : "plan",
          workspaceStrategy: { type: "root" },
          initialMessage: { messageId, text: "Task", attachments: [] },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "plan",
            refused,
          }),
          Effect.flip,
        );
      assert.equal(error._tag, "ThreadLaunchError");
      assert.equal((yield* Ref.get(refused))?.mode, broaderMode);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projection = yield* threads.getThreadProjection(threadId);
      assert.lengthOf(projection.messages, 0);
      assert.lengthOf(projection.runs, 0);
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect(
  "T1/T2/T4: replays one thread and message, conflicts on canonical changes, ignores changed defaults",
  () =>
    Effect.gen(function* () {
      const context = yield* caller;
      const first = yield* ClientLaunch.launch(input, context, modes, gate);
      const second = yield* ClientLaunch.launch(input, context, modes, gate).pipe(
        Effect.provideService(ProjectService.ProjectService, {
          ...(yield* ProjectService.ProjectService),
          getById: () => Effect.die("Replay must not resolve defaults"),
        }),
      );
      assert.equal(first.threadId, second.threadId);
      assert.isTrue(second.replayed);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projection = yield* threads.getThreadProjection(first.threadId);
      assert.lengthOf(projection.messages, 1);
      assert.lengthOf(projection.runs, 1);
      for (const change of [
        { title: "other" },
        { message: "other" },
        { modelSelection },
        { runtimeMode: "full-access" as const },
        { interactionMode: "default" as const },
        { workspaceStrategy: { type: "worktree" as const, branch: "other" } },
      ]) {
        const error = yield* ClientLaunch.launch(
          { ...input, ...change },
          context,
          modes,
          gate,
        ).pipe(Effect.flip);
        assert.equal(error.code, "request_conflict");
      }
      assert.lengthOf((yield* threads.getThreadProjection(first.threadId)).messages, 1);
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a keyed launch carries structured output and rejects a changed schema", () =>
  Effect.gen(function* () {
    const context = yield* caller;
    const outputSchema = { type: "object", properties: { count: { type: "integer" } } };
    const request = { ...input, outputSchema };
    const first = yield* ClientLaunch.launch(request, context, modes, gate);
    const replay = yield* ClientLaunch.launch(request, context, modes, gate);
    assert.equal(replay.threadId, first.threadId);
    const rejected = yield* ClientLaunch.launch(
      { ...request, outputSchema: { ...outputSchema, required: ["count"] } },
      context,
      modes,
      gate,
    ).pipe(Effect.flip);
    assert.equal(rejected.code, "request_conflict");
    const projection = yield* context.threads.getThreadProjection(first.threadId);
    assert.lengthOf(projection.runs, 1);
    assert.deepEqual(projection.runs[0]?.outputSchema, outputSchema);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each(["claim", "thread", "message"] as const)(
  "T5/T7/T12: reconciles interruption after %s",
  (step) =>
    Effect.gen(function* () {
      const context = yield* caller;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const fault = failAfter(launches, step);
      const result = yield* Effect.exit(
        ClientLaunch.launch(input, context, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (request) =>
              fault
                .launch(request)
                .pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads)),
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(result));
      const state = yield* ClientLaunch.lookup(namespace, input.clientRequestId);
      assert.isTrue(state.claimed);
      assert.equal(state.state, step === "claim" ? "absent" : "launched");
      assert.equal(state.initialMessage, step === "message" ? "accepted" : "pending");
      if (step === "message") assert.equal(state.preparation, "unscheduled");
      const [first, second] = yield* Effect.all(
        [
          ClientLaunch.launch(input, context, modes, gate),
          ClientLaunch.launch(input, context, modes, gate),
        ],
        { concurrency: 2 },
      );
      assert.equal(first.threadId, second.threadId);
      const projection = yield* threads.getThreadProjection(first.threadId);
      assert.lengthOf(projection.messages, 1);
      assert.lengthOf(projection.runs, 1);
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("T5/T6: absent is not proof, fence is authoritative, launch cannot cross it", () =>
  Effect.gen(function* () {
    assert.equal((yield* ClientLaunch.lookup(namespace, "key")).state, "absent");
    assert.equal((yield* ClientLaunch.lookup(namespace, "key")).initialMessage, "unknown");
    assert.equal((yield* ClientLaunch.fence(namespace, "key")).basis, "fence");
    assert.equal(
      (yield* ClientLaunch.launch(input, yield* caller, modes, gate).pipe(Effect.flip)).code,
      "launch_fenced",
    );
    const threads = yield* ThreadManagement.ThreadManagementService;
    assert.isNull(yield* threads.getThreadShell(clientLaunchIds(namespace, "key").threadId));
    const next = yield* ClientLaunch.launch(
      { ...input, clientRequestId: "next" },
      yield* caller,
      modes,
      gate,
    );
    assert.equal((yield* ClientLaunch.fence(namespace, "next")).threadId, next.threadId);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("T6: concurrent fence and launch have one durable winner", () =>
  Effect.gen(function* () {
    const context = yield* caller;
    const [launched, fenced] = yield* Effect.all(
      [
        Effect.exit(ClientLaunch.launch(input, context, modes, gate)),
        ClientLaunch.fence(namespace, "key"),
      ],
      { concurrency: 2 },
    );
    const state = yield* ClientLaunch.lookup(namespace, "key");
    assert.equal(state.state, fenced.state);
    if (state.state === "no_effect") {
      assert.isTrue(Exit.isFailure(launched));
      assert.isNull(
        yield* context.threads.getThreadShell(clientLaunchIds(namespace, "key").threadId),
      );
    } else {
      assert.equal(state.state, "launched");
      assert.lengthOf((yield* context.threads.getThreadProjection(state.threadId!)).messages, 1);
    }
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect(
  "T12/T13: progress without an active preparation holds, and later runs do not replace the bound run",
  () =>
    Effect.gen(function* () {
      const context = yield* caller;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const ids = clientLaunchIds(namespace, "key");
      const fault = failAfter(launches, "message");
      yield* Effect.exit(
        ClientLaunch.launch(input, context, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (request) =>
              fault
                .launch(request)
                .pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads)),
          }),
        ),
      );
      const before = yield* ClientLaunch.lookup(namespace, "key");
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId: CommandId.make(`${ids.commandId}:progress:setup`),
        threadId: ids.threadId,
        commandType: "prepared-run.progress",
        acceptedAt: yield* DateTime.now,
        resultSequence: 0,
        status: "accepted",
        error: null,
      });
      const held = yield* ClientLaunch.lookup(namespace, "key");
      assert.equal(held.preparation, "unknown_effect");
      yield* ClientLaunch.launch(input, context, modes, gate).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...launches,
          launch: () => Effect.die("Unknown progress must never be retried"),
        }),
      );
      const original = yield* threads.getThreadProjection(ids.threadId);
      const later = {
        ...original.runs[0]!,
        id: RunId.make("unrelated-run"),
        userMessageId: MessageId.make("unrelated-message"),
      };
      const bound = yield* ClientLaunch.lookup(namespace, "key").pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ...threads,
          getThreadProjection: () =>
            Effect.succeed({ ...original, runs: [...original.runs, later] }),
        }),
      );
      assert.equal(bound.runId, before.runId);
      assert.equal(bound.runStatus, before.runStatus);
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect(
  "T13: omitted message, rejected message, deleted thread and rejected launch remain distinct",
  () =>
    Effect.gen(function* () {
      const context = yield* caller;
      yield* ClientLaunch.launch(
        { clientRequestId: "idle", projectId, title: "Idle" },
        context,
        modes,
        gate,
      );
      assert.equal((yield* ClientLaunch.lookup(namespace, "idle")).initialMessage, "not_requested");
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const fault = failAfter(launches, "thread");
      yield* Effect.exit(
        ClientLaunch.launch(input, context, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (request) =>
              fault
                .launch(request)
                .pipe(
                  Effect.provideService(ThreadManagement.ThreadManagementService, context.threads),
                ),
          }),
        ),
      );
      const ids = clientLaunchIds(namespace, "key");
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.commitRejectedCommand({
        commandId: CommandId.make(`${ids.commandId}:initial-message`),
        threadId: ids.threadId,
        commandType: "message.dispatch",
        rejectedAt: yield* DateTime.now,
        error: "synthetic refusal",
      });
      const rejected = yield* ClientLaunch.lookup(namespace, "key");
      assert.equal(rejected.initialMessage, "rejected");
      assert.equal(rejected.reason, "synthetic refusal");
      yield* ClientLaunch.launch(input, context, modes, gate).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...launches,
          launch: () => Effect.die("Rejected message must remain held"),
        }),
      );
      const deleted = yield* ClientLaunch.lookup(namespace, "key").pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ...context.threads,
          getThreadShell: () => Effect.succeed(null),
        }),
      );
      assert.isTrue(deleted.threadDeleted);
      const other = clientLaunchIds(namespace, "reject");
      yield* sink.commitRejectedCommand({
        commandId: other.commandId,
        threadId: other.threadId,
        commandType: "thread.create",
        rejectedAt: yield* DateTime.now,
        error: "ordinary rejection",
      });
      assert.equal((yield* ClientLaunch.lookup(namespace, "reject")).basis, "rejection");
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect(
  "T4/T12: accepted worktree replay skips a deleted base and keeps one active preparation",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const hold = yield* Deferred.make<void>();
      const h = makeHarness({
        runSetup: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(hold)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const context = yield* caller;
        const request = {
          ...input,
          workspaceStrategy: {
            type: "worktree" as const,
            baseRef: "main",
            startFromOrigin: true,
            branch: "synthetic-feature",
          },
        };
        const first = yield* ClientLaunch.launch(request, context, modes, gate);
        yield* Deferred.await(entered);
        assert.equal((yield* ClientLaunch.lookup(namespace, "key")).preparation, "in_progress");
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const replay = ClientLaunch.launch(request, context, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            checkWorktreeBase: () => Effect.die("Accepted replay must not inspect a deleted base"),
            launch: () => Effect.die("Active preparation must not be relaunched"),
          }),
        );
        const results = yield* Effect.all([replay, replay], { concurrency: 2 });
        assert.isTrue(
          results.every((result) => result.replayed && result.threadId === first.threadId),
        );
        assert.lengthOf(h.runSetup.mock.calls, 1);
        assert.lengthOf(h.createWorktree.mock.calls, 1);
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect.each([
  { type: "root" as const },
  { type: "worktree" as const, baseRef: "main", startFromOrigin: true, branch: "feature" },
])("a $type retry that read the run just before preparation ended reports the end", (strategy) =>
  Effect.gen(function* () {
    const h = makeHarness();
    yield* Effect.gen(function* () {
      const context = yield* caller;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = clientLaunchIds(namespace, "key");
      const request = { ...input, workspaceStrategy: strategy };
      const fault = failAfter(launches, "message");
      yield* Effect.exit(
        ClientLaunch.launch(request, context, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (value) =>
              fault
                .launch(value)
                .pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads)),
          }),
        ),
      );
      const staleShell = yield* threads.getThreadShell(threadId);
      const staleProjection = yield* threads.getThreadProjection(threadId);
      assert.equal(staleProjection.runs[0]?.status, "preparing");
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const resumed = vi.fn(launches.launch);
      yield* ClientLaunch.launch(request, context, modes, gate).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, { ...launches, launch: resumed }),
      );
      assert.lengthOf(resumed.mock.calls, 1);
      yield* threads
        .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
          ),
          Stream.runHead,
        );

      // Preparation stores its outcome, then releases its reservation. This caller read the
      // thread before the first step and the reservation after the second.
      const relaunched = vi.fn(launches.launch);
      const racing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            ...threads,
            getThreadShell: () => Effect.succeed(staleShell),
            getThreadProjection: () => Effect.succeed(staleProjection),
          }),
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: relaunched,
            preparationActive: () => Effect.succeed(false),
          }),
        );
      const replay = yield* racing(ClientLaunch.launch(request, context, modes, gate));
      assert.lengthOf(relaunched.mock.calls, 0);
      assert.isTrue(replay.replayed);
      assert.equal(replay.preparation, "left_preparation");
      const state = yield* racing(ClientLaunch.lookup(namespace, "key"));
      assert.equal(state.preparation, "left_preparation");
      assert.notEqual(state.runStatus, "preparing");
      const worktrees = strategy.type === "worktree" ? 1 : 0;
      assert.equal(
        state.workspace?.worktreePath,
        worktrees === 1 ? "/repo-worktrees/feature" : null,
      );

      // A launch repeated at this point, as older builds did, adds and prepares nothing.
      assert.lengthOf(h.runSetup.mock.calls, 1);
      yield* launches.launch(resumed.mock.calls[0]![0]);
      const final = yield* threads.getThreadProjection(threadId);
      assert.lengthOf(final.runs, 1);
      assert.lengthOf(final.messages, 1);
      assert.lengthOf(h.createWorktree.mock.calls, worktrees);
      assert.lengthOf(h.runSetup.mock.calls, 1);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("T15: a stale unscheduled retry holds progress recorded before reservation", () =>
  Effect.gen(function* () {
    const h = makeHarness();
    yield* Effect.gen(function* () {
      const context = yield* caller;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const request = {
        ...input,
        workspaceStrategy: { type: "worktree" as const, branch: "feature" },
      };
      const fault = failAfter(launches, "message");
      yield* Effect.exit(
        ClientLaunch.launch(request, context, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (value) =>
              fault
                .launch(value)
                .pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads)),
          }),
        ),
      );
      assert.equal((yield* ClientLaunch.lookup(namespace, "key")).preparation, "unscheduled");
      const entered = yield* Deferred.make<ThreadLaunch.ThreadLaunchInput>();
      const resume = yield* Deferred.make<void>();
      const retry = yield* ClientLaunch.launch(request, context, modes, gate).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...launches,
          launch: (value) =>
            Deferred.succeed(entered, value).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(launches.launch(value)),
            ),
        }),
        Effect.forkChild,
      );
      const captured = yield* Deferred.await(entered);
      const ids = clientLaunchIds(namespace, "key");
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId: CommandId.make(`${ids.commandId}:progress:worktree`),
        threadId: ids.threadId,
        commandType: "prepared-run.progress",
        acceptedAt: yield* DateTime.now,
        resultSequence: 0,
        status: "accepted",
        error: null,
      });
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(retry);
      assert.equal(result.preparation, "unknown_effect");
      assert.isTrue(result.replayed);
      assert.equal(Reflect.get(captured, "holdPreparationAfterProgress"), true);
      assert.equal(h.createWorktree.mock.calls.length, 0);
      assert.equal(h.runSetup.mock.calls.length, 0);
      assert.isFalse(yield* launches.preparationActive(ids.commandId));
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect(
  "linked navigation uses real keyed claims, excludes fences/preflight and survives initial-message refusal",
  () =>
    Effect.gen(function* () {
      const client = yield* caller;
      const parent = yield* ClientLaunch.launch(
        { ...input, clientRequestId: "parent", message: undefined },
        client,
        modes,
        gate,
      );
      const parentShell = yield* client.threads.getThreadShell(parent.threadId);
      assert.isNotNull(parentShell);
      const context: Caller = {
        ...client,
        caller: parentShell!,
        scope: {
          ...client.scope,
          client: undefined,
          thread: {
            threadId: parent.threadId,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: "synthetic",
          },
        },
      };
      yield* Effect.gen(function* () {
        const links = yield* LinkedThreads.LinkedThreads;
        const request = { ...input, clientRequestId: "child", message: undefined };
        const first = yield* ClientLaunch.launch(request, context, modes, gate);
        const replay = yield* ClientLaunch.launch(request, context, modes, gate);
        assert.equal(first.originLink?.linkId, replay.originLink?.linkId);
        yield* ClientLaunch.launch(
          { ...request, clientRequestId: "delegated-excluded" },
          context,
          modes,
          gate,
          true,
        );
        assert.equal(
          (yield* links.list(
            { type: "user" },
            { thread: { environmentId: client.scope.environmentId, threadId: parent.threadId } },
          )).links.length,
          1,
        );
        assert.isNull(
          (yield* client.threads.getThreadShell(first.threadId))?.lineage?.parentThreadId ?? null,
        );
        yield* ClientLaunch.fence(namespace, "fenced-linked");
        yield* Effect.exit(
          ClientLaunch.launch(
            { ...request, clientRequestId: "fenced-linked" },
            context,
            modes,
            gate,
          ),
        );
        yield* Effect.exit(
          ClientLaunch.launch(
            { ...request, clientRequestId: "bad-project", projectId: ProjectId.make("missing") },
            context,
            modes,
            gate,
          ),
        );
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        yield* Effect.exit(
          ClientLaunch.launch(
            { ...input, clientRequestId: "rejected-message" },
            context,
            modes,
            gate,
          ).pipe(
            Effect.provideService(ThreadLaunch.ThreadLaunchService, {
              ...launches,
              launch: (value) =>
                failAfter(launches, "thread")
                  .launch(value)
                  .pipe(
                    Effect.provideService(
                      ThreadManagement.ThreadManagementService,
                      context.threads,
                    ),
                  ),
            }),
          ),
        );
        const failedIds = clientLaunchIds(namespace, "rejected-message");
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.commitRejectedCommand({
          commandId: CommandId.make(`${failedIds.commandId}:initial-message`),
          threadId: failedIds.threadId,
          commandType: "message.dispatch",
          rejectedAt: yield* DateTime.now,
          error: "synthetic refusal",
        });
        const listed = yield* links.list(
          { type: "user" },
          { thread: { environmentId: client.scope.environmentId, threadId: parent.threadId } },
        );
        assert.equal(listed.links.length, 2);
        assert.isTrue(listed.links.some((link) => link.to.threadId === failedIds.threadId));
      }).pipe(
        Effect.provide(
          LinkedThreads.layer.pipe(
            Layer.provide(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(client.scope.environmentId),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each([
  { explicitModel: false, explicitRuntime: false },
  { explicitModel: true, explicitRuntime: false },
  { explicitModel: false, explicitRuntime: true },
  { explicitModel: true, explicitRuntime: true },
])(
  "keyed and unkeyed external launches independently resolve omitted fields ($explicitModel/$explicitRuntime)",
  ({ explicitModel, explicitRuntime }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "jones-client-launch-defaults-" });
        const config = yield* ProviderReplayHarness.makeReplayServerConfig("launch-defaults").pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            makeTempDirectory: () => Effect.succeed(root),
          }),
        );
        const effective = { ...modelSelection, model: "folded-default" };
        const explicit = { ...modelSelection, model: "explicit-model" };
        const h = makeHarness({
          serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd: root }),
          serverSettings: {
            projectSettingsFolded: true,
            defaultModelSelection: { ...modelSelection, model: "environment-default" },
            defaultRuntimeMode: "full-access",
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: effective,
                defaultRuntimeMode: "approval-required",
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const context = yield* caller;
          const request = {
            projectId,
            title: "Defaults parity",
            ...(explicitModel ? { modelSelection: explicit } : {}),
            ...(explicitRuntime ? { runtimeMode: "auto" as const } : {}),
          };
          const started = {
            ...modes,
            runtimeMode: explicitRuntime ? ("auto" as const) : modes.runtimeMode,
          };
          const startGate: ThreadStartGate = {
            start: Effect.succeed(started),
            continueWithin: (_target, effect) => effect,
          };
          const keyed = yield* launchThread(
            { ...request, clientRequestId: "defaults-parity" },
            startGate,
          ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope));
          const unkeyed = yield* launchThread(request, startGate).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope),
          );
          const threads = yield* ThreadManagement.ThreadManagementService;
          const keyedThread = (yield* threads.getThreadProjection(keyed.threadId)).thread;
          const unkeyedThread = (yield* threads.getThreadProjection(unkeyed.threadId)).thread;
          assert.deepEqual(keyedThread.modelSelection, explicitModel ? explicit : effective);
          assert.deepEqual(unkeyedThread.modelSelection, keyedThread.modelSelection);
          assert.equal(keyedThread.runtimeMode, explicitRuntime ? "auto" : "approval-required");
          assert.equal(unkeyedThread.runtimeMode, keyedThread.runtimeMode);
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: { ...modelSelection, model: "later-default" },
                defaultRuntimeMode: "full-access",
              },
            },
          });
          const replay = yield* launchThread(
            { ...request, clientRequestId: "defaults-parity" },
            startGate,
          ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope));
          assert.equal(replay.threadId, keyed.threadId);
          assert.isTrue("replayed" in replay && replay.replayed);
          assert.deepEqual(
            (yield* threads.getThreadProjection(replay.threadId)).thread,
            keyedThread,
          );
          assert.equal(context.scope.thread, undefined);
        }).pipe(
          Effect.provide(h.layer),
          Effect.provideService(ServerConfig.ServerConfig, { ...config, cwd: root }),
          Effect.provide(
            Layer.merge(
              Layer.mock(LaunchNotices.LaunchNotices)({}),
              DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer.pipe(Layer.provideMerge(NodeCrypto.layer)))),
);

it.effect("keyed external launch clamps an omitted runtime default to the caller ceiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "jones-client-launch-ceiling-" });
      const config = yield* ProviderReplayHarness.makeReplayServerConfig("launch-ceiling").pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempDirectory: () => Effect.succeed(root),
        }),
      );
      const h = makeHarness({
        serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, { ...config, cwd: root }),
        serverSettings: { defaultRuntimeMode: "full-access" },
      });
      yield* Effect.gen(function* () {
        const context = yield* caller;
        const limited = { ...modes, runtimeMode: "approval-required" as const };
        const startGate: ThreadStartGate = {
          start: Effect.succeed(limited),
          continueWithin: (_target, effect) => effect,
        };
        const request = { projectId, title: "Ceiling", modelSelection };
        const keyed = yield* launchThread(
          { ...request, clientRequestId: "ceiling" },
          startGate,
        ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope));
        const unkeyed = yield* launchThread(request, startGate).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, context.scope),
        );
        const threads = yield* ThreadManagement.ThreadManagementService;
        assert.equal(
          (yield* threads.getThreadProjection(keyed.threadId)).thread.runtimeMode,
          "approval-required",
        );
        assert.equal(
          (yield* threads.getThreadProjection(unkeyed.threadId)).thread.runtimeMode,
          "approval-required",
        );
      }).pipe(
        Effect.provide(h.layer),
        Effect.provideService(ServerConfig.ServerConfig, { ...config, cwd: root }),
        Effect.provide(
          Layer.merge(
            Layer.mock(LaunchNotices.LaunchNotices)({}),
            DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer.pipe(Layer.provideMerge(NodeCrypto.layer)))),
);

// A provider restart or re-issue gives the same thread a new credential; its keys stay the thread's.
const threadCredentialCallers = Effect.fn("test.threadCredentialCallers")(function* (
  parentKey = "parent",
) {
  const client = yield* caller;
  const parent = yield* ClientLaunch.launch(
    { ...input, clientRequestId: parentKey, message: undefined },
    client,
    modes,
    gate,
  );
  const parentShell = yield* client.threads.getThreadShell(parent.threadId);
  assert.isNotNull(parentShell);
  return (credential: string): Caller => ({
    ...client,
    caller: parentShell!,
    scope: {
      ...client.scope,
      client: undefined,
      registryIssued: true,
      issuedAt: 1_700_000_000_000,
      requestNamespace: credential,
      thread: {
        threadId: parent.threadId,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: credential,
      },
    },
  });
});

it.effect("replays a keyed launch after the caller's credential is re-issued", () =>
  Effect.gen(function* () {
    const credential = yield* threadCredentialCallers();
    const request = { ...input, clientRequestId: "child" };
    const first = yield* ClientLaunch.launch(request, credential("credential-1"), modes, gate);
    const retried = yield* ClientLaunch.launch(request, credential("credential-2"), modes, gate);
    assert.equal(retried.threadId, first.threadId);
    assert.isTrue(retried.replayed);
    const threads = yield* ThreadManagement.ThreadManagementService;
    assert.lengthOf((yield* threads.getThreadProjection(first.threadId)).messages, 1);
    const conflict = yield* ClientLaunch.launch(
      { ...request, message: "Different work" },
      credential("credential-3"),
      modes,
      gate,
    ).pipe(Effect.flip);
    assert.equal(conflict.code, "request_conflict");
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect(
  "fence reports launched for a key launched under an earlier credential of the same thread",
  () =>
    Effect.gen(function* () {
      const credential = yield* threadCredentialCallers();
      const launched = yield* ClientLaunch.launch(
        { ...input, clientRequestId: "child" },
        credential("credential-1"),
        modes,
        gate,
      );
      const fenced = yield* ClientLaunch.fenceForCaller(credential("credential-2"), "child");
      assert.equal(fenced.state, "launched");
      assert.equal(fenced.threadId, launched.threadId);
    }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("lookup finds a launch made under an earlier credential", () =>
  Effect.gen(function* () {
    const credential = yield* threadCredentialCallers();
    const launched = yield* ClientLaunch.launch(
      { ...input, clientRequestId: "child" },
      credential("credential-1"),
      modes,
      gate,
    );
    const found = yield* ClientLaunch.lookupForCaller(credential("credential-2"), "child");
    assert.equal(found.state, "launched");
    assert.equal(found.threadId, launched.threadId);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("another thread using the same key gets its own launch", () =>
  Effect.gen(function* () {
    const first = yield* threadCredentialCallers("parent-1");
    const second = yield* threadCredentialCallers("parent-2");
    const request = { ...input, clientRequestId: "child" };
    const one = yield* ClientLaunch.launch(request, first("credential-1"), modes, gate);
    const other = yield* ClientLaunch.launch(request, second("credential-2"), modes, gate);
    assert.notEqual(other.threadId, one.threadId);
    assert.isFalse(other.replayed);
    assert.equal(
      (yield* ClientLaunch.lookupForCaller(second("credential-3"), "child")).threadId,
      other.threadId,
    );
  }).pipe(Effect.provide(makeHarness().layer)),
);

const withSubagentFlag = (base: Caller, subagent: boolean): Caller => ({
  ...base,
  scope: { ...base.scope, thread: { ...base.scope.thread!, subagent } },
});

const launchLinks = LinkedThreads.layer.pipe(
  Layer.provide(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("synthetic")),
    }),
  ),
);
const harnessWithLaunchLinks = () => launchLinks.pipe(Layer.provideMerge(makeHarness().layer));

it.effect("C1: a retry after the thread's subagent flag flips replays the same launch", () =>
  Effect.gen(function* () {
    const credential = yield* threadCredentialCallers();
    const request = { ...input, clientRequestId: "child" };
    const first = yield* ClientLaunch.launch(
      request,
      withSubagentFlag(credential("credential-1"), false),
      modes,
      gate,
    );
    const retried = yield* ClientLaunch.launch(
      request,
      withSubagentFlag(credential("credential-2"), true),
      modes,
      gate,
    );
    assert.equal(retried.threadId, first.threadId);
    assert.isTrue(retried.replayed);
    // The suffixed spelling holds no second thread.
    const parent = credential("credential-3").scope.thread!.threadId;
    const suffixed = clientLaunchIds(`thread:${parent}:subagent`, "child");
    const threads = yield* ThreadManagement.ThreadManagementService;
    assert.isNull(yield* threads.getThreadShell(suffixed.threadId));
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("C2: launch, lookup and fence find a key recorded under the suffixed namespace", () =>
  Effect.gen(function* () {
    const credential = yield* threadCredentialCallers();
    const issued = credential("credential-1");
    const parent = issued.scope.thread!.threadId;
    // Before one namespace, a subagent thread keyed under `thread:<id>:subagent`.
    const { registryIssued: _registryIssued, ...savedScope } = issued.scope;
    const legacy: Caller = {
      ...issued,
      scope: {
        ...savedScope,
        issuedAt: 0,
        requestNamespace: `thread:${parent}:subagent`,
        thread: { ...issued.scope.thread!, providerSessionId: "credential-0", subagent: true },
      },
    };
    const request = { ...input, clientRequestId: "child" };
    const seeded = yield* ClientLaunch.launch(request, legacy, modes, gate);
    assert.equal(seeded.threadId, clientLaunchIds(`thread:${parent}:subagent`, "child").threadId);

    const retried = yield* ClientLaunch.launch(request, issued, modes, gate);
    assert.equal(retried.threadId, seeded.threadId);
    assert.isTrue(retried.replayed);
    const found = yield* ClientLaunch.lookupForCaller(credential("credential-2"), "child");
    assert.equal(found.state, "launched");
    assert.equal(found.threadId, seeded.threadId);
    const fenced = yield* ClientLaunch.fenceForCaller(credential("credential-3"), "child");
    assert.equal(fenced.state, "launched");
    assert.equal(fenced.threadId, seeded.threadId);
    const threads = yield* ThreadManagement.ThreadManagementService;
    assert.isNull(
      yield* threads.getThreadShell(clientLaunchIds(`thread:${parent}`, "child").threadId),
    );
  }).pipe(Effect.provide(harnessWithLaunchLinks())),
);

it.effect("a historical fence survives a credential change without a launch claim", () =>
  Effect.gen(function* () {
    const credential = yield* threadCredentialCallers();
    const first = credential("first-credential");
    const namespace = `thread:${first.caller!.id}:subagent`;
    const historical = yield* ClientLaunch.fence(namespace, input.clientRequestId);
    assert.equal(historical.basis, "fence");
    assert.isFalse(historical.claimed);

    const retry = credential("replacement-credential");
    assert.deepEqual(yield* ClientLaunch.lookupForCaller(retry, input.clientRequestId), historical);
    assert.deepEqual(yield* ClientLaunch.fenceForCaller(retry, input.clientRequestId), historical);
    const failure = yield* ClientLaunch.launch(input, retry, modes, gate).pipe(Effect.flip);
    assert.equal(failure.code, "launch_fenced");
    const canonical = `thread:${first.caller!.id}`;
    assert.equal((yield* ClientLaunch.lookup(canonical, input.clientRequestId)).state, "absent");
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("an ambiguous bare fence blocks reuse without attributing it to either caller", () =>
  Effect.gen(function* () {
    const first = (yield* threadCredentialCallers())("first-credential");
    const threadId = ThreadId.make(`${first.caller!.id}:subagent`);
    yield* first.threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-suffix-fence-caller"),
      threadId,
      projectId,
      title: "Another caller",
      modelSelection,
      runtimeMode: modes.runtimeMode,
      interactionMode: modes.interactionMode,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const second = {
      ...first,
      caller: (yield* first.threads.getThreadShell(threadId))!,
      scope: { ...first.scope, thread: { ...first.scope.thread!, threadId } },
    };
    yield* ClientLaunch.fence(`thread:${threadId}`, input.clientRequestId);
    for (const caller of [first, second]) {
      const lookup = yield* ClientLaunch.lookupForCaller(caller, input.clientRequestId).pipe(
        Effect.flip,
      );
      const launch = yield* ClientLaunch.launch(input, caller, modes, gate).pipe(Effect.flip);
      assert.equal(lookup.code, "request_conflict");
      assert.equal(launch.code, "request_conflict");
    }
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each(["accepted", "claimed"] as const)(
  "a legacy namespace alias cannot look up or fence another caller's %s launch",
  (state) =>
    Effect.gen(function* () {
      const first = (yield* threadCredentialCallers())("first-credential");
      const secondThreadId = ThreadId.make(`${first.caller!.id}:subagent`);
      yield* first.threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-suffix-caller"),
        threadId: secondThreadId,
        projectId,
        title: "Another caller",
        modelSelection,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const second: Caller = {
        ...first,
        caller: (yield* first.threads.getThreadShell(secondThreadId))!,
        scope: {
          ...first.scope,
          thread: { ...first.scope.thread!, threadId: secondThreadId },
        },
      };
      // Seed the historical spelling shared by the two callers.
      const { registryIssued: _, ...legacyScope } = second.scope;
      const historical = {
        ...second,
        scope: { ...legacyScope, requestNamespace: `thread:${secondThreadId}` },
      };
      if (state === "accepted") {
        yield* ClientLaunch.launch(input, historical, modes, gate);
      } else {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        yield* ClientLaunch.launch(input, historical, modes, gate).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (request) =>
              failAfter(launches, "claim")
                .launch(request)
                .pipe(
                  Effect.provideService(ThreadManagement.ThreadManagementService, first.threads),
                ),
          }),
          Effect.flip,
        );
      }

      const hidden = yield* ClientLaunch.lookupForCaller(first, input.clientRequestId);
      assert.equal(hidden.state, "absent");
      assert.isNull(hidden.requestDigest);
      assert.isFalse(hidden.claimed);
      const fenced = yield* ClientLaunch.fenceForCaller(first, input.clientRequestId);
      assert.equal(fenced.basis, "fence");
      assert.isFalse(fenced.claimed);
      const owner = yield* ClientLaunch.lookupForCaller(second, input.clientRequestId);
      assert.equal(owner.state, state === "accepted" ? "launched" : "absent");
      assert.isTrue(owner.claimed);
      assert.isNotNull(owner.requestDigest);
    }).pipe(Effect.provide(harnessWithLaunchLinks())),
);

it.effect("a fence with nothing recorded rejects only the thread namespace", () =>
  Effect.gen(function* () {
    const credential = yield* threadCredentialCallers();
    const issued = credential("credential-1");
    const parent = issued.scope.thread!.threadId;
    const fenced = yield* ClientLaunch.fenceForCaller(issued, "unused");
    assert.equal(fenced.state, "no_effect");
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const primary = clientLaunchIds(`thread:${parent}`, "unused").commandId;
    const suffixed = clientLaunchIds(`thread:${parent}:subagent`, "unused").commandId;
    assert.equal((yield* receipts.getByCommandId(primary))._tag, "Some");
    assert.equal((yield* receipts.getByCommandId(suffixed))._tag, "None");
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect("a threadless OAuth client's explicit fence blocks a later linked launch", () =>
  Effect.gen(function* () {
    const local = yield* caller;
    const oauth: Caller = {
      ...local,
      scope: {
        ...local.scope,
        requestNamespace: "client:oauth-session",
        registryIssued: true,
        client: { sessionId: "oauth-session", label: "OAuth client", access: "full-access" },
      },
    };
    const key = "fenced-client-launch";
    const destination = EnvironmentId.make("linked-peer");
    const calls: string[] = [];
    const services = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(oauth.scope.environmentId),
      }),
      Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(true), disabled: undefined }),
      Layer.mock(PeerMcpClient.PeerMcpClient)({
        call: ({ tool }) => {
          calls.push(tool);
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "orchestration_error", message: "Peer reached" }),
          );
        },
      }),
      Layer.mock(OriginBindings.OriginPeerBindings)({}),
    );
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provide(Layer.mock(LaunchNotices.LaunchNotices)({})),
      Layer.provide(OriginDelivery.layer),
      Layer.provide(services),
    );
    const fenced = yield* ClientLaunch.fenceForCaller(oauth, key);
    assert.include(fenced, { state: "no_effect", basis: "fence" });
    yield* Effect.gen(function* () {
      const peer = yield* PeerForwarding.PeerForwarding;
      for (const delegatedFrom of [
        undefined,
        {
          environmentId: oauth.scope.environmentId,
          threadId: ThreadId.make("parent"),
          title: "Parent",
        },
      ]) {
        const failure = yield* peer
          .call(oauth.scope, ProjectToolkit.tools.t3_thread_launch, destination, {
            title: "Fenced client launch",
            clientRequestId: key,
            delegatedFrom,
          })
          .pipe(Effect.flip);
        assert.equal(failure.code, "launch_fenced");
      }
    }).pipe(Effect.provide(forwarding));
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(makeHarness().layer)),
);

it.effect.each(["fence first", "origin first", "legacy fence first"] as const)(
  "serializes the local fence and linked prepare when %s reaches the writer",
  (order) =>
    Effect.gen(function* () {
      const credential = yield* threadCredentialCallers();
      const first = credential("first");
      const retry = credential("rotated");
      const clientRequestId = "cross-machine";
      const environmentId = EnvironmentId.make("removed-peer");
      const originThreadId = first.scope.thread!.threadId;
      const forwarded = forwardedRequestId(`thread:${originThreadId}`, clientRequestId);
      const rootObservationKey = `origin:${environmentId}:${forwarded}`;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const barrier = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const originFirst = order === "origin first";
      const deliveryLayer = OriginDelivery.layer.pipe(
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(OriginBindings.OriginPeerBindings)({
            current: () =>
              (originFirst ? Effect.void : barrier).pipe(
                Effect.as({
                  environmentId,
                  generation: "generation",
                  receiverSessionId: "receiver",
                  peerLongPoll: false,
                  limits: OriginBindings.protocolLimits,
                }),
              ),
          }),
        ),
      );
      const prepare = Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* OriginDelivery.OriginDelivery;
          return yield* delivery.prepare({
            environmentId,
            clientRequestId: forwarded,
            fingerprint: "fingerprint",
            localKey: { caller: first, clientRequestId },
            binding: {
              rootObservationKey,
              originThreadId,
              returnRouteKey: rootObservationKey,
              waiterGeneration: 0,
              waiterRunId: null,
            },
          });
        }),
      ).pipe(Effect.provide(deliveryLayer));
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const store = makeOriginStore(sql);
      if (originFirst) {
        const fence = yield* ClientLaunch.fenceForCaller(retry, clientRequestId).pipe(
          Effect.provideService(EventSink.EventSinkV2, {
            ...sink,
            withProviderBatch: (body, writeAfter) =>
              barrier.pipe(Effect.andThen(sink.withProviderBatch(body, writeAfter))),
          }),
          Effect.flip,
          Effect.forkScoped,
        );
        yield* Deferred.await(entered);
        assert.isTrue((yield* prepare).transmit);
        yield* Deferred.succeed(resume, undefined);
        assert.equal((yield* Fiber.join(fence)).code, "request_conflict");
        assert.equal(
          (yield* ClientLaunch.lookupForCaller(retry, clientRequestId).pipe(Effect.flip)).code,
          "request_conflict",
        );
        assert.equal(
          (yield* ClientLaunch.lookupLocalForCaller(retry, clientRequestId)).state,
          "absent",
        );
      } else {
        const launched = yield* prepare.pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(entered);
        const fence =
          order === "legacy fence first"
            ? yield* ClientLaunch.fence(`thread:${originThreadId}:subagent`, clientRequestId)
            : yield* ClientLaunch.fenceForCaller(retry, clientRequestId);
        assert.equal(fence.basis, "fence");
        yield* Deferred.succeed(resume, undefined);
        assert.equal((yield* Fiber.join(launched)).code, "launch_fenced");
        assert.isUndefined(yield* store.get(rootObservationKey));
      }
    }).pipe(Effect.provide(makeHarness().layer)),
);
