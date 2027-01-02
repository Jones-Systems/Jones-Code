/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { AuthAdministrativeScopes } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as RemoteAdmission from "../remoteAdmission/RemoteAdmission.ts";
import * as AdmissionIntake from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import * as AdmissionCancel from "../remoteAdmissionIntegration/cancelTool.ts";
import { syntheticReceiverLayers } from "../remoteAdmissionIntegration/receiver.testkit.ts";
import { interruptedSql } from "../liveness/interruptedSql.testkit.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlStatement from "effect/sql/Statement";
import * as Digest from "effect/crypto/Digest";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as Fiber from "effect/Fiber";
import {
  laptop,
  box,
  boxProject,
  instanceId,
  driver,
  modelSelection,
  type TimelineEntry,
  makeBoxThread,
  serveBox,
  boxRunId,
  boxLaterRunId,
  boxQueuedRunId,
  type ScopedStopInput,
  boxToolkitLayer,
  boxClaude,
  makeLaptop,
  parentThreadId,
  parentRunId,
  parentRootNode,
  parentScope,
  makeParentRegistry,
  issueParentScope,
  seedParent,
  delegateToBox,
  taskResult,
  captureOlderBoxReads,
} from "./RemoteDelegationHarness.testkit.ts";

// None of these mocked remote-delegation tests exercise git checkpoints or file diffs.
// Supplying an isolated non-git scratch directory when no explicit files are requested
// avoids spawning git on ProviderReplayHarness's unused fallback workspace.
beforeAll(() =>
  Effect.gen(function* () {
    const original = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("RemoteDelegationMocked.scratchWorkspace")(function* (
      name: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.makeTempDirectoryScoped({ prefix: `t3-orchestrator-v2-${name}-` });
    }, Effect.provide(NodeServices.layer));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined ? makeScratchWorkspace(name) : original(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  }),
);

const fastRetrySchedule = Schedule.spaced("10 millis");

describe.concurrent("remote delegation mocked", () => {
  it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const delegated = yield* delegateToBox(a);
        expect(delegated).toMatchObject({
          status: "running",
          childThreadId: null,
          remoteChild: { environmentId: box.environmentId, label: "Box" },
        });
        // The box launched it in the project with the same repository.
        expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
        // Its link opens the thread there, so the parent can mention it like any other.
        expect(delegated.link).toBe(
          `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
        );
        // ...naming the parent here, so the thread there links back to it.
        expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
          environmentId: laptop.environmentId,
          threadId: parentThreadId,
          title: "Laptop parent",
        });
        // A retry with the same key launches nothing new and records nothing new.
        const retried = yield* delegateToBox(a);
        expect(retried.taskId).toBe(delegated.taskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        // Its provider there has not started the turn yet.
        yield* Ref.set(thread.status, "starting");
        const starting = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(starting.structuredContent).toMatchObject({
          status: "starting",
          workState: "working",
        });
        yield* Ref.set(thread.status, "running");

        const historyReads: Array<string> = [];
        const historyTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (
                typeof query === "string" &&
                /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                  query,
                )
              ) {
                historyReads.push(query);
              }
            };
            return span;
          },
        });
        const running = yield* a
          .call("task_status", { taskId: delegated.taskId })
          .pipe(Effect.withTracer(historyTracer));
        expect(running.structuredContent).toMatchObject({
          taskId: delegated.taskId,
          childThreadId: null,
          remoteChild: delegated.remoteChild,
          status: "running",
          workState: "working",
          summary: null,
          hasPendingQuestion: false,
          pendingApproval: null,
        });
        // A running task there needs its local row, not the parent's run or transfer history.
        expect(historyReads).toEqual([]);

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const task = yield* taskResult(a, delegated.taskId);
        expect(task).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
        // The parent's live run claims the result, as for a child here.
        const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        );
        expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
        // The wake is offered after the result commits, so the result can be seen first.
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);

        const delivery = parentRun?.delegatedCompletion?.delivery;
        if (delivery == null)
          return yield* Effect.die("The exact completion delivery was not captured");
        const digester = yield* Digest.Digest.pipe(Effect.provide(NodeCrypto.layer));
        expect(delivery.taskIds).toEqual([delegated.taskId]);
        const messageReads: Array<string> = [];
        const queryLedger: Array<{
          query: string;
          digest: string;
          parameters: ReadonlyArray<unknown>;
          ancestry: string[];
        }> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (
                typeof query === "string" &&
                /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(SqlStatement.CurrentTransformer, (statement, _sql, _fiber, span) =>
            Effect.gen(function* () {
              const [query, parameters] = statement.compile();
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)) {
                const ancestry: string[] = [];
                let parent = Option.getOrUndefined(span.parent);
                while (parent?._tag === "Span") {
                  ancestry.push(parent.name);
                  parent = Option.getOrUndefined(parent.parent);
                }
                queryLedger.push({
                  query,
                  digest: yield* digester.digestHex(Digest.sha256, new TextEncoder().encode(query)),
                  parameters,
                  ancestry,
                });
              }
              return statement;
            }),
          ),
        );
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "All 412 tests pass on the box.",
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
        });
        // Three thin Shell lookups revalidate the caller; one payload lookup validates this delivery.
        // Reviewed raw-SQL hashes are independent of the builder. The shell hash follows upstream's
        // Shell query at 5a1954c5, including readable run payloads and unseen permission denials.
        const shellDigest = "80cad24a0aba12f06da0c8352dda6901e7e24199cb699521e7e9f5103e66e289";
        const payloadDigest = "d4a13a6526b48adeb6863f36f7d3cb010b032dd94f39902d9b063bc60a03ded8";
        const shellParameters = [
          "/compact",
          "/compact",
          "/compact",
          "/compact",
          "/compact",
          "/compact",
          "/compact",
          parentThreadId,
        ];
        expect(messageReads).toHaveLength(4);
        expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(3);
        expect(queryLedger.map(({ query: _query, ...entry }) => entry)).toEqual([
          {
            digest: shellDigest,
            parameters: shellParameters,
            ancestry: [
              "sql.transaction",
              "OrchestratorV2.getThreadShell",
              "mcp.loadCaller",
              "McpToolAccess.callerOnceActive",
            ],
          },
          {
            digest: shellDigest,
            parameters: shellParameters,
            ancestry: [
              "sql.transaction",
              "OrchestratorV2.getThreadShell",
              "mcp.loadCaller",
              "mcp.readCaller",
              "PeerForwarding.forward",
              "RemoteDelegation.observe",
              "OrchestratorMcpService.readRemoteTask",
              "OrchestratorMcpService.readTask",
              "OrchestratorMcpService.taskStatus",
            ],
          },
          {
            digest: shellDigest,
            parameters: shellParameters,
            ancestry: [
              "sql.transaction",
              "OrchestratorV2.getThreadShell",
              "mcp.loadCaller",
              "mcp.readCaller",
              "PeerForwarding.forward",
              "RemoteDelegation.lastReply",
              "RemoteDelegation.lastReply",
              "RemoteDelegation.observe",
              "OrchestratorMcpService.readRemoteTask",
              "OrchestratorMcpService.readTask",
              "OrchestratorMcpService.taskStatus",
            ],
          },
          {
            // The transport acknowledges after the response is sent, outside the read spans.
            digest: payloadDigest,
            parameters: [
              parentThreadId,
              JSON.stringify([delivery.messageId]),
              JSON.stringify(["user"]),
            ],
            ancestry: [
              "ProjectionStore.readCanonicalProjection",
              "sql.transaction",
              "sql.transaction",
              "LegacyDecision.readThreadRecords",
              "LegacyDecision.getThreadRecords",
              "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
              "orchestrationV2.dispatch.once",
              "orchestrationV2.dispatch.withReceipt",
              "OrchestratorV2.dispatch",
            ],
          },
        ]);
        expect(messageReads).toEqual(queryLedger.map((entry) => entry.query));
        const shellQueries = queryLedger.filter((entry) => entry.digest === shellDigest);
        expect(shellQueries).toHaveLength(3);
        expect(new Set(shellQueries.map((entry) => entry.query)).size).toBe(1);
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["no active parent run"] as const)(
    "preserves remote observation guards with %s",
    (observer) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);

          yield* Ref.set(thread.reply, "Remote result remains available.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(a, delegated.taskId);
          yield* SubscriptionRef.changes(offers).pipe(
            Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
            Stream.runHead,
          );

          const parent = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["runs", "subagents"],
            {
              subagentIds: [delegated.taskId],
            },
          );
          expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          const parentRun = parent.runs.find((run) => run.id === parentRunId);
          if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
          const now = yield* DateTime.now;
          const otherInstanceId = ProviderInstanceId.make("codex-other");
          const observingRun: OrchestrationV2Run =
            observer === "no active parent run"
              ? { ...parentRun, status: "completed", completedAt: now }
              : {
                  id: RunId.make("run:laptop-other-provider"),
                  threadId: parentThreadId,
                  ordinal: parentRun.ordinal + 1,
                  providerInstanceId: otherInstanceId,
                  modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                  providerThreadId: null,
                  userMessageId: MessageId.make("message:laptop-other-provider"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "preparing",
                  requestedAt: now,
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                };
          yield* a.sink.write({
            commandId: CommandId.make("command:change-remote-result-observer"),
            events: [
              {
                id: EventId.make("event:change-remote-result-observer"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: observingRun.id,
                providerInstanceId: observingRun.providerInstanceId,
                occurredAt: now,
                payload: observingRun,
              },
            ],
          });

          const status = yield* a.call("task_status", { taskId: delegated.taskId });
          if (observer === "no active parent run") {
            expect(status.isError).toBe(true);
            expect(status.content).toEqual([
              {
                type: "text",
                text: JSON.stringify({
                  _tag: "OrchestratorMcpFailure",
                  code: "parent_not_active",
                  message: "The calling provider no longer owns an active thread run.",
                }),
              },
            ]);
            const unacknowledged = yield* a.projections.getThreadRecords(
              parentThreadId,
              ["subagents"],
              { subagentIds: [delegated.taskId] },
            );
            expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
            expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
            return;
          }
          expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
          expect(status.structuredContent).toMatchObject({
            status: "completed",
            summary: "Remote result remains available.",
          });
          const acknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            {
              subagentIds: [delegated.taskId],
            },
          );
          expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
            state: "acknowledged",
            observedByRunId: parentRunId,
          });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  const decodeOrchestratorMcpDelegateTaskResult = Schema.decodeUnknownEffect(
    OrchestratorMcpDelegateTaskResult,
  );

  it.effect("a task named only by environment inherits the parent's model, within the link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        // The parent runs with full access; the link allows less.
        yield* linkTo(a.links, b, "auto-accept-edits");
        // An explicit Standard must survive, or a Daybreak default there would replace it.
        const parentModelSelection = {
          ...modelSelection,
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "cyberAccessProgram", value: "standard" },
          ],
        };
        yield* seedParent(a, parentModelSelection);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        // The parent's model and options, and the link's modes rather than the parent's.
        expect(yield* Ref.get(thread.launchedWith)).toEqual({
          modelSelection: parentModelSelection,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        });

        // Asking for more than the link allows is still refused there.
        const broaderInput = {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
          runtimeMode: "full-access",
          clientRequestId: "broader",
        };
        const launchesBeforeRefusal = yield* Ref.get(thread.launchCalls);
        expect(launchesBeforeRefusal).toHaveLength(1);
        const broader = yield* a.call("delegate_task", broaderInput);
        expect(broader.isError, JSON.stringify(broader.content)).toBe(false);
        const refused = yield* decodeOrchestratorMcpDelegateTaskResult(broader.structuredContent);
        expect(refused).toMatchObject({
          status: "failed",
          childThreadId: null,
          summary: "Child runtime mode full-access is broader than parent mode auto-accept-edits.",
        });
        const deniedIntent = yield* a.intents.byTask(refused.taskId);
        expect(deniedIntent).toMatchObject({
          taskId: refused.taskId,
          status: "denied",
          launched: null,
          envelope: { environmentId: box.environmentId, request: { parentThreadId } },
        });
        const failedTask = (yield* a.orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.find((task) => task.id === refused.taskId);
        expect(failedTask).toMatchObject({
          id: refused.taskId,
          threadId: parentThreadId,
          status: "failed",
          childThreadId: null,
          result: "Child runtime mode full-access is broader than parent mode auto-accept-edits.",
        });
        expect(failedTask?.remoteChild).toBeUndefined();
        if (deniedIntent === undefined)
          return yield* Effect.die("Missing definitive refusal intent");
        const deniedCommand = CommandId.make(`${deniedIntent.commandId}:denied`);
        const terminalEvents = Array.from(
          yield* a.sink.readByCommandId({ commandId: deniedCommand }).pipe(Stream.runCollect),
        );
        expect(
          terminalEvents.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === refused.taskId &&
              stored.event.payload.status === "failed",
          ),
        ).toHaveLength(1);
        const replayed = yield* a.call("delegate_task", broaderInput);
        expect(replayed.isError, JSON.stringify(replayed.content)).toBe(false);
        expect(
          yield* decodeOrchestratorMcpDelegateTaskResult(replayed.structuredContent),
        ).toMatchObject({ taskId: refused.taskId, status: "failed", summary: refused.summary });
        expect(
          (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === refused.taskId,
          ),
        ).toEqual(failedTask);
        expect(
          Array.from(
            yield* a.sink.readByCommandId({ commandId: deniedCommand }).pipe(Stream.runCollect),
          ),
        ).toEqual(terminalEvents);
        expect(yield* Ref.get(thread.launchCalls)).toEqual(launchesBeforeRefusal);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each([
    { access: "auto-accept-edits", keepsMode: false },
    { access: "full-access", keepsMode: true },
  ] as const)(
    "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
    ({ access, keepsMode }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, access);
          const effort = { id: "reasoningEffort", value: "high" };
          const mode = { id: "_t3/session-mode", value: "yolo" };
          yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

          const result = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: { environmentId: box.environmentId },
          });
          expect(result.isError, JSON.stringify(result.content)).toBe(false);
          const expectedOptions = keepsMode ? [effort, mode] : [effort];
          expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
            expectedOptions,
          );
          expect(result.structuredContent).toMatchObject({ options: expectedOptions });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "a task naming another driver launches and reports its remote instance and options",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);

          const result = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: {
              environmentId: box.environmentId,
              driverKind: "claudeAgent",
              model: "claude-sonnet-4-6",
              options: { effort: "high" },
            },
          });
          expect(result.isError).toBe(false);
          const options = [{ id: "effort", value: "high" }];
          expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
            instanceId: boxClaude.instanceId,
            model: "claude-sonnet-4-6",
            options,
          });
          const delegated = yield* decodeOrchestratorMcpDelegateTaskResult(
            result.structuredContent,
          );
          expect(delegated).toMatchObject({ providerInstanceId: boxClaude.instanceId, options });
          const status = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(status.structuredContent).toMatchObject({ taskId: delegated.taskId, options });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "a task's boolean options sent as text launch there as booleans; other text fails it there",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const target = {
            environmentId: box.environmentId,
            driverKind: "claudeAgent",
            model: "claude-opus-5-5",
          };

          const sent = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: { ...target, options: { fastMode: "false", ultracode: "true" } },
          });
          expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
          expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual({
            instanceId: boxClaude.instanceId,
            model: "claude-opus-5-5",
            options: [
              { id: "fastMode", value: false },
              { id: "ultracode", value: true },
            ],
          });

          const launches = yield* Ref.get(thread.launchCalls);
          const other = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: { ...target, options: { fastMode: "maybe" } },
            clientRequestId: "boolean-text",
          });
          expect(other.isError, JSON.stringify(other.content)).toBe(false);
          const refused = yield* decodeOrchestratorMcpDelegateTaskResult(other.structuredContent);
          expect(refused).toMatchObject({ status: "failed", childThreadId: null });
          expect(refused.summary).toContain("Option fastMode expects a boolean value.");
          expect(yield* Ref.get(thread.launchCalls)).toEqual(launches);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "refuses mutually exclusive remote worktree options before reserving or launching",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const forwarded: string[] = [];
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            undefined,
            (tool) => forwarded.push(tool),
          );
          yield* linkTo(a.links, b, "auto");
          yield* seedParent(a);

          const result = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: { environmentId: box.environmentId },
            isolation: "worktree",
            workspaceStrategy: { type: "worktree" },
            clientRequestId: "exclusive-worktree-input",
          });
          expect(result.isError).toBe(true);
          const failureText = result.content.find((block) => block.type === "text")?.text;
          expect(JSON.parse(failureText ?? "null")).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
            message: "Pass isolation or workspaceStrategy, not both.",
          });
          expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
          expect(yield* a.intents.pending).toEqual([]);
          expect(
            yield* a.intents.get(
              CommandId.make(
                "command:mcp:provider-session%3Alaptop-parent:remote-delegate:exclusive-worktree-input",
              ),
            ),
          ).toBeUndefined();
          expect(forwarded).toEqual([]);
          expect(yield* Ref.get(thread.launchCalls)).toEqual([]);
          expect(yield* Ref.get(thread.launched)).toBeNull();
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("cancel interrupts the box but a revoked link leaves the next task unresolved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const releaseWait = yield* Deferred.make<void>();
        let holdWait = false;
        const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
          holdWait ? Deferred.await(releaseWait).pipe(Effect.andThen(wait)) : wait,
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const cancelled = yield* delegateToBox(a);
        const cancel = yield* a.call("task_cancel", {
          taskId: cancelled.taskId,
          reason: "Not needed",
        });
        expect(cancel.structuredContent).toEqual({
          taskId: cancelled.taskId,
          status: "cancel_requested",
        });
        // The worker owns the remote send after the cancellation receipt commits.
        yield* stoppedThere(a, cancelled.taskId, null);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

        // Cancelling again, once the result is in, still stops what came after it there.
        const again = yield* a.call("task_cancel", {
          taskId: cancelled.taskId,
          clientRequestId: "cancel-again",
        });
        expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
        yield* stoppedThere(a, cancelled.taskId, 1);
        expect(yield* Ref.get(thread.interrupted)).toBe(2);
        // ...and a retry of that cancel stops nothing new.
        yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
        expect(yield* Ref.get(thread.interrupted)).toBe(2);

        // Revoke before the next wait so the follower sees a real HTTP 401.
        holdWait = true;
        const revoked = yield* a
          .call("delegate_task", {
            task: "Another one.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            clientRequestId: "second",
          })
          .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
        const [session] = yield* b.linkedSessions;
        yield* b.auth.revokeSession(session!.sessionId);
        yield* Deferred.succeed(releaseWait, undefined);
        yield* Queue.take(retries.failed);
        const link = yield* a.links.get(box.environmentId).pipe(Effect.map(Option.getOrThrow));
        expect(link.lastError).toBe(
          "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        );
        const pending = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === revoked.taskId,
        );
        expect(pending?.result).toBeNull();
        expect(pending?.remoteChild?.stoppedThere).toBeUndefined();
        expect(yield* Ref.get(thread.interrupted)).toBe(2);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId: revoked.taskId },
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "each cancel key used before binding sends one Stop when retried after the parent credential is reissued",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const original = yield* issueParentScope();
          const accepted = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Ref.set(
            thread.afterLaunch,
            Deferred.succeed(accepted, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
          const launching = yield* delegateToBox(a, original).pipe(Effect.forkChild);
          yield* Deferred.await(accepted);
          const records = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
          const task = records.subagents.find((candidate) => candidate.driver === "remote")!;
          expect(task.remoteChild).toBeUndefined();
          const cancel = { taskId: task.id, clientRequestId: "original-unbound-cancel" };
          const first = yield* a.call("task_cancel", cancel, original);
          expect(first.structuredContent).toEqual({ taskId: task.id, status: "cancel_requested" });
          const second = { ...cancel, clientRequestId: "new-unbound-cancel" };
          expect((yield* a.call("task_cancel", second, original)).isError).toBe(true);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(launching);
          yield* stoppedThere(a, task.id, null);
          const reissued = yield* issueParentScope();
          expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
          expect((yield* a.call("task_cancel", cancel, reissued)).structuredContent).toEqual(
            first.structuredContent,
          );
          const settled = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
          const binding = settled.subagents.find(
            (candidate) => candidate.id === task.id,
          )?.remoteChild;
          expect(binding?.stoppedThere).toBe(true);
          expect(binding?.stopCount).toBeUndefined();
          expect(yield* Ref.get(thread.interrupted)).toBe(1);
          const retried = yield* a.call("task_cancel", second, reissued);
          expect(retried.isError, JSON.stringify(retried.content)).toBe(false);
          yield* stoppedThere(a, task.id, 1);
          expect((yield* a.call("task_cancel", second, reissued)).structuredContent).toEqual(
            retried.structuredContent,
          );
          expect(yield* Ref.get(thread.interrupted)).toBe(2);
        }),
      ).pipe(Effect.provide(makeParentRegistry)),
  );

  it.effect.each(["current", "legacy"] as const)(
    "a %s bound cancel receipt survives credential reissue",
    (receipt) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const original = yield* issueParentScope();
          const task = yield* delegateToBox(a, original);
          const cancel = { taskId: task.taskId, clientRequestId: "bound:cancel_%25" };
          // Reproduce the old per-credential command ID through the real dispatcher.
          const { registryIssued: _registryIssued, ...legacyScope } = original;
          const first = yield* a.call(
            "task_cancel",
            cancel,
            receipt === "legacy" ? legacyScope : original,
          );
          expect(first.structuredContent).toEqual({
            taskId: task.taskId,
            status: "cancel_requested",
          });
          yield* stoppedThere(a, task.taskId, null);
          const reissued = yield* issueParentScope();
          expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
          expect((yield* a.call("task_cancel", cancel, reissued)).structuredContent).toEqual(
            first.structuredContent,
          );
          const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [task.taskId],
          });
          expect(subagents[0]?.remoteChild?.stoppedThere).toBe(true);
          expect(subagents[0]?.remoteChild?.stopCount).toBeUndefined();
          expect(yield* Ref.get(thread.interrupted)).toBe(1);
          yield* a.call("task_cancel", { ...cancel, clientRequestId: "bound:another" }, reissued);
          yield* stoppedThere(a, task.taskId, 1);
          expect(yield* Ref.get(thread.interrupted)).toBe(2);
        }),
      ).pipe(Effect.provide(makeParentRegistry)),
  );

  it.effect(
    "replaying the original cancel after a newer debt keeps the newer generation owed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.holdFirstStop, true);
          const first = { taskId: delegated.taskId, clientRequestId: "cancel-original" };
          expect((yield* a.call("task_cancel", first)).structuredContent).toMatchObject({
            status: "cancel_requested",
          });
          yield* Deferred.await(thread.stopStarted);
          const later = { taskId: delegated.taskId, clientRequestId: "cancel-later" };
          expect((yield* a.call("task_cancel", later)).structuredContent).toMatchObject({
            status: "cancelled",
          });
          expect((yield* a.call("task_cancel", first)).structuredContent).toMatchObject({
            status: "cancel_requested",
          });
          const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
          expect(
            pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
          ).toMatchObject({ stoppedThere: false, stopCount: 1 });
          yield* Deferred.succeed(thread.releaseStop, undefined);
          yield* stoppedThere(a, delegated.taskId, 1);
          expect(yield* Ref.get(thread.interrupted)).toBe(2);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
          wait.pipe(
            Effect.map((result) =>
              result.timedOut
                ? result
                : {
                    ...result,
                    resultRun: { runId: boxLaterRunId, status: "completed" as const },
                  },
            ),
          ),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Review the diff.",
          role: "review",
          target: { environmentId: box.environmentId },
          clientRequestId: "review-on-box",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const { taskId } = result.structuredContent as { taskId: NodeId };
        // The role reaches the thread there, as it does a child here.
        expect(yield* Ref.get(thread.message)).toBe(
          "Act as the review sub-agent for this task.\n\nReview the diff.",
        );

        // A reply longer than one read, then a later run's reply on the same thread.
        const long = "x".repeat(45_000);
        yield* Ref.set(thread.reply, long);
        yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
        yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toBe(
          `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
        );
        const status = yield* a.call("task_status", { taskId });
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          executedModel: "gpt-5.4-mini",
        });
        // Every wait was for the run the launch started.
        const waits = yield* Ref.get(thread.waitedFor);
        expect(waits.length).toBeGreaterThan(0);
        expect(waits.every((runId) => runId === boxRunId)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("the same key from a re-issued provider session of the thread replays its task", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const first = yield* delegateToBox(a);
        // A provider restart re-issues the thread's credential, and with it the request namespace.
        const reissued = {
          ...parentScope,
          requestNamespace: "provider-session:laptop-parent-2",
          thread: { ...parentScope.thread, providerSessionId: "provider-session:laptop-parent-2" },
        };
        const request = {
          task: "Run the full suite on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "suite-on-box",
        };
        const later = yield* a.call("delegate_task", request, reissued);
        expect(later.isError, JSON.stringify(later.content)).toBe(false);
        const second = later.structuredContent as {
          taskId: NodeId;
          remoteChild: { threadId: ThreadId };
        };
        expect(second.taskId).toBe(first.taskId);
        expect(second.remoteChild.threadId).toBe(first.remoteChild.threadId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
        const changed = yield* a.call(
          "delegate_task",
          { ...request, task: "Delete the suite on the box." },
          reissued,
        );
        expect(changed.isError).toBe(true);
        expect(JSON.stringify(changed.content)).toContain("invalid_request");
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  // B3: the thread's key finds its intent before any link, peer or parent-run check.
  it.effect(
    "B3: a re-issued same-key delegate replays its task with the link gone and no active run",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);

          const original = yield* issueParentScope();
          const first = yield* delegateToBox(a, original);
          const firstIntent = yield* a.intents.byTask(first.taskId);
          const launches = (yield* Ref.get(thread.launchCalls)).length;
          // The link is removed, so nothing can reach the box, and the parent's run ends.
          yield* a.links.unlink(box.environmentId);
          const now = yield* DateTime.now;
          const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
          yield* a.sink.write({
            commandId: CommandId.make("command:seed:laptop-parent-ended-b3"),
            events: [
              {
                id: EventId.make("event:seed-run-ended-b3:laptop-parent"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                nodeId: parentRootNode,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
          const reissued = yield* issueParentScope();
          expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
          // The MCP tool refuses a caller with no active run before delegation, so the runtime
          // is called directly: an agent's own background work can still hold its credential.
          const later = yield* a.remote.delegate(reissued, {
            task: "Run the full suite on the box.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            mode: "async",
            clientRequestId: "suite-on-box",
          });
          expect(later.taskId).toBe(first.taskId);
          expect(firstIntent?.commandId).toBe(
            `command:mcp:${encodeURIComponent(`thread:${parentThreadId}`)}:remote-delegate:suite-on-box`,
          );
          expect(yield* Ref.get(thread.launchCalls)).toHaveLength(launches);
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(1);
        }),
      ).pipe(Effect.provide(makeParentRegistry)),
  );

  it.effect("replays a direct linked send after its delegated child completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const child = yield* delegateToBox(a);
        const attachedScope = { ...parentScope, registryIssued: true } as const;
        const request = {
          environmentId: box.environmentId,
          threadId: child.remoteChild.threadId,
          message: "Include the smoke test.",
          clientRequestId: "send-before-child-completes",
        };
        const first = yield* a.call("t3_thread_send", request, attachedScope);
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        expect(yield* Ref.get(thread.sent)).toHaveLength(1);
        yield* Ref.set(thread.reply, "Original task complete.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, child.taskId)).toMatchObject({ status: "completed" });

        const retry = yield* a.call("t3_thread_send", request, attachedScope);
        expect(retry.isError, JSON.stringify(retry.content)).toBe(false);
        expect({
          deliveries: (yield* Ref.get(thread.sent)).length,
          tasks: (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.length,
        }).toEqual({ deliveries: 1, tasks: 1 });
        expect(retry.structuredContent).toEqual(first.structuredContent);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  // B3: the thread's key finds its intent before any link, peer or parent-run check.
  it.effect(
    "B3: a re-issued same-key delegate replays its task with the link gone and no active run",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);

          const original = yield* issueParentScope();
          const first = yield* delegateToBox(a, original);
          const firstIntent = yield* a.intents.byTask(first.taskId);
          const launches = (yield* Ref.get(thread.launchCalls)).length;
          // The link is removed, so nothing can reach the box, and the parent's run ends.
          yield* a.links.unlink(box.environmentId);
          const now = yield* DateTime.now;
          const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
          yield* a.sink.write({
            commandId: CommandId.make("command:seed:laptop-parent-ended-b3"),
            events: [
              {
                id: EventId.make("event:seed-run-ended-b3:laptop-parent"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                nodeId: parentRootNode,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
          const reissued = yield* issueParentScope();
          expect(reissued.requestNamespace).not.toBe(original.requestNamespace);
          // The MCP tool refuses a caller with no active run before delegation, so the runtime
          // is called directly: an agent's own background work can still hold its credential.
          const later = yield* a.remote.delegate(reissued, {
            task: "Run the full suite on the box.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            mode: "async",
            clientRequestId: "suite-on-box",
          });
          expect(later.taskId).toBe(first.taskId);
          expect(firstIntent?.commandId).toBe(
            `command:mcp:${encodeURIComponent(`thread:${parentThreadId}`)}:remote-delegate:suite-on-box`,
          );
          expect(yield* Ref.get(thread.launchCalls)).toHaveLength(launches);
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(1);
        }),
      ).pipe(Effect.provide(makeParentRegistry)),
  );

  it.effect("replays a direct linked send after its delegated child completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const child = yield* delegateToBox(a);
        const attachedScope = { ...parentScope, registryIssued: true } as const;
        const request = {
          environmentId: box.environmentId,
          threadId: child.remoteChild.threadId,
          message: "Include the smoke test.",
          clientRequestId: "send-before-child-completes",
        };
        const first = yield* a.call("t3_thread_send", request, attachedScope);
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        expect(yield* Ref.get(thread.sent)).toHaveLength(1);
        yield* Ref.set(thread.reply, "Original task complete.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, child.taskId)).toMatchObject({ status: "completed" });

        const retry = yield* a.call("t3_thread_send", request, attachedScope);
        expect(retry.isError, JSON.stringify(retry.content)).toBe(false);
        expect({
          deliveries: (yield* Ref.get(thread.sent)).length,
          tasks: (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.length,
        }).toEqual({ deliveries: 1, tasks: 1 });
        expect(retry.structuredContent).toEqual(first.structuredContent);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["Working before the provider failed."])(
    "reports the failed remote run's error instead of its earlier reply (%s)",
    (reply) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, reply);
          const error = "Provider failed: authentication expired on the destination.";
          yield* Ref.set(thread.error, error);
          yield* Ref.set(thread.status, "failed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "failed",
            result: error,
          });
          const status = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(status.structuredContent).toMatchObject({
            status: "failed",
            summary: error,
            latestTerminalStatus: "failed",
            latestTerminalSummary: null,
          });
          const offered = yield* SubscriptionRef.changes(offers).pipe(
            Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
            Stream.runHead,
          );
          expect(Option.isSome(offered)).toBe(true);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each([
    "terminal",
    "long",
    "later-run",
    "sparse",
    "growing",
    "shrinking",
    "cancel",
    "run-outside-read-window",
    "cancelled",
    "interrupted",
  ] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureOlderBoxReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const result =
            scenario === "long"
              ? `Complete ${"detail ".repeat(12_000)}end.`
              : "Authoritative result.";
          const middle = scenario === "later-run" || scenario === "shrinking";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "History",
              type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            {
              id: TurnItemId.make("selected"),
              runId: boxRunId,
              text: result,
              type: "assistant_message",
            },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          if (scenario === "growing") {
            yield* Ref.set(
              thread.beforeTail,
              Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
            );
          }
          if (scenario === "shrinking") {
            yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
          }
          if (scenario === "cancel") {
            yield* Ref.set(
              thread.beforeTail,
              Effect.gen(function* () {
                yield* Deferred.succeed(thread.readStarted, undefined);
                yield* Deferred.await(thread.releaseRead);
              }),
            );
          }
          if (scenario === "run-outside-read-window") yield* Ref.set(thread.omitRunFromReads, true);
          const delegated = yield* delegateToBox(a);
          const status =
            scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
          const modelNote = scenario === "terminal" || scenario === "long";
          if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
          yield* Ref.set(thread.status, status);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:tail-probe"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status,
              result: modelNote
                ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
                : result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // The thread's final page starts at its canonical 100-item boundary.
          const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
          // Starts after the prompt, a cursor every peer accepts.
          expect(pages.at(0)?.afterPosition).toBe(0);
          expect(
            pages.every(
              (read) =>
                read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
            ),
          ).toBe(true);
          if (scenario === "cancelled" || scenario === "interrupted") {
            // A run that did not complete keeps the established scan, without the probe.
            expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
            const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
            expect(forwards.length).toBeGreaterThan(0);
            expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          } else {
            expect(pages.at(1)?.afterPosition).toBe(tailPosition);
            const rest = pages.slice(2);
            if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
              // An inconclusive tail falls back to scanning from where the first page ended.
              expect(rest.length).toBeGreaterThan(0);
              const resumed = rest.map((read) => read.afterPosition ?? -1);
              expect(resumed[0]).toBeLessThan(tailPosition);
              expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
            } else {
              // A terminal page holding the run's last reply ends the read there.
              expect(rest).toHaveLength(0);
            }
          }
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
          if (scenario === "long")
            expect(refills.map((read) => read.textOffset)).toEqual([
              20_000, 40_000, 60_000, 80_000,
            ]);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
  );

  it.effect.each([false, true])(
    "a parent stopped during final-text read keeps its result and retries a stop defect (%s)",
    (defect) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          let stopAttempts = 0;
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              afterScopedStop: Effect.suspend(() => {
                stopAttempts++;
                return defect && stopAttempts === 1
                  ? Effect.die("synthetic defect after remote stop")
                  : Effect.void;
              }),
            },
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);

          // The task's run ends there, and while the follower reads its reply,
          // the parent here is stopped: more work may follow that run there.
          yield* Ref.set(thread.holdRead, true);
          yield* Ref.set(thread.reply, "Done there.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-mid-read"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);

          // The Stop's result stands, and the thread there is still stopped.
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          expect(yield* stoppedThere(a, delegated.taskId, null)).toMatchObject({
            status: "interrupted",
          });
          expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
          expect(stopAttempts).toBe(defect ? 2 : 1);
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.timeout(Duration.seconds(8)),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect("a Stop refused by lowered parent modes retains the original remote debt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const stopRefused = yield* Deferred.make<OrchestratorMcpFailure>();
        const a = yield* makeLaptop(database, offers, undefined, (error) =>
          Deferred.succeed(stopRefused, error).pipe(Effect.asVoid),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        // The parent is lowered below the full-access thread there, then stopped.
        yield* a.orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("command:lower:laptop-parent"),
          threadId: parentThreadId,
          runtimeMode: "approval-required",
        });
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-lowered"),
        });

        const refusal = yield* Deferred.await(stopRefused);
        expect(refusal.code).toBe("runtime_mode_escalation_denied");
        expect(refusal.message).toMatch(/\bfull-access\b.*approval-required/);
        const pending = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        );
        expect(pending).toMatchObject({
          id: delegated.taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          status: "interrupted",
          result: "Stopped with its parent.",
          remoteChild: { ...delegated.remoteChild, runId: boxRunId },
        });
        expect(pending?.remoteChild?.stoppedThere).not.toBe(true);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId: delegated.taskId },
        ]);
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        expect(yield* Ref.get(thread.interrupted)).toBe(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  /** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
  const steppedRetries = Effect.gen(function* () {
    const failed = yield* Queue.unbounded<void>();
    const retry = yield* Queue.unbounded<void>();
    const schedule = Schedule.forever.pipe(
      Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
    );
    return { failed, retry, schedule };
  });

  it.effect("ambiguous link failures keep following the original run without issuing Stop", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const failures = [
          new OrchestratorMcpFailure({ code: "capability_denied", message: "HTTP 401" }),
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "HTTP 404" }),
        ];
        const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) => {
          const failure = failures.shift();
          return failure === undefined ? wait : Effect.fail(failure);
        }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        for (let i = 0; i < 2; i++) {
          yield* Queue.take(retries.failed);
          const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0];
          expect(task?.result).toBeNull();
          expect(task?.remoteChild?.stoppedThere).toBeUndefined();
          yield* Queue.offer(retries.retry, undefined);
        }
        yield* Ref.set(thread.reply, "Recovered.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Recovered.",
        });
        expect(yield* Ref.get(thread.stops)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("backs off when a wait returns immediately without progress", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const repeated = yield* Deferred.make<void>();
        let waits = 0;
        const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
          ++waits === 1 ? wait : Deferred.succeed(repeated, undefined).pipe(Effect.andThen(wait)),
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Deferred.succeed(thread.finished, undefined);
        const delegated = yield* delegateToBox(a);
        expect(
          yield* Effect.raceFirst(
            Queue.take(retries.failed).pipe(Effect.as("backoff")),
            Deferred.await(repeated).pipe(Effect.as("immediate")),
          ),
        ).toBe("backoff");
        yield* Ref.set(thread.reply, "Recovered.");
        yield* Ref.set(thread.status, "completed");
        yield* Queue.offer(retries.retry, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Recovered.",
        });
        expect(waits).toBe(2);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  const parkingProbe = Effect.gen(function* () {
    const retries = yield* steppedRetries;
    const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    return {
      schedule: retries.schedule,
      beforeFollow: Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
        Effect.asVoid,
      ),
      outcome: Deferred.await(follower).pipe(
        Effect.flatMap(Fiber.await),
        Effect.map((exit) => (exit._tag === "Success" ? "parked" : "failed")),
        Effect.raceFirst(Queue.take(retries.failed).pipe(Effect.as("retry"))),
      ),
    };
  });

  it.effect.each(["run", "binding"] as const)(
    "startup parks an old task without its original %s and leaves it open",
    (missing) =>
      Effect.scoped(
        Effect.gen(function* () {
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const probe = yield* parkingProbe;
          let waits = 0;
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            (wait) => {
              waits++;
              return wait;
            },
            undefined,
            undefined,
            { beforeFollow: probe.beforeFollow },
          ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, probe.schedule));
          yield* seedParent(a);
          yield* a.orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("command:old-remote-task"),
            parentThreadId,
            parentRunId,
            parentNodeId: parentRootNode,
            task: "Old remote task",
            driver: ProviderDriverKind.make("remote"),
            modelSelection,
            remoteChild: {
              environmentId: box.environmentId,
              threadId: ThreadId.make("thread:old-remote-task"),
              label: "Box",
              ...(missing === "run" ? {} : { runId: boxRunId }),
            },
            completionWake: "always",
          });
          yield* a.remote.start();
          expect(yield* probe.outcome).toBe("parked");
          expect(waits).toBe(0);
          const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0];
          expect(task?.result).toBeNull();
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
            { parentThreadId, taskId: task?.id },
          ]);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["missing link", "replacement link", "missing target"] as const)(
    "parks Stop debt for a %s and recovers it on restart with the original binding",
    (absence) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const original = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          const delegated = yield* Effect.scoped(
            Effect.gen(function* () {
              const before = yield* makeLaptop(
                database,
                offers,
                original,
                undefined,
                undefined,
                () => Effect.never,
              );
              yield* linkTo(before.links, b, "full-access");
              yield* seedParent(before);
              const task = yield* delegateToBox(before);
              yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
              yield* before.call("task_cancel", { taskId: task.taskId });
              expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
              return task;
            }),
          );
          yield* Ref.set(b.descriptor, box);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const probe = yield* parkingProbe;
              const calls: string[] = [];
              const missingTarget = absence === "missing target";
              yield* Ref.set(thread.gone, missingTarget);
              const parked = yield* makeLaptop(
                database,
                offers,
                missingTarget ? original : undefined,
                undefined,
                undefined,
                undefined,
                (name) => calls.push(name),
                undefined,
                { beforeFollow: probe.beforeFollow },
              ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, probe.schedule));
              if (absence === "replacement link") yield* linkTo(parked.links, b, "full-access");
              yield* parked.remote.start();
              expect(yield* probe.outcome).toBe("parked");
              expect(calls).toEqual(
                missingTarget ? ["orchestrator_capabilities", "t3_delegated_task_stop"] : [],
              );
              expect(yield* parked.projections.getOpenRemoteDelegatedTasks).toEqual([
                { parentThreadId, taskId: delegated.taskId },
              ]);
            }),
          );
          expect(yield* Ref.get(thread.stops)).toEqual([]);
          yield* Ref.set(thread.gone, false);
          const after = yield* makeLaptop(database, offers, original);
          yield* after.remote.start();
          expect(yield* stoppedThere(after, delegated.taskId, null)).toMatchObject({
            status: "cancelled",
          });
          expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        // The defect carries internal detail that the task's result must not.
        const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
          Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
        );
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { beforeFollow },
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* delegateToBox(a);
        const task = yield* taskResult(a, delegated.taskId);
        expect(yield* Ref.get(attempts)).toBe(3);
        expect(task?.status).toBe("failed");
        expect(task?.result).toContain(delegated.remoteChild.threadId);
        expect(task?.result).not.toContain("defect-detail-4f1c9e");
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["a still-running wait", "a failed attempt"] as const)(
    "defects separated by %s do not add up to giving up",
    (between) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retries = yield* steppedRetries;
          const attempts = yield* Ref.make(0);
          const defect = Effect.die(new Error("A follow attempt hit a bug."));
          const script = [
            defect,
            between === "a still-running wait"
              ? Effect.void
              : Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
                ),
            defect,
            between === "a still-running wait"
              ? Effect.void
              : Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
                ),
            defect,
          ];
          // Past the script, the run there has ended, so the next attempt completes the task.
          const beforeFollow = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
            Effect.flatMap(
              (count) =>
                script[count] ??
                Ref.set(thread.reply, "All green.").pipe(
                  Effect.andThen(Ref.set(thread.status, "completed")),
                ),
            ),
          );
          // Each wait there answers at once that its run is still running.
          yield* Deferred.succeed(thread.finished, undefined);
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { beforeFollow },
          ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          yield* Queue.take(retries.failed).pipe(
            Effect.andThen(Queue.offer(retries.retry, undefined)),
            Effect.forever,
            Effect.forkScoped,
          );

          const delegated = yield* delegateToBox(a);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "completed",
            result: "All green.",
          });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  /** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
  const stoppedThere = (
    laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
    taskId: NodeId,
    // `null` for a cancel's stop, which carries no count.
    stopCount: number | null = 1,
  ) =>
    laptopEnv.orchestrator
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.remoteChild?.stoppedThere === true &&
            stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
        ),
        Stream.runHead,
        Effect.map((stored) =>
          Option.isSome(stored) && stored.value.event.type === "subagent.updated"
            ? stored.value.event.payload
            : undefined,
        ),
      );

  it.effect("a follower that keeps hitting defects leaves a stop it owes owed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        // Follow attempts hit a defect only once the task has its result.
        const broken = yield* Ref.make(false);
        const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const beforeFollow = Ref.get(broken).pipe(
          Effect.flatMap((isBroken) =>
            isBroken
              ? Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
                  Effect.andThen(Effect.die(new Error("A follow attempt hit a bug."))),
                )
              : Effect.void,
          ),
        );
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { beforeFollow },
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* Ref.set(broken, true);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        // The Stop owes one stop there, which every attempt to send fails on.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-defective-follower"),
        });
        const owedAgain = a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === delegated.taskId &&
                (stored.event.payload.remoteChild?.stopCount ?? 0) > 1,
            ),
            Stream.runHead,
            Effect.flatMap((owed) =>
              Option.isSome(owed) ? Effect.succeed("owed another stop" as const) : Effect.never,
            ),
          );
        const ended = yield* Deferred.await(follower).pipe(
          Effect.flatMap(Fiber.await),
          Effect.as("follower ended" as const),
          Effect.raceFirst(owedAgain),
        );
        expect(ended).toBe("follower ended");
        const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(subagents[0]).toMatchObject({
          status: "completed",
          result: "All green.",
          remoteChild: { stoppedThere: false, stopCount: 1 },
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "the periodic scan binds and follows an accepted SEND after the bind transaction rolls back",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const sql = Context.get(database, SqlClient.SqlClient);
          const a = yield* makeLaptop(database, offers);
          yield* a.remote.start();
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "All green.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(a, delegated.taskId);

          yield* sql`CREATE TEMP TRIGGER fail_follow_up_bind BEFORE UPDATE OF status
        ON jones_remote_delegation_intents WHEN NEW.status = 'recorded'
        AND json_extract(NEW.envelope_json, '$.kind') = 'remote-followup/v1'
        BEGIN SELECT RAISE(ABORT, 'Synthetic follow-up bind failure'); END`;
          const sent = yield* a.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            message: "Now run the slow suite too.",
            clientRequestId: "slow-suite-follow-up",
          });
          expect(sent.isError).toBe(true);
          const [pending] = yield* sql<{ task_id: NodeId; run_id: RunId; status: string }>`
        SELECT task_id, json_extract(launched_json, '$.runId') AS run_id, status
        FROM jones_remote_delegation_intents
        WHERE json_extract(envelope_json, '$.kind') = 'remote-followup/v1'`;
          expect(pending).toMatchObject({ status: "pending", run_id: boxLaterRunId });
          const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [pending!.task_id],
          });
          expect(subagents[0]?.remoteChild).toBeUndefined();
          yield* sql`DROP TRIGGER fail_follow_up_bind`;

          yield* Ref.set(thread.laterReply, "The slow suite passes too.");
          yield* Deferred.succeed(thread.laterFinished, undefined);
          yield* TestClock.adjust(120_000);
          expect(yield* taskResult(a, pending!.task_id)).toMatchObject({
            status: "completed",
            result: "The slow suite passes too.",
            remoteChild: { runId: pending!.run_id },
          });
          expect(yield* Ref.get(thread.sent)).toHaveLength(1);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });

        // The parent sends the thread there a follow-up, which starts a run there as a new task.
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          clientRequestId: "slow-suite-follow-up",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
        // The caller's retry with its same key is that follow-up again: nothing is sent there twice.
        const retried = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
          clientRequestId: "slow-suite-follow-up",
        });
        expect(retried.isError, JSON.stringify(retried.content)).toBe(false);
        expect(retried.structuredContent).toMatchObject({ taskId: followUpId });
        expect(yield* Ref.get(thread.sent)).toEqual([
          "**T3M** · From Laptop parent (remote environment `environment-laptop`, thread `thread:laptop-parent`; via linked client T3 Code · Laptop) · Sent: 12/31 19:00:00\n\nNow run the slow suite too.",
        ]);
        expect(yield* Ref.get(thread.interrupted)).toBe(0);

        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-after-result"),
        });
        // The thread there is stopped as Stop does, for each task, and the first keeps its result.
        const task = yield* stoppedThere(a, delegated.taskId);
        expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
        expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
          "delegated-tasks",
          "delegated-tasks",
          "thread.stop",
          "thread.stop",
        ]);
        expect(task).toMatchObject({ status: "completed", result: "All green." });
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

        // A second Stop owes a second stop there, not a replay of the first.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-again"),
        });
        expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
        expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
        expect(yield* Ref.get(thread.interrupted)).toBe(4);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each([
    { order: "sent", queuedFirst: false },
    // Concurrent sends may be recorded here in the opposite order they run there.
    { order: "recorded out of order", queuedFirst: true },
  ])(
    "a follow-up there ends with its own reply, not one queued behind it ($order)",
    ({ queuedFirst }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* a.remote.start();
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "All green.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(a, delegated.taskId);

          const sendFollowUp = a.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            message: "Now run the slow suite too.",
            clientRequestId: "slow-suite-follow-up",
          });
          const sendQueued = a.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            message: "Then the flaky suite.",
            clientRequestId: "flaky-suite-follow-up",
            mode: "queue",
          });
          const [first, second] = queuedFirst
            ? [sendQueued, sendFollowUp]
            : [sendFollowUp, sendQueued];
          const firstSent = yield* first;
          yield* TestClock.adjust("1 second");
          const secondSent = yield* second;
          const [followUp, queued] = queuedFirst
            ? [secondSent, firstSent]
            : [firstSent, secondSent];
          const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;
          expect((queued.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

          // The thread there settles on the queued run, after the follow-up's own run ended.
          yield* Ref.set(thread.laterReply, "The slow suite passes too.");
          yield* Ref.set(thread.queuedReply, "The flaky suite passes.");
          yield* Deferred.succeed(thread.laterFinished, undefined);
          expect(yield* taskResult(a, followUpId)).toMatchObject({
            status: "completed",
            result: "The slow suite passes too.",
          });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a linked follow-up waits for its own nested completion wake", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Initial task complete.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const followUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Start a nested review and return the findings.",
          clientRequestId: "nested-review-follow-up",
        });
        const { taskId } = followUp.structuredContent as { taskId: NodeId };
        yield* Ref.set(thread.nested, true);
        yield* Ref.set(thread.laterReply, "The review is in progress.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const first = yield* Effect.raceFirst(
          Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
          taskResult(a, taskId).pipe(Effect.as("completed here" as const)),
        );
        expect(first).toBe("waiting there");
        yield* Ref.set(thread.queuedReply, "The nested review found one issue.");
        yield* Deferred.succeed(thread.nestedSettled, undefined);
        expect(yield* taskResult(a, taskId)).toMatchObject({
          status: "completed",
          result: "The nested review found one issue.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each([
    {
      restarted: "follow-up",
      of: boxLaterRunId,
      laterReply: "Running the slow suite…",
      restartReply: "The slow suite passes too.",
      queuedReply: "The flaky suite passes.",
    },
    {
      restarted: "queued",
      of: boxQueuedRunId,
      laterReply: "The slow suite passes too.",
      restartReply: "The flaky suite passes.",
      queuedReply: "Running the flaky suite…",
    },
  ])(
    "a follow-up there ends with its own reply when the $restarted run is restarted",
    ({ of, laterReply, restartReply, queuedReply }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* a.remote.start();
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "All green.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(a, delegated.taskId);

          const followUp = yield* a.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            message: "Now run the slow suite too.",
            clientRequestId: "slow-suite-follow-up",
          });
          yield* a.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            message: "Then the flaky suite.",
            clientRequestId: "flaky-suite-follow-up",
            mode: "queue",
          });
          const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;

          // The thread there settles on the queued run, after one of the two was restarted.
          yield* Ref.set(thread.laterReply, laterReply);
          yield* Ref.set(thread.queuedReply, queuedReply);
          yield* Ref.set(thread.restart, { of, reply: restartReply });
          yield* Deferred.succeed(thread.laterFinished, undefined);
          expect(yield* taskResult(a, followUpId)).toMatchObject({
            status: "completed",
            result: "The slow suite passes too.",
          });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a delayed Stop acknowledgement leaves a newer Stop owed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        yield* Ref.set(thread.holdFirstStop, true);
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:delayed-first"),
        });
        yield* Deferred.await(thread.stopStarted);
        // Work starts after the first Stop landed there, but before its acknowledgement returns.
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Run another check.",
          clientRequestId: "another-check-follow-up",
        });
        const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:delayed-second"),
        });
        const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        expect(
          pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
        ).toMatchObject({ stoppedThere: false, stopCount: 2 });
        yield* Deferred.succeed(thread.releaseStop, undefined);
        expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({
          status: "completed",
          result: "All green.",
        });
        // The follow-up the work became is stopped there too, as its own task.
        expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
        expect(yield* Ref.get(thread.interrupted)).toBe(3);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a Stop on a task that has its result reaches there after a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        // The laptop records the Stop, then goes away before its follower sends it.
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            const task = yield* delegateToBox(before);
            yield* Ref.set(thread.status, "completed");
            yield* Deferred.succeed(thread.finished, undefined);
            yield* taskResult(before, task.taskId);
            // The follower may send Stop immediately. Keep it owed until the next laptop starts.
            yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
            yield* before.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:laptop-parent-before-restart"),
            });
            return task;
          }),
        );
        expect(yield* Ref.get(thread.interrupted)).toBe(0);

        yield* Ref.set(b.descriptor, box);
        const after = yield* makeLaptop(database, offers, linking);
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId: delegated.taskId },
        ]);
        yield* after.remote.start();
        expect(yield* stoppedThere(after, delegated.taskId)).toMatchObject({ status: "completed" });
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("cancel during a runless launch park reaches the original remote run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const parking = yield* Deferred.make<void>();
        const finishPark = yield* Deferred.make<void>();
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            onReconciliationHold: Deferred.succeed(parking, undefined).pipe(
              Effect.andThen(Deferred.await(finishPark)),
            ),
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.runless, true);
        const launch = yield* delegateToBox(a).pipe(Effect.forkChild);
        yield* Deferred.await(parking);
        const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
        const [task] = subagents;
        expect(task?.remoteChild).toBeUndefined();
        yield* Ref.set(thread.runless, false);
        const cancel = yield* a.call("task_cancel", { taskId: task!.id });
        expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
        yield* Deferred.succeed(finishPark, undefined);
        yield* Fiber.join(launch);
        yield* stoppedThere(a, task!.id, null);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(yield* Ref.get(thread.launchCalls)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["original", "latest", "ambiguous", "replacement"] as const)(
    "a runless remote launch reconciles only with original run evidence (%s)",
    (evidence) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const recoveryLookupStarted = yield* Deferred.make<void>();
          const releaseRecoveryLookup = yield* Deferred.make<void>();
          const recoveryOutcome = yield* Deferred.make<"parked" | "bound">();
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              beforeLaunchLookup: Deferred.succeed(recoveryLookupStarted, undefined).pipe(
                Effect.flatMap((first) =>
                  first ? Deferred.await(releaseRecoveryLookup) : Effect.void,
                ),
              ),
              onReconciliationHold: Effect.gen(function* () {
                if (yield* Deferred.isDone(recoveryLookupStarted)) {
                  yield* Deferred.succeed(recoveryOutcome, "parked");
                }
              }),
              beforeFollow: Deferred.succeed(recoveryOutcome, "bound").pipe(Effect.asVoid),
            },
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          // As a task recorded before its run was kept, whose thread there is idle.
          yield* Ref.set(thread.runless, true);
          yield* Ref.set(thread.reply, "Done before it was followed.");

          const delegated = yield* delegateToBox(a);
          // Recovery owns the first receiver lookup. Hold it while the test sets up evidence
          // and checks that the caller's lookup leaves the pending intent unchanged.
          yield* Deferred.await(recoveryLookupStarted);
          const originalTask = (yield* a.orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === delegated.taskId);
          expect(originalTask).toMatchObject({
            id: delegated.taskId,
            threadId: parentThreadId,
            status: "waiting",
            result: null,
          });
          expect(originalTask?.remoteChild).toBeUndefined();
          expect(originalTask?.completionDelivery).toBeUndefined();
          const originalIntent = yield* a.intents.byTask(delegated.taskId);
          if (originalIntent === undefined || originalIntent.launched === null)
            return yield* Effect.die("The original runless launch response was not retained");
          expect(originalIntent).toMatchObject({
            commandId: "command:mcp:provider-session%3Alaptop-parent:remote-delegate:suite-on-box",
            taskId: delegated.taskId,
            status: "pending",
            launchStarted: true,
            envelope: {
              environmentId: box.environmentId,
              request: { parentThreadId },
              launch: { clientRequestId: "delegate:thread:laptop-parent:suite-on-box" },
            },
            launched: { threadId: yield* Ref.get(thread.launched), runId: null },
          });
          const lookup = yield* a.call("t3_delegate_task_lookup", {
            clientRequestId: "suite-on-box",
            environmentId: box.environmentId,
          });
          expect(lookup.structuredContent).toEqual({
            outcome: "confirmed",
            localTask: { taskId: delegated.taskId, terminalStatus: null },
            receiverThreadId: originalIntent.launched.threadId,
            receiverRunId: null,
            stopDuty: "none",
          });
          expect(
            (yield* a.call("task_status", { taskId: delegated.taskId })).structuredContent,
          ).toMatchObject({
            hasPendingQuestion: false,
            waitReason: { kind: "reconciliation", environmentId: box.environmentId },
          });
          const originalCalls = yield* Ref.get(thread.launchCalls);
          expect(originalCalls).toHaveLength(1);
          if (evidence === "latest") {
            yield* Ref.set(thread.launchLookupEvidence, "shell");
            const now = yield* DateTime.now;
            yield* Ref.set(thread.laterRun, {
              id: boxLaterRunId,
              threadId: originalIntent.launched.threadId,
              ordinal: 2,
              status: "completed",
              modelSelection,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
            } as OrchestrationV2Run);
            yield* Ref.set(thread.laterReply, "Unrelated latest reply.");
          } else {
            yield* Ref.set(thread.runless, false);
            if (evidence === "ambiguous") yield* Ref.set(thread.launchLookupEvidence, "ambiguous");
            if (evidence === "replacement") {
              yield* a.links.unlink(box.environmentId);
              yield* linkTo(a.links, b, "full-access");
            }
          }
          if (evidence === "original") {
            const proof = yield* a.call("t3_delegate_task_lookup", {
              clientRequestId: "suite-on-box",
              environmentId: box.environmentId,
            });
            expect(proof.structuredContent).toMatchObject({ receiverRunId: boxRunId });
            expect(yield* a.intents.byTask(delegated.taskId)).toEqual(originalIntent);
            yield* Ref.set(thread.status, "completed");
            yield* Deferred.succeed(thread.finished, undefined);
          }
          yield* Deferred.succeed(releaseRecoveryLookup, undefined);
          const replayed = yield* delegateToBox(a);
          expect(replayed.taskId).toBe(delegated.taskId);
          expect(yield* Deferred.await(recoveryOutcome)).toBe(
            evidence === "original" ? "bound" : "parked",
          );
          if (evidence === "original") {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "completed",
              result: "Done before it was followed.",
              remoteChild: { runId: boxRunId },
            });
            expect(yield* a.intents.byTask(delegated.taskId)).toMatchObject({
              status: "recorded",
              launched: { runId: boxRunId },
            });
            const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
            expect(tasks).toHaveLength(1);
            const sql = Context.get(database, SqlClient.SqlClient);
            expect(
              yield* sql`SELECT command_type, COUNT(*) AS count
            FROM orchestration_command_receipts WHERE aggregate_id = ${parentThreadId}
            AND command_type IN ('delegated_task.remote.bind', 'delegated_task.remote.complete')
            GROUP BY command_type ORDER BY command_type`,
            ).toEqual([
              { command_type: "delegated_task.remote.bind", count: 1 },
              { command_type: "delegated_task.remote.complete", count: 1 },
            ]);
            expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
            expect(yield* Ref.get(thread.launchCalls)).toEqual(originalCalls);
            return;
          }
          const noticeCommand = CommandId.make(`${originalIntent.commandId}:reconciliation-notice`);
          const notice = yield* a.orchestrator
            .streamStoredEventsFrom({ threadId: parentThreadId, afterSequence: 0 })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.commandId === noticeCommand && stored.event.type === "message.updated",
              ),
              Stream.runHead,
            );
          expect(Option.isSome(notice)).toBe(true);
          const parked = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
          expect(parked).toHaveLength(1);
          expect(parked[0]).toMatchObject({
            id: delegated.taskId,
            threadId: parentThreadId,
            status: "waiting",
            result: null,
          });
          expect(parked[0]?.remoteChild).toBeUndefined();
          expect(parked[0]?.completionDelivery).toBeUndefined();
          expect(yield* a.intents.byTask(delegated.taskId)).toEqual(originalIntent);
          expect(yield* Ref.get(thread.launchCalls)).toEqual(originalCalls);
          expect(yield* Ref.get(thread.launched)).toBe(originalIntent.launched.threadId);
          expect(yield* Ref.get(thread.waitedFor)).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a receipt that arrives after the parent settled closes its wait without a wake", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.runless, true);
        yield* Ref.set(thread.reply, "Done while nobody was matched to it.");
        const { taskId } = yield* delegateToBox(a);
        const now = yield* DateTime.now;
        // The parent's own run ends, and so does the one its "on hold" notice queued.
        const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
        yield* a.sink.write({
          commandId: CommandId.make("command:seed:laptop-parent-ended-unmatched"),
          events: runs.map((run) => ({
            id: EventId.make(`event:seed-run-ended-unmatched:${run.id}`),
            type: "run.updated" as const,
            threadId: parentThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed" as const, completedAt: now },
          })),
        });
        yield* a.orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("command:settle:laptop-parent"),
          threadId: parentThreadId,
        });
        const { settledAt } = (yield* a.orchestrator.getThreadProjection(parentThreadId)).thread;
        expect(settledAt).not.toBeNull();

        yield* Ref.set(thread.runless, false);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* a.remote.start();
        expect(yield* taskResult(a, taskId)).toMatchObject({
          status: "completed",
          result: "Done while nobody was matched to it.",
          remoteChild: { runId: boxRunId },
          completionDelivery: { state: "disposed" },
        });
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(parent.thread.settledAt).toEqual(settledAt);
        expect(yield* SubscriptionRef.get(offers)).toEqual([]);
        expect(yield* Ref.get(thread.launchCalls)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a local task runs in this thread's project", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run it here.",
          target: { projectId: "project:elsewhere" },
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("invalid_request");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "refuses unsolicited remote supervision before side effects and keeps the key reusable",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const forwarded: Array<string> = [];
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            undefined,
            (toolName) => forwarded.push(toolName),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const request = {
            task: "Inspect the diff on the box.",
            target: { environmentId: box.environmentId },
            runtimeMode: "approval-required",
            clientRequestId: "supervised-remote-key",
          };
          const refused = yield* a.call("delegate_task", request);
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("invalid_request");
          expect(forwarded).toEqual([]);
          expect(yield* Ref.get(thread.launched)).toBeNull();
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(0);
          const store = a.intents;
          expect(yield* store.pending).toEqual([]);
          const accepted = yield* a.call("delegate_task", {
            ...request,
            supervisionRequestedByUser: true,
          });
          expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
          expect(forwarded.filter((name) => name === "t3_thread_launch")).toHaveLength(1);
          expect((yield* Ref.get(thread.launchedWith))?.runtimeMode).toBe("approval-required");
          const replayed = yield* a.call("delegate_task", {
            ...request,
            supervisionRequestedByUser: true,
          });
          const acceptedTask = accepted.structuredContent as { taskId: NodeId };
          expect(replayed.structuredContent).toMatchObject({ taskId: acceptedTask.taskId });
          expect(forwarded.filter((name) => name === "t3_thread_launch")).toHaveLength(1);
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(1);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("replays a legacy pending remote intent with narrower modes without new opt-in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const link = yield* a.links.get(box.environmentId).pipe(Effect.map(Option.getOrThrow));
        const key = "legacy-pending-supervision";
        const commandId = CommandId.make(
          `command:mcp:${encodeURIComponent(parentScope.requestNamespace)}:remote-delegate:${key}`,
        );
        const request = {
          task: "Inspect the legacy task.",
          target: { environmentId: box.environmentId },
          runtimeMode: "approval-required",
          clientRequestId: key,
        };
        const store = a.intents;
        yield* store.prepare(commandId, request, {
          scope: {
            environmentId: parentScope.environmentId,
            requestNamespace: parentScope.requestNamespace,
            thread: parentScope.thread!,
          },
          environmentId: box.environmentId,
          linkedAt: DateTime.formatIso(link.linkedAt),
          label: link.label,
          launch: {
            projectId: boxProject,
            title: "Laptop parent",
            modelSelection,
            runtimeMode: "approval-required",
            message: request.task,
            clientRequestId: `delegate:${parentThreadId}:${key}`,
            delegatedFrom: {
              environmentId: laptop.environmentId,
              threadId: parentThreadId,
              title: "Laptop parent",
            },
          },
          request: {
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId,
            parentRunId,
            parentNodeId: parentRootNode,
            task: request.task,
            driver: ProviderDriverKind.make("remote"),
            modelSelection,
            completionWake: "always",
          },
        });
        expect(yield* store.pending).toHaveLength(1);
        const result = yield* a.remote.delegate(
          parentScope as McpInvocationContext.McpThreadInvocationScope,
          { ...request, runtimeMode: "approval-required" },
        );
        expect(result.taskId).toBeDefined();
        const saved = yield* store.get(commandId);
        expect(saved?.taskId).toBe(result.taskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["defect", "typed transient"] as const)(
    "recovers a follower after one %s without another launch, result, or parent wake",
    (failure) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          let waits = 0;
          let launches = 0;
          let results = 0;
          const retryStarted = yield* Deferred.make<void>();
          const resultRecorded = yield* Deferred.make<void>();
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            (wait, input) =>
              Effect.suspend(() => {
                expect(input.untilDelegatedWorkSettled).toBe(true);
                waits++;
                if (waits === 1)
                  return failure === "defect"
                    ? Effect.die("synthetic follower defect")
                    : Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: "Synthetic transient wait failure.",
                        }),
                      );
                return Deferred.succeed(retryStarted, undefined).pipe(Effect.andThen(wait));
              }),
            (name) => {
              if (name === "t3_thread_launch") launches++;
            },
            undefined,
            {
              domainEvents: (events) =>
                events.pipe(
                  Stream.tap((event) =>
                    Effect.gen(function* () {
                      if (event.type !== "subagent.updated" || event.payload.result === null)
                        return;
                      results++;
                      yield* Deferred.succeed(resultRecorded, undefined);
                    }),
                  ),
                ),
            },
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          yield* a.remote.start();
          const delegated = yield* delegateToBox(a);
          yield* Deferred.await(retryStarted);
          const open = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
            .subagents[0]!;
          yield* a.remote.observe(
            parentScope as McpInvocationContext.McpThreadInvocationScope,
            open,
          );
          yield* a.remote.observe(
            parentScope as McpInvocationContext.McpThreadInvocationScope,
            open,
          );
          yield* Ref.set(thread.reply, "Recovered exact result.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "completed",
            result: "Recovered exact result.",
          });
          const delivered = yield* SubscriptionRef.changes(offers).pipe(
            Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
            Stream.runHead,
          );
          expect(Option.isSome(delivered) && delivered.value).toHaveLength(1);
          yield* Deferred.await(resultRecorded);
          expect(launches).toBe(1);
          expect(waits).toBe(2);
          expect(results).toBe(1);
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.timeout(Duration.seconds(8)),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect.each(["lost", "existing"] as const)(
    "observing an open task re-arms a %s follower without concurrent waits",
    (follower) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const lost = yield* Deferred.make<void>();
          let waits = 0;
          const a = yield* makeLaptop(database, offers, undefined, undefined, undefined, (wait) =>
            Effect.suspend(() => {
              waits++;
              return follower === "lost" && waits === 1
                ? Effect.interrupt.pipe(Effect.ensuring(Deferred.succeed(lost, undefined)))
                : wait;
            }),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* follower === "lost" ? Deferred.await(lost) : Deferred.await(thread.waitStarted);
          const open = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
            .subagents[0]!;
          yield* a.remote.observe(
            parentScope as McpInvocationContext.McpThreadInvocationScope,
            open,
          );
          yield* a.remote.observe(
            parentScope as McpInvocationContext.McpThreadInvocationScope,
            open,
          );
          yield* Deferred.await(thread.waitStarted);
          yield* Ref.set(thread.reply, "Observed exact result.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "completed",
            result: "Observed exact result.",
          });
          expect(waits).toBe(follower === "lost" ? 2 : 1);
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.timeout(Duration.seconds(5)),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect.each([
    "wrong outer thread",
    "running result run",
    "mismatched original run",
    "unattributed run",
    "terminal but unsettled",
    "incomplete final text",
  ] as const)(
    "retries a matching observation with $0 without false fleet completion",
    (malformation) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retryStarted = yield* Deferred.make<void>();
          const allowValidResponse = yield* Deferred.make<void>();
          let malformed = false;
          let incompleteRead = false;
          const forwardedAfterMalformed: string[] = [];
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            (wait) =>
              wait.pipe(
                Effect.flatMap((result) =>
                  Effect.gen(function* () {
                    if (!malformed) {
                      malformed = true;
                      expect(result.remoteObservation).toBeDefined();
                      switch (malformation) {
                        case "wrong outer thread":
                          return { ...result, threadId: ThreadId.make("wrong-thread") };
                        case "running result run":
                          return {
                            ...result,
                            resultRun: { runId: boxRunId, status: "running" as const },
                          };
                        case "mismatched original run":
                          return {
                            ...result,
                            remoteObservation: {
                              ...result.remoteObservation!,
                              originalRunId: RunId.make("run:wrong-task"),
                            },
                          };
                        case "unattributed run":
                          return { ...result, runId: null };
                        case "terminal but unsettled":
                          expect(result.remoteObservation?.childProgress?.hasPendingChildRuns).toBe(
                            false,
                          );
                          return { ...result, timedOut: true };
                        case "incomplete final text":
                          return result;
                      }
                    }
                    yield* Deferred.succeed(retryStarted, undefined);
                    yield* Deferred.await(allowValidResponse);
                    return result;
                  }),
                ),
              ),
            (tool) => {
              if (malformed) forwardedAfterMalformed.push(tool);
            },
            undefined,
            {
              read: (read) => {
                if (malformation !== "incomplete final text" || !malformed || incompleteRead)
                  return Effect.succeed(read);
                incompleteRead = true;
                return Effect.succeed({
                  ...read,
                  items: read.items.map((item) => ({
                    ...item,
                    textTruncated: true,
                    nextTextOffset: null,
                  })),
                });
              },
            },
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "Exact settled result.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          const outcome = yield* Effect.raceFirst(
            Deferred.await(retryStarted).pipe(Effect.as("retry")),
            taskResult(a, delegated.taskId).pipe(Effect.as("false completion")),
          ).pipe(Effect.timeout(Duration.seconds(5)));
          expect(outcome).toBe("retry");
          const pending = (yield* a.orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === delegated.taskId);
          expect(pending?.result).toBeNull();
          expect(pending?.remoteChild?.stoppedThere).not.toBe(true);
          expect(yield* Ref.get(thread.stops)).toEqual([]);
          if (malformation !== "incomplete final text")
            expect(forwardedAfterMalformed).not.toContain("t3_thread_read");
          yield* Deferred.succeed(allowValidResponse, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "completed",
            result: "Exact settled result.",
          });
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect(
    "task_status observes queued follow-up work and a failed provider start without replacing the original result",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "Original completed result.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(a, delegated.taskId);
          const later = {
            id: boxLaterRunId,
            threadId: delegated.remoteChild.threadId,
            ordinal: 2,
            status: "queued",
            queueHeld: false,
            modelSelection,
            requestedAt: DateTime.makeUnsafe(2_000),
            startedAt: null,
            completedAt: null,
          } as OrchestrationV2Run;
          yield* Ref.set(thread.laterRun, later);
          const pending = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(pending.isError).not.toBe(true);
          expect(pending.structuredContent).toMatchObject({
            status: "completed",
            summary: "Original completed result.",
            hasPendingChildRuns: true,
            latestTerminalRunId: boxRunId,
            latestTerminalStatus: "completed",
            // The latest answer is the summary, so upstream does not repeat it.
            latestTerminalSummary: null,
            remoteObservation: {
              originalRunId: boxRunId,
              threadId: delegated.remoteChild.threadId,
              environmentId: box.environmentId,
            },
          });
          yield* Ref.set(thread.laterRun, { ...later, queueHeld: true });
          expect(
            (yield* a.call("task_status", { taskId: delegated.taskId })).structuredContent,
          ).toMatchObject({ hasPendingChildRuns: false });
          yield* Ref.set(thread.laterRun, {
            ...later,
            status: "failed",
            completedAt: DateTime.makeUnsafe(3_000),
          });
          yield* Ref.set(thread.laterReply, "Earlier partial follow-up output.");
          yield* Ref.set(thread.laterError, "The follow-up provider failed before starting.");
          const failed = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(failed.isError).not.toBe(true);
          expect(failed.structuredContent).toMatchObject({
            status: "completed",
            summary: "Original completed result.",
            hasPendingChildRuns: false,
            latestTerminalRunId: boxLaterRunId,
            latestTerminalStatus: "failed",
            latestTerminalSummary: "The follow-up provider failed before starting.",
          });
          const original = (yield* a.orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === delegated.taskId);
          expect(original).toMatchObject({
            status: "completed",
            result: "Original completed result.",
          });
          const missing = yield* a.remote
            .observe(parentScope as McpInvocationContext.McpThreadInvocationScope, {
              ...original!,
              remoteChild: { ...original!.remoteChild!, runId: undefined },
            })
            .pipe(Effect.flip);
          expect(missing.message).toContain("original remote run is not attributed");
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["unsupported", "unavailable", "mismatched"] as const)(
    "task_status retains stored progress and leaves terminal delivery unacknowledged when fresh progress is %s",
    (failure) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers, undefined, undefined, (read) => {
            if (failure === "unavailable")
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Synthetic unavailable remote observation.",
                }),
              );
            if (failure === "unsupported") {
              const { remoteObservation: _remoteObservation, ...legacy } = read;
              return Effect.succeed(legacy);
            }
            return Effect.succeed({
              ...read,
              remoteObservation: {
                ...read.remoteObservation!,
                originalRunId: RunId.make("run:wrong-task"),
              },
            });
          });
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "Original completed result.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          const before = yield* taskResult(a, delegated.taskId);
          const status = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(status.isError).toBe(false);
          expect(status.structuredContent).toMatchObject({
            status: "completed",
            summary: "Original completed result.",
            latestTerminalRunId: boxRunId,
            remoteObservation: {
              environmentId: box.environmentId,
              threadId: delegated.remoteChild.threadId,
              originalRunId: boxRunId,
              childProgress: {
                hasPendingChildRuns: false,
                latestTerminalRunId: boxRunId,
                latestTerminalStatus: "completed",
              },
            },
          });
          const after = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === delegated.taskId,
          )!;
          expect(after.result).toBe("Original completed result.");
          expect(after.completionDelivery).toEqual(before?.completionDelivery);
          expect(after.completionDelivery?.state).not.toBe("acknowledged");
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("delegates worktree isolation to the destination launch defaults", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
          isolation: "worktree",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({
          type: "worktree",
          startFromOrigin: true,
        });
        expect(yield* Ref.get(thread.launched)).not.toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("retries the startup open-task scan after a defect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            return yield* delegateToBox(before);
          }),
        );
        yield* Ref.set(thread.reply, "Recovered during startup.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        let scans = 0;
        const after = yield* makeLaptop(
          database,
          offers,
          linking,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            openTasks: (scan) =>
              Effect.suspend(() => {
                scans++;
                return scans === 1 ? Effect.die("synthetic startup scan defect") : scan;
              }),
          },
        );
        yield* after.remote.start();
        expect(yield* taskResult(after, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Recovered during startup.",
        });
        expect(scans).toBe(2);
      }),
    ).pipe(
      Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
      Effect.timeout(Duration.seconds(8)),
      Effect.provide(NodeHttpServer.layerTest),
      TestClock.withLive,
    ),
  );

  it.effect(
    "recovers a failed domain subscription and follows Stop debt recorded during backoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const resubscribed = yield* Deferred.make<void>();
          const failSubscription = yield* Deferred.make<void>();
          let subscriptions = 0;
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              domainEvents: (events) =>
                Stream.suspend(() => {
                  subscriptions++;
                  return subscriptions === 1
                    ? Stream.unwrap(
                        Deferred.await(failSubscription).pipe(
                          Effect.as(Stream.die("synthetic domain subscription defect")),
                        ),
                      )
                    : Stream.unwrap(
                        Deferred.succeed(resubscribed, undefined).pipe(Effect.as(events)),
                      );
                }),
            },
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          yield* a.remote.start();
          const delegated = yield* delegateToBox(a);
          yield* Ref.set(thread.reply, "First result stays.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(a, delegated.taskId);
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(failSubscription, undefined);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:after-subscription-recovery"),
          });
          yield* Deferred.await(resubscribed);
          expect(yield* stoppedThere(a, delegated.taskId, 1)).toMatchObject({
            status: "completed",
            result: "First result stays.",
          });
          expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
          expect(subscriptions).toBe(2);
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.timeout(Duration.seconds(8)),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect("scope shutdown interrupts a follower without re-arming or writing its result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        let waits = 0;
        let subscriptions = 0;
        let scans = 0;
        const running = yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* makeLaptop(
              database,
              offers,
              undefined,
              undefined,
              undefined,
              (wait) => Effect.sync(() => waits++).pipe(Effect.andThen(wait)),
              undefined,
              undefined,
              {
                domainEvents: (events) =>
                  Stream.suspend(() => {
                    subscriptions++;
                    return events;
                  }),
                openTasks: (scan) => Effect.sync(() => scans++).pipe(Effect.andThen(scan)),
              },
            );
            yield* linkTo(a.links, b, "full-access");
            yield* seedParent(a);
            yield* a.remote.start();
            yield* delegateToBox(a);
            return yield* Effect.never;
          }),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(thread.waitStarted);
        yield* Fiber.interrupt(running);
        yield* Ref.set(thread.reply, "Too late for the closed service.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* TestClock.adjust(Duration.minutes(10));
        const after = yield* makeLaptop(database, offers);
        const tasks = (yield* after.threads.getThreadRecords(parentThreadId, ["subagents"]))
          .subagents;
        expect(tasks).toHaveLength(1);
        expect(tasks[0]?.result).toBeNull();
        expect(waits).toBe(1);
        expect(subscriptions).toBe(1);
        expect(scans).toBe(1);
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        expect(yield* SubscriptionRef.get(offers)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["completed", "failed"] as const)(
    "CSR-F1 reconciles an already launched legacy %s result with its complete original-run text",
    (status) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          const delegated = yield* Effect.scoped(
            Effect.gen(function* () {
              const before = yield* makeLaptop(database, offers, linking);
              yield* linkTo(before.links, b, "full-access");
              yield* seedParent(before);
              return yield* delegateToBox(before);
            }),
          );
          const result = `${status}: ${"x".repeat(65_000)} complete`;
          yield* Ref.set(thread.reply, status === "completed" ? result : "Earlier partial reply.");
          if (status === "failed") yield* Ref.set(thread.error, result);
          yield* Ref.set(thread.laterReply, "Unrelated later run.");
          yield* Ref.set(thread.status, status);
          yield* Deferred.succeed(thread.finished, undefined);
          let waits = 0;
          const after = yield* makeLaptop(
            database,
            offers,
            linking,
            undefined,
            (read) => {
              const { remoteObservation: _, ...legacy } = read;
              return Effect.succeed(legacy);
            },
            (wait) =>
              wait.pipe(
                Effect.map(({ remoteObservation: _, ...legacy }) => {
                  waits++;
                  return legacy;
                }),
              ),
          );
          yield* after.remote.start();
          const completed = yield* taskResult(after, delegated.taskId).pipe(
            Effect.timeout(Duration.seconds(3)),
          );
          expect(completed).toMatchObject({ status, result });
          expect(waits).toBe(1);
          expect(
            yield* after.threads.readRemoteTaskObservation!(parentThreadId, delegated.taskId),
          ).toBeUndefined();
          const freshStatus = yield* after.call("task_status", { taskId: delegated.taskId });
          expect(freshStatus.isError).toBe(false);
          expect(freshStatus.structuredContent).toMatchObject({ status, summary: result });
          expect(freshStatus.structuredContent).not.toHaveProperty("remoteObservation");
          expect(
            yield* after.threads.readRemoteTaskObservation!(parentThreadId, delegated.taskId),
          ).toBeUndefined();
          expect(yield* Ref.get(thread.stops)).toEqual([]);
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect.each(["original", "replacement"] as const)(
    "CSR-F1 records legacy wait failure and retains the original Stop authority on the %s link",
    (link) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          const delegated = yield* Effect.scoped(
            Effect.gen(function* () {
              const before = yield* makeLaptop(database, offers, linking);
              yield* linkTo(before.links, b, "full-access");
              yield* seedParent(before);
              return yield* delegateToBox(before);
            }),
          );
          const waits: Array<OrchestratorMcpThreadWaitInput> = [];
          // The box answers each wait at once with its run still going. The wait itself is real, so
          // it passes the link check; only the observation a legacy box lacks is taken out.
          yield* Deferred.succeed(thread.finished, undefined);
          const after = yield* makeLaptop(
            database,
            offers,
            linking,
            undefined,
            undefined,
            (wait, input) => {
              waits.push(input);
              return wait.pipe(
                Effect.map(({ remoteObservation: _, ...legacy }) => ({
                  ...legacy,
                  timedOut: true,
                })),
              );
            },
          );
          if (link === "replacement") yield* linkTo(after.links, b, "full-access");
          yield* after.remote.start();
          const failed = yield* taskResult(after, delegated.taskId).pipe(
            Effect.timeout(Duration.seconds(3)),
          );
          expect(failed?.status).toBe("failed");
          expect(failed?.remoteChild).toMatchObject({ stoppedThere: false, stopCount: 1 });
          expect(failed?.result).toMatch(/observation.*unsupported/i);
          expect(waits).toHaveLength(1);
          expect(waits[0]).toMatchObject({
            threadId: delegated.remoteChild.threadId,
            runId: boxRunId,
            timeoutMs: 45_000,
          });
          if (link === "original") {
            yield* Deferred.await(thread.interruptedOnce).pipe(Effect.timeout(Duration.seconds(8)));
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* Ref.get(thread.stops)).toEqual([]);
          }
          expect(waits).toHaveLength(1);
          const current = (yield* after.orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === delegated.taskId);
          expect(current?.result).toBe(failed?.result);
          if (link === "replacement") expect(current?.remoteChild?.stoppedThere).toBe(false);
          expect(
            yield* after.threads.readRemoteTaskObservation!(parentThreadId, delegated.taskId),
          ).toBeUndefined();
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  // Links last 30 days and are renewed by linking again, which replaces the link's generation.
  // A task delegated through the old link must still end here once its thread there ends.
  const relinkSetup = Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    return {
      thread,
      b,
      offers,
      server: makeLaptop(database, offers, linking).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
      ),
    };
  });

  const finishThere = (thread: Effect.Success<typeof makeBoxThread>, reply: string) =>
    Ref.set(thread.reply, reply).pipe(
      Effect.andThen(Ref.set(thread.status, "completed")),
      Effect.andThen(Deferred.succeed(thread.finished, undefined)),
    );

  it.effect("a running task is followed, read and completed through its renewed link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, b, offers, server } = yield* relinkSetup;
        const a = yield* server;
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const { taskId } = yield* delegateToBox(a);

        // The follower is already waiting there when the link is renewed.
        yield* Deferred.await(thread.waitStarted).pipe(Effect.timeout("5 seconds"));
        yield* linkTo(a.links, b, "full-access");

        const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        expect(yield* a.remote.runStatus(parentScope, task)).toBe("running");
        expect((yield* a.remote.observe(parentScope, task)).observation).toMatchObject({
          environmentId: box.environmentId,
          originalRunId: boxRunId,
        });

        yield* finishThere(thread, "All tests pass.");
        expect(yield* taskResult(a, taskId).pipe(Effect.timeout("8 seconds"))).toMatchObject({
          status: "completed",
          result: "All tests pass.",
        });
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
          Effect.timeout("5 seconds"),
        );
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("startup completes a task that an earlier renewal stranded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, b, server } = yield* relinkSetup;
        const taskId = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* server;
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            return (yield* delegateToBox(before)).taskId;
          }),
        );
        // Nothing here follows it now: the link is renewed and its thread there ends.
        const after = yield* server;
        yield* linkTo(after.links, b, "full-access");
        yield* finishThere(thread, "All tests pass.");
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId },
        ]);

        yield* after.remote.start();
        expect(yield* taskResult(after, taskId).pipe(Effect.timeout("8 seconds"))).toMatchObject({
          status: "completed",
          result: "All tests pass.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("a renewed link cannot confirm a restart the old link sent, so the task ends", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, b, server } = yield* relinkSetup;
        const a = yield* server;
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* finishThere(thread, "All tests pass.");
        yield* taskResult(a, delegated.taskId).pipe(Effect.timeout("8 seconds"));

        yield* Ref.set(thread.sendRestarts, true);
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Start over with the slow suite.",
          clientRequestId: "restarting-follow-up",
        });
        const { taskId } = sent.structuredContent as { taskId: NodeId };
        yield* linkTo(a.links, b, "full-access");
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Deferred.succeed(thread.laterFinished, undefined);

        const ended = yield* taskResult(a, taskId).pipe(Effect.timeout("8 seconds"));
        expect(ended?.status).toBe("failed");
        expect(ended?.result).toContain("was renewed");
        expect(ended?.result).toContain(delegated.remoteChild.threadId);
        // Its Stop stays owed to the link that sent it.
        expect(yield* Ref.get(thread.stops)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect(
    "a stop refused by lowered modes remains owed until the original child can be stopped",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const stopRefused = yield* Deferred.make<OrchestratorMcpFailure>();
          const stopRequests: ScopedStopInput[] = [];
          const a = yield* makeLaptop(
            database,
            offers,
            undefined,
            (error) => Deferred.succeed(stopRefused, error).pipe(Effect.asVoid),
            undefined,
            undefined,
            undefined,
            (input) => stopRequests.push(input),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);

          // The parent is lowered below the full-access thread there, then stopped.
          yield* a.orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("command:lower:laptop-parent"),
            threadId: parentThreadId,
            runtimeMode: "approval-required",
          });
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-lowered"),
          });

          const refusal = yield* Deferred.await(stopRefused).pipe(
            Effect.timeout(Duration.seconds(10)),
            Effect.catchTags({
              TimeoutError: () =>
                Effect.die(
                  "The follower did not observe a remote stop refusal while modes were lowered.",
                ),
            }),
          );
          expect(refusal.code).toBe("runtime_mode_escalation_denied");
          expect(refusal.message).toMatch(/\bfull-access\b.*approval-required/);
          const pending = (yield* a.orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === delegated.taskId)!;
          expect(pending.status).toBe("interrupted");
          expect(pending.remoteChild?.stoppedThere).not.toBe(true);
          expect(yield* Ref.get(thread.stops)).toEqual([]);
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toContainEqual({
            parentThreadId,
            taskId: delegated.taskId,
          });
          const rawStopCount = pending.remoteChild?.stopCount;
          expect(rawStopCount).toBeUndefined();
          expect(rawStopCount ?? 0).toBe(0);
          expect(Object.hasOwn(pending.remoteChild ?? {}, "stopCount")).toBe(false);
          expect(pending).toMatchObject({
            id: delegated.taskId,
            threadId: parentThreadId,
            runId: parentRunId,
            result: "Stopped with its parent.",
            remoteChild: { ...delegated.remoteChild, runId: boxRunId },
          });
          const originalIntent = yield* a.intents.byTask(delegated.taskId);
          expect(originalIntent).toMatchObject({
            taskId: delegated.taskId,
            status: "recorded",
            envelope: {
              environmentId: box.environmentId,
              request: { parentThreadId },
              launch: { clientRequestId: "delegate:thread:laptop-parent:suite-on-box" },
            },
            launched: { threadId: pending.remoteChild!.threadId, runId: boxRunId },
          });
          yield* a.orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("command:restore:laptop-parent"),
            threadId: parentThreadId,
            runtimeMode: "full-access",
          });
          yield* Deferred.await(thread.interruptedOnce).pipe(
            Effect.timeout(Duration.seconds(10)),
            Effect.catchTags({
              TimeoutError: () =>
                Effect.die(
                  "The original remote child was not stopped after its parent's modes were restored.",
                ),
            }),
          );
          const acknowledged = yield* stoppedThere(a, delegated.taskId, null).pipe(
            Effect.timeout(Duration.seconds(10)),
            Effect.catchTags({
              TimeoutError: () =>
                Effect.die("The original remote child's stop was not durably acknowledged."),
            }),
          );
          expect(acknowledged?.remoteChild).toMatchObject({
            environmentId: box.environmentId,
            threadId: pending.remoteChild!.threadId,
            runId: boxRunId,
            stoppedThere: true,
          });
          expect(acknowledged).toMatchObject({
            id: delegated.taskId,
            threadId: parentThreadId,
            runId: parentRunId,
            result: pending.result,
            completedAt: pending.completedAt,
          });
          expect(yield* a.intents.byTask(delegated.taskId)).toEqual(originalIntent);
          expect(acknowledged?.status).toBe("interrupted");
          expect(acknowledged?.remoteChild?.stopCount).toBeUndefined();
          expect(Object.hasOwn(acknowledged?.remoteChild ?? {}, "stopCount")).toBe(false);
          expect(stopRequests.length).toBeGreaterThanOrEqual(2);
          expect(stopRequests).toEqual(
            Array.from({ length: stopRequests.length }, () => ({
              threadId: pending.remoteChild!.threadId,
              originalRunId: boxRunId,
              taskId: delegated.taskId,
              generation: 0,
            })),
          );
          expect(yield* Ref.get(thread.interrupted)).toBe(1);
          expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect(
    "a task without an attributed remote run remains pending instead of using a latest reply",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          // An old reply does not identify the run belonging to this launch.
          yield* Ref.set(thread.runless, true);
          yield* Ref.set(thread.reply, "Done before it was followed.");

          const delegated = yield* delegateToBox(a);
          const task = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === delegated.taskId,
          );
          expect(task?.status).toBe("waiting");
          expect(task?.result).toBeNull();
          expect(task?.remoteChild).toBeUndefined();
          expect(yield* Ref.get(thread.waitedFor)).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect.each(["pass", "hold", "hold-cancel", "hold-stop"] as const)(
    "authenticated peer admission %s preserves the reserved task's ownership",
    (verdict) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          let receivingAuth: EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
          let evaluations = 0;
          const admissionInstance: ProviderInstance = {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: instanceId },
            displayName: undefined,
            enabled: true,
            snapshot: {
              getSnapshot: Effect.succeed({
                instanceId,
                driver,
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-11-02T00:00:00Z",
                version: null,
                models: [
                  {
                    slug: modelSelection.model,
                    name: "Synthetic admission model",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
                slashCommands: [],
                skills: [],
                supportsRemoteRequestEvaluation: true,
              } satisfies ServerProvider),
              refresh: Effect.die("Admission fixtures must not refresh the provider."),
              resolveMaintenance: () =>
                Effect.die("Admission fixtures must not resolve maintenance."),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.die("Admission fixtures must not apply usage limits."),
            },
            get orchestrationAdapter(): ProviderInstance["orchestrationAdapter"] {
              throw new Error("Admission fixtures must not start a provider session.");
            },
            get textGeneration(): ProviderInstance["textGeneration"] {
              throw new Error("Admission fixtures use their injected request evaluator.");
            },
          };
          const admissionContext = yield* AdmissionIntake.layer.pipe(
            Layer.provide(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getCatalogSource: (id) => (id === instanceId ? admissionInstance : undefined),
                getInstance: (id) =>
                  Effect.succeed(id === instanceId ? admissionInstance : undefined),
              }),
            ),
            Layer.provide(
              RemoteAdmission.layerWithEvaluator(() =>
                Effect.sync(() => {
                  evaluations++;
                  return {
                    verdict: verdict === "pass" ? "pass" : "hold",
                    category: verdict === "pass" ? "none" : "risky",
                    reason: "Synthetic peer admission",
                  };
                }),
              ),
            ),
            Layer.provide(
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                listSessions: () =>
                  receivingAuth === undefined
                    ? Effect.die("Receiving auth not ready")
                    : receivingAuth.listSessions(),
              }),
            ),
            Layer.provide(syntheticReceiverLayers),
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.fresh,
            Layer.build,
          );
          const intake = Context.get(admissionContext, AdmissionIntake.RemoteAdmissionIntake);
          yield* intake.updatePolicy({
            expectedRevision: "initial",
            enabled: true,
            modelSelection,
          });
          const b = yield* servePeer(
            box,
            Layer.merge(
              boxToolkitLayer(thread),
              McpHttpServer.toolkitRegistration(AdmissionCancel.toolkit, AdmissionCancel.handlers),
            ).pipe(Layer.provide(Layer.succeedContext(admissionContext))),
            Layer.empty,
            Layer.succeedContext(admissionContext),
          );
          receivingAuth = b.auth;
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          if (verdict !== "pass") {
            expect(yield* Ref.get(thread.launched)).toBeNull();
            const status = yield* a.call("task_status", { taskId: delegated.taskId });
            expect(status.structuredContent).toMatchObject({
              status: "running",
              hasPendingQuestion: false,
              waitReason: { kind: "admission", environmentId: box.environmentId },
              summary: "Awaiting owner approval in Box.",
            });
            const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
            expect(projection.subagents[0]).toMatchObject({ status: "waiting", result: null });
            expect(
              projection.messages.filter((message) =>
                message.text.includes("Awaiting owner approval in Box."),
              ),
            ).toHaveLength(1);
            const held = (yield* intake.snapshot()).pending[0]!;
            expect(held.status).toBe("held");
            if (verdict === "hold-cancel" || verdict === "hold-stop") {
              yield* a.remote.start();
              const stopped =
                verdict === "hold-cancel"
                  ? yield* a.call("task_cancel", {
                      taskId: delegated.taskId,
                      clientRequestId: "withdraw-held",
                    })
                  : yield* a.call("t3_thread_interrupt", {
                      threadId: parentThreadId,
                      stop: true,
                      clientRequestId: "stop-held",
                    });
              expect(stopped.isError).toBe(false);
              expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
                status: verdict === "hold-cancel" ? "cancelled" : "interrupted",
              });
              expect(yield* Ref.get(thread.launched)).toBeNull();
              return;
            }
            yield* intake.decide(
              { id: held.id, bindingDigest: held.bindingDigest, decision: "approve" },
              {
                sessionId: AuthSessionId.make("synthetic-owner"),
                subject: "one-time-token",
                method: "browser-session-cookie",
                scopes: new Set(AuthAdministrativeScopes),
              },
            );
          }
          yield* a.threads
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === delegated.taskId &&
                  stored.event.payload.remoteChild !== undefined,
              ),
              Stream.runHead,
              Effect.timeout(Duration.seconds(10)),
            );
          expect(yield* Ref.get(thread.launched)).not.toBeNull();
          const replayed = yield* delegateToBox(a);
          expect(replayed.taskId).toBe(delegated.taskId);
          expect(evaluations).toBe(1);
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(1);
          yield* Ref.set(thread.reply, "Approved task result.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "completed",
            result: "Approved task result.",
          });
        }),
      ).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, fastRetrySchedule),
        Effect.provide(NodeHttpServer.layerTest),
        TestClock.withLive,
      ),
  );

  it.effect("keeps reconciling follow-ups after a pass inherits an interrupt, until shutdown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const memory = yield* SqlitePersistence.layerMemory.pipe(Layer.build, Scope.provide(scope));
      const { client, state } = interruptedSql(
        Context.get(memory, SqlClient.SqlClient),
        (statement) =>
          statement.includes("status = 'pending'") &&
          statement.includes("= 'remote-followup/v1' ORDER BY"),
      );
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(Context.add(memory, SqlClient.SqlClient, client), offers).pipe(
        Scope.provide(scope),
      );
      yield* a.remote.start().pipe(Scope.provide(scope));
      yield* TestClock.adjust("1 second");
      const started = state.statements;

      state.interrupts = 1;
      yield* TestClock.adjust("2 minutes");
      expect(state).toEqual({ interrupts: 0, statements: started + 1 });
      yield* TestClock.adjust("2 minutes");
      expect(state.statements).toBe(started + 2);

      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("10 minutes");
      expect(state.statements).toBe(started + 2);
    }).pipe(Effect.provide(makeParentRegistry)),
  );

  it.effect(
    "retries late remote answer watching after stream and resumeAnswer inherit interrupts, and stops on shutdown",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const memory = yield* SqlitePersistence.layerMemory.pipe(Layer.build, Scope.provide(scope));
        const baseSql = Context.get(memory, SqlClient.SqlClient);
        const { client, state } = interruptedSql(
          baseSql,
          (statement) =>
            statement.includes("FROM orchestration_events") &&
            statement.includes("WHERE sequence >"),
        );
        let resumeInterrupts = 0;
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(
          Context.add(memory, SqlClient.SqlClient, client),
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            beforeFollow: Effect.suspend(() =>
              resumeInterrupts > 0 ? (resumeInterrupts--, Effect.interrupt) : Effect.void,
            ),
          },
        ).pipe(Scope.provide(scope));
        yield* seedParent(a);

        const remoteThreadId = ThreadId.make("box-late-answer-thread");
        const recorded = yield* a.threads.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote-late-answer-seed"),
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          task: "Wait for answer",
          driver,
          modelSelection,
          remoteChild: {
            environmentId: box.environmentId,
            threadId: remoteThreadId,
            label: "Box",
            runId: boxRunId,
          },
        });
        const subagentEvent = recorded.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        )?.event;
        if (subagentEvent?.type !== "subagent.updated")
          return yield* Effect.die("Missing seeded remote subagent");
        const taskId = subagentEvent.payload.id;

        // Interrupt the first streamStoredEventsFrom subscription inside trackAnswer.
        state.interrupts = 1;
        yield* a.remote.followUp(
          parentScope,
          box.environmentId,
          {
            message: "Late answer text",
            answeredRequestId: RuntimeRequestId.make("req-late-answer"),
            clientRequestId: "late-answer-1",
          },
          {
            threadId: remoteThreadId,
            messageId: MessageId.make("msg-late-answer"),
            runId: boxLaterRunId,
            status: "running",
            delivery: "started",
          },
        );
        yield* TestClock.adjust("10 millis");
        expect(state.interrupts).toBe(0);
        expect(yield* baseSql`SELECT remote_run_id FROM jones_pending_remote_answers`).toHaveLength(
          1,
        );

        // Interrupt the first resumeAnswer attempt after the retry catches the completion event.
        resumeInterrupts = 1;
        yield* a.threads.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:remote-late-answer-complete"),
          parentThreadId,
          taskId,
          status: "completed",
          result: "Task finished without matching question",
          stoppedThere: "stopped",
        });
        // Allow FollowerSupervision.retry to back off and retry both the stream and resumeAnswer.
        yield* TestClock.adjust("15 seconds");
        expect(resumeInterrupts).toBe(0);
        expect(yield* baseSql`SELECT remote_run_id FROM jones_pending_remote_answers`).toHaveLength(
          0,
        );

        // Closing the scope stops cleanly without further stream reads.
        yield* Scope.close(scope, Exit.void);
        const readsAfterClose = state.statements;
        yield* TestClock.adjust("10 minutes");
        expect(state.statements).toBe(readsAfterClose);
      }).pipe(Effect.provide(makeParentRegistry)),
  );

  it.effect(
    "logs warnings instead of silently dropping startup answer recovery and taskEnded interrupts",
    () => {
      const warnings: Array<string> = [];
      const logger = Logger.make(({ message, logLevel }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      });
      return Effect.gen(function* () {
        const scope = yield* Scope.make();
        const memory = yield* SqlitePersistence.layerMemory.pipe(Layer.build, Scope.provide(scope));
        const baseSql = Context.get(memory, SqlClient.SqlClient);
        const { client, state } = interruptedSql(baseSql, (statement) =>
          statement.includes("FROM jones_remote_delegation_intents WHERE task_id ="),
        );
        const syntheticEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let answerRecoveryInterrupts = 1;
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(
          Context.add(memory, SqlClient.SqlClient, client),
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            beforeFollow: Effect.suspend(() =>
              answerRecoveryInterrupts > 0
                ? (answerRecoveryInterrupts--, Effect.interrupt)
                : Effect.void,
            ),
            domainEvents: (events) => Stream.merge(events, Stream.fromQueue(syntheticEvents)),
          },
        ).pipe(Scope.provide(scope));

        // Seed a pending remote answer row so start() triggers startup resumeAnswer recovery.
        yield* baseSql`INSERT INTO jones_pending_remote_answers
          (parent_thread_id, environment_id, remote_thread_id, remote_run_id, request_id, message, queued, candidate_ids)
          VALUES (${parentThreadId}, ${box.environmentId}, ${ThreadId.make("box-pending-thread")},
            ${boxLaterRunId}, ${RuntimeRequestId.make("req-startup")}, 'Recovered answer', 0, '[]')`;

        yield* a.remote.start().pipe(Scope.provide(scope));
        yield* TestClock.adjust("1 second");
        yield* Effect.forEach(Array.from({ length: 30 }), () => Effect.yieldNow, { discard: true });
        expect(answerRecoveryInterrupts).toBe(0);
        expect(
          warnings.some((entry) => entry.includes("Unable to recover a pending remote answer")),
        ).toBe(true);

        // Emit a terminal unbound remote subagent event whose lifecycle.taskEnded inherits an interrupt.
        state.interrupts = 1;
        yield* Queue.offer(syntheticEvents, {
          id: EventId.make("event:remote-task-ended-interrupt"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: DateTime.makeUnsafe(Date.parse("2026-12-20T12:00:00.000Z")),
          payload: {
            id: NodeId.make("node:remote-task-ended-interrupt"),
            threadId: parentThreadId,
            parentRunId,
            parentNodeId: parentRootNode,
            origin: "app_owned",
            driver: "remote",
            status: "cancelled",
            result: "Cancelled",
            task: "Ended remote task",
            title: null,
            model: null,
            modelSelection: null,
            providerInstanceId: instanceId,
            childThreadId: null,
            createdAt: DateTime.makeUnsafe(Date.parse("2026-12-20T12:00:00.000Z")),
            updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-20T12:00:00.000Z")),
            completedAt: DateTime.makeUnsafe(Date.parse("2026-12-20T12:00:00.000Z")),
          },
        } as unknown as OrchestrationV2DomainEvent);
        yield* TestClock.adjust("1 second");
        expect(state.interrupts).toBe(0);
        expect(
          warnings.some((entry) =>
            entry.includes("Unable to resume remote delegation reconciliation."),
          ),
        ).toBe(true);

        yield* Scope.close(scope, Exit.void);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(makeParentRegistry, Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );
    },
  );
});
