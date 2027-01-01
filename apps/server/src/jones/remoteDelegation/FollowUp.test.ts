import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendReceiptLookupInput,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { layerWorkspace } from "../orchestration/ProviderTurnStart.testkit.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DependencyChanges from "../threadResultDependencies/DependencyChanges.ts";
import { fixture as parentFixture } from "../taskContinuation/testkit.ts";
import {
  envelope as legacyEnvelope,
  commandId as legacyCommand,
  recordAcceptedAncestorStop,
} from "./RemoteDelegation.testkit.ts";
import * as Store from "./IntentStore.ts";
import { layerMemory as layer } from "../../persistence/Sqlite.ts";
import * as FollowUp from "./FollowUp.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import {
  commandIdFor,
  makeRemoteSendReceiptStore,
  messageIdFor,
} from "../orchestration/RemoteSendReceiptStore.ts";

const hour = 60 * 60_000;
const sweep = 2 * 60_000;

// Real production mechanism + released SQLite ledger. Only the authoritative
// core/peer ports are fakes: these do not qualify native locking or socket behavior.
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const decodeReceiptRequest = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadSendReceiptLookupInput,
);
const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Store.makeFollowUps;
  const receiverReceipts = makeRemoteSendReceiptStore(sql, makeJonesTablePresence(sql));
  const receiverNamespace = "client:peer-link-session";
  const base = parentFixture();
  const destination = EnvironmentId.make("destination");
  const oldTask: OrchestrationV2Subagent = {
    ...base.task,
    driver: ProviderDriverKind.make("remote"),
    remoteChild: {
      environmentId: destination,
      threadId: base.child.thread.id,
      runId: base.run.id,
      label: "Peer",
    },
  };
  let tasks = [oldTask];
  let runs = [...base.parent.runs];
  let generation = "link-generation-1";
  let locked = false;
  let authenticated = true;
  let activeCaller = base.scope;
  let supported = true;
  let offeredFeatures: Record<string, string> | undefined;
  let receipt: typeof FollowUp.FollowUpReceipt.Type | undefined;
  let sends = 0;
  let stopDebt = false;
  let failBind = false;
  let failPostBindRead = false;
  let withdrawals = 0;
  const probeEntered = yield* Deferred.make<void>();
  const releaseProbe = yield* Deferred.make<void>();
  let blockProbe = false;
  let withdrawalStatus = "dispatching";
  let failWithdrawal = false;
  const readCalls: Array<{
    tool: string;
    arguments: Record<string, unknown>;
    generation?: string;
  }> = [];
  const receipts = new Map<
    string,
    { storedEvents: ReadonlyArray<{ event: { type: string; payload: unknown } }> }
  >();
  const commandOwner: FollowUp.FollowUpCommandOwner["Service"] = {
    inParentTransaction: (_id, effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          assert.isFalse(locked);
          locked = true;
        }),
        () =>
          sql.withTransaction(effect).pipe(
            Effect.mapError((error) =>
              isMcpFailure(error)
                ? error
                : new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "injected transaction failure",
                  }),
            ),
          ),
        () =>
          Effect.sync(() => {
            locked = false;
          }),
      ),
    assertParentCaller: (scope, runId) =>
      Effect.gen(function* () {
        assert.isTrue(locked);
        if (
          !authenticated ||
          scope.requestNamespace !== activeCaller.requestNamespace ||
          scope.thread.providerSessionId !== activeCaller.thread!.providerSessionId ||
          !runs.some((run) => run.id === runId && Threads.isActiveRun(run))
        )
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "parent session ended",
          });
      }),
    dispatch: (command) =>
      Effect.gen(function* () {
        if (failBind && command.type === "delegated_task.remote.bind")
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "injected bind failure",
          });
        assert.isTrue(locked);
        const replay = receipts.get(command.commandId);
        if (replay) return replay;
        if (
          command.type === "delegated_task.remote.complete" &&
          tasks.some(
            (task) =>
              task.id === command.taskId && task.result !== null && task.remoteChild === undefined,
          )
        )
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "A completion for a terminal, unbound task records no events.",
          });
        if (command.type === "delegated_task.remote.request")
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
            VALUES (${command.commandId}, 'thread', ${command.parentThreadId}, ${command.type},
              ${DateTime.formatIso(base.now)}, ${receipts.size + 1}, 'accepted', NULL)`.pipe(
            Effect.orDie,
          );
        return yield* Effect.sync(() => {
          let storedEvents: Array<{ event: { type: string; payload: unknown } }> = [];
          if (command.type === "delegated_task.remote.request") {
            const { remoteChild: _oldBinding, ...unbound } = oldTask;
            const next: OrchestrationV2Subagent = {
              ...unbound,
              id: NodeId.make(`reserved:${receipts.size}`),
              result: null,
              status: "pending",
              completedAt: null,
              runId: command.parentRunId,
              prompt: command.task,
            };
            tasks = [...tasks, next];
            storedEvents = [{ event: { type: "subagent.updated", payload: next } }];
          } else if (command.type === "delegated_task.remote.bind") {
            tasks = tasks.map((task) => {
              if (task.id !== command.taskId) return task;
              if (task.result === null)
                return {
                  ...task,
                  remoteChild: command.remoteChild,
                  status: command.queued === true ? "pending" : "running",
                };
              stopDebt = true;
              return { ...task, remoteChild: { ...command.remoteChild, stoppedThere: false } };
            });
          } else if (command.type === "delegated_task.remote.complete") {
            tasks = tasks.map((task) =>
              task.id !== command.taskId || task.result !== null
                ? task
                : { ...task, result: command.result, status: command.status },
            );
          }
          const result = { storedEvents };
          receipts.set(command.commandId, result);
          return result;
        });
      }),
  };
  const threadService = {
    getThreadShell: () => Effect.succeed(base.parent.thread),
    getThreadRecords: () =>
      Effect.suspend(() => {
        if (
          failPostBindRead &&
          !locked &&
          tasks.some((task) => task.remoteChild?.runId === sent.runId)
        ) {
          failPostBindRead = false;
          return Effect.fail(new OrchestratorProjectionError({ threadId: base.parent.thread.id }));
        }
        return Effect.succeed({ ...base.parent, runs, subagents: tasks });
      }),
  } as unknown as Threads.ThreadManagementService["Service"];
  const linkService = {
    enabled: Effect.succeed(true),
    get: () =>
      Effect.succeedSome({
        linkedAt: base.now,
        expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
        label: "Peer",
      }),
    currentGeneration: () => Effect.sync(() => Option.some(generation)),
  } as unknown as Links.PeerLinks["Service"];
  const peerService: Peers.PeerMcpClient["Service"] = {
    call: (input) =>
      Effect.gen(function* () {
        assert.isFalse(locked, "network must be outside parent transaction");
        readCalls.push({
          tool: input.tool,
          arguments: input.arguments,
          ...(input.expectedGeneration === undefined
            ? {}
            : { generation: input.expectedGeneration }),
        });
        let result: unknown;
        if (input.tool === "orchestrator_capabilities" && blockProbe) {
          yield* Deferred.succeed(probeEntered, undefined);
          yield* Deferred.await(releaseProbe);
        }
        if (input.tool === "orchestrator_capabilities")
          result = {
            features:
              offeredFeatures ??
              (supported
                ? {
                    remoteFollowUpSendVersion: FollowUp.receiptVersion,
                    remoteFollowUpReceiptVersion: FollowUp.receiptVersion,
                  }
                : {}),
          };
        else if (input.tool === "t3_thread_send_receipt_lookup") {
          const request = yield* decodeReceiptRequest(input.arguments).pipe(Effect.orDie);
          result = receipt ?? {
            version: FollowUp.receiptVersion,
            environmentId: destination,
            ...request,
            ...(yield* receiverReceipts
              .lookup({ ...request, originNamespace: receiverNamespace })
              .pipe(Effect.orDie)),
          };
        } else if (input.tool === "t3_remote_admission_cancel") {
          withdrawals++;
          if (failWithdrawal)
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The peer pruned the original admission.",
            });
          result = {
            ...input.arguments,
            status: withdrawalStatus,
            commandId: null,
            createdAt: DateTime.formatIso(base.now),
            updatedAt: DateTime.formatIso(base.now),
          };
        } else throw new Error(`Unexpected peer mutation: ${input.tool}`);
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- The caller supplies the schema for this generic peer port.
        return yield* Schema.decodeUnknownEffect(input.success)(result).pipe(Effect.orDie);
      }),
  };
  const make = (withOwner = true) => {
    const effect = FollowUp.make.pipe(
      Effect.provideService(Threads.ThreadManagementService, threadService),
      Effect.provideService(Links.PeerLinks, linkService),
      Effect.provideService(Peers.PeerMcpClient, peerService),
    );
    const service = withOwner
      ? effect.pipe(Effect.provideService(FollowUp.FollowUpCommandOwner, commandOwner))
      : effect;
    return service.pipe(
      Effect.map((followUp) => ({
        ...followUp,
        prepareForwarded: followUp.prepare,
        prepare: (input: Parameters<typeof followUp.prepare>[0]) =>
          followUp.prepare(input).pipe(
            Effect.map((prepared) => {
              if (prepared !== undefined && "replayedSend" in prepared)
                throw new Error("Expected a follow-up intent, got a replayed direct send");
              return prepared;
            }),
          ),
      })),
    );
  };
  const service = yield* make();
  const capture: Store.FollowUpEnvelope["send"] = {
    arguments: {
      threadId: base.child.thread.id,
      message: "Follow up",
      mode: "queue",
      clientRequestId: "stable-original-key",
    },
    limits: {
      runtimeMode: base.parent.thread.runtimeMode,
      interactionMode: base.parent.thread.interactionMode,
    },
    origin: {
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: base.scope.environmentId,
      thread: { threadId: base.parent.thread.id },
    },
  };
  const input = {
    hasStableClientRequestId: true,
    scope: base.scope,
    environmentId: destination,
    capture,
    requestDigest: "a".repeat(64),
    targetCreatedAt: DateTime.formatIso(base.now),
    targetModes: capture.limits,
  };
  const sent: OrchestratorMcpThreadSendResult = {
    threadId: base.child.thread.id,
    messageId: MessageId.make("exact-sent-message"),
    runId: RunId.make("exact-new-remote-run"),
    status: "starting",
    delivery: "queued",
  };
  const network = (result = sent) =>
    Effect.gen(function* () {
      assert.isFalse(locked);
      sends++;
      const [row] = yield* store.pending;
      assert.isTrue(row?.launchStarted, "potential-effect marker must commit before SEND");
      assert.isNotNull(row?.taskId, "fresh task must commit before SEND");
      assert.notEqual(row?.taskId, oldTask.id);
      assert.equal(tasks.find((task) => task.id === row?.taskId)?.result, null);
      return result;
    });
  return {
    service,
    store,
    threadService,
    commandOwner,
    linkService,
    peerService,
    sql,
    input,
    oldTask,
    setChildFinished: (finished: boolean) => {
      tasks = [finished ? oldTask : { ...oldTask, status: "running", result: null }];
    },
    recordDirectReceipt: (clientRequestId: string, requestDigest: string) => {
      const messageId = messageIdFor(receiverNamespace, clientRequestId);
      return sql.withTransaction(
        receiverReceipts.record(
          {
            commandId: commandIdFor(receiverNamespace, clientRequestId),
            originNamespace: receiverNamespace,
            clientRequestId,
            requestDigest,
            threadId: sent.threadId,
            messageId,
          },
          { ...sent, messageId },
        ),
      );
    },
    sent,
    network,
    make,
    tasks: () => tasks,
    counts: () => ({ sends, withdrawals, stopDebt }),
    readCalls,
    features: (value: Record<string, string>) => {
      offeredFeatures = value;
    },
    supported: (value: boolean) => {
      supported = value;
    },
    bindFailure: (value: boolean) => {
      failBind = value;
    },
    failNextPostBindRead: () => {
      failPostBindRead = true;
    },
    withdrawal: (value: string) => {
      withdrawalStatus = value;
    },
    failWithdrawal: () => {
      failWithdrawal = true;
    },
    authenticate: (value: boolean) => {
      authenticated = value;
    },
    renewCredential: () => {
      activeCaller = {
        ...activeCaller,
        registryIssued: true,
        requestNamespace: "renewed-parent-session",
        thread: { ...activeCaller.thread!, providerSessionId: "renewed-mcp-parent" },
      };
      return activeCaller;
    },
    completeTask: (taskId: NodeId) => {
      tasks = tasks.map((task) =>
        task.id === taskId
          ? {
              ...task,
              status: "completed",
              result: "Follow-up finished",
              completedAt: base.now,
              updatedAt: DateTime.add(base.now, { seconds: 1 }),
            }
          : task,
      );
    },
    replaceLink: () => {
      generation = "replacement-generation";
    },
    nextParentRun: () => {
      runs = runs.map((run) => ({
        ...run,
        id: RunId.make("parent-wake-run"),
        ordinal: run.ordinal + 1,
      }));
    },
    endParent: () => {
      runs = runs.map((run) => ({ ...run, status: "completed" }));
    },
    stopReservation: (taskId: NodeId) => {
      tasks = tasks.map((task) =>
        task.id === taskId
          ? { ...task, status: "interrupted", result: "Stopped with its parent." }
          : task,
      );
    },
    blockProbe: (hold = true) => {
      blockProbe = hold;
    },
    recordAncestorStop: recordAcceptedAncestorStop(sql, base.parent.thread.id),
    probeEntered,
    releaseProbe,
    receipt: (
      intent: Store.FollowUpIntent,
      outcome: "accepted" | "rejected" | "unknown",
      result = sent,
    ) => {
      const identity = {
        version: FollowUp.receiptVersion,
        environmentId: destination,
        threadId: sent.threadId,
        clientRequestId: String(intent.envelope.send.arguments.clientRequestId),
        requestDigest: intent.envelope.requestDigest,
      } as const;
      receipt =
        outcome === "accepted"
          ? { ...identity, outcome, sent: result }
          : { ...identity, outcome, sent: null };
    },
  };
});

it.effect(
  "reserves under the command transaction before SEND; binds exact new run and keeps old result immutable",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      assert.isFalse(intent.launchStarted);
      assert.equal(intent.envelope.previousRemoteRunId, f.oldTask.remoteChild!.runId);
      const result = yield* f.service.send(intent, () => f.network());
      assert.equal(result.taskId, intent.taskId);
      assert.equal(
        f.tasks().find((task) => task.id === intent.taskId)?.remoteChild?.runId,
        f.sent.runId,
      );
      assert.deepEqual(f.tasks()[0], f.oldTask);
      assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
      const replay = (yield* f.service.prepare(f.input))!;
      assert.deepEqual(yield* f.service.send(replay, () => f.network()), result);
      assert.equal(f.counts().sends, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "same key recovers original generation and changed message or steering payload refuses",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const original = (yield* f.service.prepare(f.input))!;
      f.replaceLink();
      assert.deepEqual(
        yield* f.service.prepare({ ...f.input, targetCreatedAt: "replaced-thread" }),
        original,
      );
      for (const patch of [{ message: "changed" }, { mode: "steer" }]) {
        const failed = yield* f.service
          .prepare({
            ...f.input,
            capture: { ...f.input.capture, arguments: { ...f.input.capture.arguments, ...patch } },
          })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
      }
      assert.equal(
        (yield* f.service.send(original, () => f.network()).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.equal(f.counts().sends, 0);
    }).pipe(Effect.provide(layer)),
);

const forwardingFixture = Effect.gen(function* () {
  const f = yield* fixture;
  const scope = { ...f.input.scope, registryIssued: true as const };
  const parent = scope.thread!.threadId;
  const at = f.input.targetCreatedAt;
  yield* f.sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${parent}, 'project:parent', 'Parent', 'codex', 'full-access', 'default', ${at}, ${at}, '{}')`;
  const destinations: unknown[] = [];
  let holdReceipt = false;
  let holdChildRead = false;
  let finishDuringContext = false;
  const call: Peers.PeerMcpClient["Service"]["call"] = (input) =>
    Effect.gen(function* () {
      if (input.tool === "t3_thread_read")
        return {
          thread: { ...f.input.targetModes, title: "Receiver", createdAt: at },
          recentRuns: [],
          remoteMessagePolicy: {
            schemaVersion: "t3.linked-message-policy/v1",
            authenticatedOrigin: true,
            incomingAcceptance: true,
          },
        } as never;
      if (input.tool === "orchestrator_capabilities")
        return {
          features: {
            threadResultRequestVersion: "t3.thread-result-request/v1",
            remoteFollowUpReceiptVersion: FollowUp.receiptVersion,
            remoteFollowUpSendVersion: FollowUp.receiptVersion,
          },
        } as never;
      if (input.tool === "t3_thread_send_receipt_lookup" && holdReceipt) {
        yield* Deferred.succeed(f.probeEntered, undefined);
        yield* Deferred.await(f.releaseProbe);
      }
      if (input.tool === "t3_thread_request_observe")
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "No synthetic answer yet",
        });
      if (input.tool === "t3_thread_send") {
        destinations.push(input.arguments.threadId);
        if (input.arguments.expectedThreadCreatedAt === undefined)
          return { ...f.sent, threadId: input.arguments.threadId } as never;
        return (yield* f.network().pipe(Effect.orDie)) as never;
      }
      return yield* f.peerService.call(input);
    });
  const ports = Layer.mergeAll(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(f.input.scope.environmentId),
      getDescriptor: Effect.die("The follow-up fixture does not list links."),
    }),
    Layer.succeed(SqlClient.SqlClient, f.sql),
    Layer.succeed(Threads.ThreadManagementService, {
      ...f.threadService,
      getThreadRecords: (id, fields, filter) =>
        f.threadService.getThreadRecords(id, fields, filter).pipe(
          Effect.tap(() => {
            if (!holdChildRead || fields.length !== 1 || fields[0] !== "subagents")
              return Effect.void;
            holdChildRead = false;
            return Deferred.succeed(f.probeEntered, undefined).pipe(
              Effect.andThen(Deferred.await(f.releaseProbe)),
            );
          }),
        ),
    }),
    Layer.succeed(Links.PeerLinks, f.linkService),
    Layer.succeed(FollowUp.FollowUpCommandOwner, f.commandOwner),
    Layer.succeed(Peers.PeerMcpClient, { call }),
    layerWorkspace,
    DependencyChanges.layer,
    NodeCrypto.layer,
  );
  const forwardingLayer = Forwarding.layer.pipe(
    Layer.updateService(ProjectService.ProjectService, (projects) => ({
      ...projects,
      // Context enrichment runs after the wait check and before follow-up preparation.
      getById: (id, options) =>
        Effect.suspend(() => {
          if (finishDuringContext) f.setChildFinished(true);
          return projects.getById(id, options);
        }),
    })),
    Layer.provide(ports),
  );
  const forwarding = yield* Forwarding.PeerForwarding.pipe(Effect.provide(forwardingLayer));
  const other = ThreadId.make("other");
  const send = (
    caller: typeof f.input.scope,
    threadId: ThreadId,
    awaitResult = false,
    environmentId = f.input.environmentId,
  ) =>
    forwarding.call(caller, OrchestratorToolkit.tools.t3_thread_send, environmentId, {
      threadId,
      message: "Follow up",
      clientRequestId: "one-owner",
      ...(awaitResult ? { awaitResult: true } : {}),
    });
  return {
    ...f,
    scope,
    other,
    destinations,
    send,
    pauseReceipt: () => {
      holdReceipt = true;
    },
    pauseChildRead: () => {
      holdChildRead = true;
    },
    finishAfterWaitCheck: () => {
      f.setChildFinished(false);
      finishDuringContext = true;
    },
  };
});

it.effect("a conflicting awaitResult cannot claim a follow-up key on either retry", () =>
  Effect.gen(function* () {
    const f = yield* forwardingFixture;
    const { send, scope, other, destinations } = f;
    const original = yield* send(scope, f.sent.threadId);
    assert.isDefined(original.taskId);
    const conflict = yield* send(scope, other, true).pipe(Effect.flip);
    const renewed = { ...f.renewCredential(), registryIssued: true as const };
    const replay = yield* send(renewed, f.sent.threadId).pipe(Effect.result);
    const retry = yield* send(renewed, other, true).pipe(Effect.flip);
    assert.deepEqual(destinations, [f.sent.threadId]);
    assert.equal(conflict.code, "request_conflict");
    assert.equal(retry.code, "request_conflict");
    assert.deepEqual(replay, Result.succeed(original));
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_linked_send_origins`);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_thread_result_dependencies`);
  }).pipe(Effect.provide(layer)),
);

it.effect("a follow-up paused in a receipt probe loses the key to a committed result wait", () =>
  Effect.gen(function* () {
    const f = yield* forwardingFixture;
    f.pauseReceipt();
    const followUp = yield* f.send(f.scope, f.sent.threadId).pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(f.probeEntered);
    const sent = yield* f.send(f.scope, f.other, true);
    yield* Deferred.succeed(f.releaseProbe, undefined);
    const result = yield* Fiber.join(followUp);
    assert.deepEqual(f.destinations, [f.other]);
    assert.isDefined(sent.dependency);
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) assert.equal(result.failure.code, "request_conflict");
    assert.deepEqual(f.tasks(), [f.oldTask]);
    assert.isEmpty(yield* f.store.pending);
    const renewed = { ...f.renewCredential(), registryIssued: true as const };
    const retry = yield* f.send(renewed, f.other, true);
    assert.deepEqual(retry.dependency, sent.dependency);
    assert.lengthOf(yield* f.sql`SELECT * FROM jones_linked_send_origins`, 1);
    assert.lengthOf(yield* f.sql`SELECT * FROM jones_thread_result_dependencies`, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("a follow-up key cannot become an ordinary result wait on another peer", () =>
  Effect.gen(function* () {
    const f = yield* forwardingFixture;
    const original = yield* f.send(f.scope, f.sent.threadId);
    const renewed = { ...f.renewCredential(), registryIssued: true as const };
    const conflict = yield* f
      .send(renewed, f.other, true, EnvironmentId.make("another-peer"))
      .pipe(Effect.result);
    assert.deepEqual(f.destinations, [f.sent.threadId]);
    assert.isTrue(Result.isFailure(conflict));
    if (Result.isFailure(conflict)) assert.equal(conflict.failure.code, "request_conflict");
    assert.deepEqual(yield* f.send(renewed, f.sent.threadId), original);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_linked_send_origins`);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_thread_result_dependencies`);
  }).pipe(Effect.provide(layer)),
);

it.effect("a stale ordinary decision rolls back its wait if a follow-up reserved first", () =>
  Effect.gen(function* () {
    const f = yield* forwardingFixture;
    // Stable non-registry scopes read children without taking the direct-child marker lock.
    const { scope } = f.input;
    f.pauseChildRead();
    const wait = yield* f.send(scope, f.other, true).pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(f.probeEntered);
    const original = yield* f.send(scope, f.sent.threadId);
    yield* Deferred.succeed(f.releaseProbe, undefined);
    const result = yield* Fiber.join(wait);
    assert.deepEqual(f.destinations, [f.sent.threadId]);
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) assert.equal(result.failure.code, "request_conflict");
    assert.deepEqual(yield* f.send(scope, f.sent.threadId), original);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_linked_send_origins`);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_thread_result_dependencies`);
  }).pipe(Effect.provide(layer)),
);

it.effect("child completion after the wait check cannot send an untracked result request", () =>
  Effect.gen(function* () {
    const f = yield* forwardingFixture;
    f.finishAfterWaitCheck();
    const result = yield* f.send(f.scope, f.sent.threadId, true).pipe(Effect.result);
    assert.deepEqual(f.destinations, []);
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) assert.equal(result.failure.code, "invalid_request");
    assert.deepEqual(f.tasks(), [f.oldTask]);
    assert.isEmpty(yield* f.store.pending);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_linked_send_origins`);
    assert.isEmpty(yield* f.sql`SELECT * FROM jones_thread_result_dependencies`);
  }).pipe(Effect.provide(layer)),
);

it.effect("a pre-upgrade direct send receipt replays after the child finishes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const clientRequestId = "thread-scoped-forwarded-key";
    const requestDigest = "b".repeat(64);
    const retry = {
      ...f.input,
      capture: {
        ...f.input.capture,
        arguments: { ...f.input.capture.arguments, clientRequestId },
      },
      directSend: { requestDigest, legacyFollowUpKey: "credential-scoped-forwarded-key" },
    };
    f.setChildFinished(false);
    const accepted = yield* f.recordDirectReceipt(clientRequestId, requestDigest);
    assert.isFalse(yield* f.store.directSendRecorded(f.input.environmentId, clientRequestId));
    f.setChildFinished(true);

    const service = yield* f.make();
    const replayed = yield* service.prepareForwarded(retry);
    assert.deepEqual(replayed, { replayedSend: accepted });
    assert.deepEqual(f.tasks(), [f.oldTask]);
    assert.deepEqual(yield* f.store.pending, []);
    assert.equal(f.counts().sends, 0);
    assert.isTrue(yield* f.store.directSendRecorded(f.input.environmentId, clientRequestId));
  }).pipe(Effect.provide(layer)),
);

it.effect("a persisted follow-up retains its original wire key", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const original = (yield* f.service.prepare(f.input))!;
    const replayed = yield* (yield* f.make()).prepare({
      ...f.input,
      capture: {
        ...f.input.capture,
        arguments: { ...f.input.capture.arguments, clientRequestId: "thread-scoped-forwarded-key" },
      },
      directSend: {
        requestDigest: "b".repeat(64),
        legacyFollowUpKey: String(f.input.capture.arguments.clientRequestId),
      },
    });
    assert.deepEqual(replayed, original);
    assert.deepEqual(f.readCalls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a completed follow-up replays across credential renewal without blocking a fresh key",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const initial = {
        ...f.input,
        scope: { ...f.input.scope, registryIssued: true as const },
        directSend: { requestDigest: "b".repeat(64), legacyFollowUpKey: "old-credential-key" },
      };
      const intent = (yield* f.service.prepare(initial))!;
      const first = yield* f.service.send(intent, () =>
        Effect.gen(function* () {
          const accepted = yield* f
            .recordDirectReceipt(
              String(initial.capture.arguments.clientRequestId),
              initial.requestDigest,
            )
            .pipe(Effect.orDie);
          return yield* f.network(accepted);
        }),
      );
      f.completeTask(intent.taskId!);

      const retry = {
        ...initial,
        scope: f.renewCredential(),
        directSend: { ...initial.directSend, legacyFollowUpKey: "renewed-credential-key" },
      };
      const service = yield* f.make();
      const replay = yield* service.prepare(retry).pipe(
        Effect.flatMap((prepared) => service.send(prepared!, () => f.network(first))),
        Effect.result,
      );
      const fresh = (yield* service.prepare({
        ...retry,
        capture: {
          ...retry.capture,
          arguments: { ...retry.capture.arguments, clientRequestId: "fresh-stable-key" },
        },
        directSend: { ...retry.directSend, legacyFollowUpKey: "fresh-credential-key" },
      }))!;
      const next = yield* service.send(fresh, () =>
        f.network({ ...f.sent, runId: RunId.make("fresh-remote-run") }),
      );

      assert.deepInclude(replay, { _tag: "Success", success: first });
      assert.notEqual(next.taskId, first.taskId);
      assert.equal(f.tasks().length, 3);
      assert.equal(f.counts().sends, 2);
      assert.deepEqual(yield* f.store.pending, []);
    }).pipe(Effect.provide(layer)),
);

it.effect("Stop during a pre-SEND probe releases the unstarted follow-up", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    f.blockProbe();
    const sending = yield* f.service
      .send(intent, () => f.network())
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(f.probeEntered);
    f.stopReservation(intent.taskId!);
    yield* f.service.resumeStopped(intent.taskId!).pipe(Effect.result);
    f.nextParentRun();
    yield* Deferred.succeed(f.releaseProbe, undefined);
    assert.equal((yield* Fiber.join(sending))._tag, "Failure");
    assert.equal(f.counts().sends, 0);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
    assert.equal(
      f.tasks().find((task) => task.id === intent.taskId)?.result,
      "Stopped with its parent.",
    );
    const next = yield* f.service.prepare({
      ...f.input,
      capture: {
        ...f.input.capture,
        arguments: { ...f.input.capture.arguments, clientRequestId: "after-stop" },
      },
    });
    assert.isDefined(next?.taskId);
    assert.notEqual(next?.taskId, intent.taskId);
  }).pipe(Effect.provide(layer)),
);

it.effect("a stale same-key retry preserves the claimed SEND and late cancellation binding", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const claim = yield* Deferred.make<void>();
    const receipt = yield* Deferred.make<void>();
    f.blockProbe();
    const stale = yield* f.service
      .send(intent, () => f.network())
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(f.probeEntered);
    f.blockProbe(false);
    const first = yield* f.service
      .send(intent, () =>
        f.network().pipe(
          Effect.tap(() => Deferred.succeed(claim, undefined)),
          Effect.tap(() => Deferred.await(receipt)),
        ),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(claim);
    yield* f.service.cancel(intent.taskId!, CommandId.make("command:cancel-in-flight"), "Stopped");
    yield* Deferred.succeed(f.releaseProbe, undefined);
    assert.equal((yield* Fiber.join(stale))._tag, "Failure");
    assert.include((yield* f.store.get(intent.commandId))!, {
      status: "pending",
      launchStarted: true,
    });
    yield* Deferred.succeed(receipt, undefined);
    assert.equal((yield* Fiber.join(first)).taskId, intent.taskId);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
    assert.equal(f.counts().sends, 1);
    assert.isTrue(f.counts().stopDebt);
    assert.equal(f.tasks().find((task) => task.id === intent.taskId)?.result, "Stopped");
  }).pipe(Effect.provide(layer)),
);

it.effect.each([true, false])(
  "ancestor Stop during follow-up claim blocks only an earlier reservation (%s)",
  (stopAfterReservation) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      if (!stopAfterReservation) yield* f.recordAncestorStop;
      const intent = (yield* f.service.prepare(f.input))!;
      f.blockProbe();
      const sending = yield* f.service
        .send(intent, () => f.network())
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(f.probeEntered);
      if (stopAfterReservation) yield* f.recordAncestorStop;
      yield* Deferred.succeed(f.releaseProbe, undefined);
      const result = yield* Fiber.join(sending);
      assert.equal(result._tag, stopAfterReservation ? "Failure" : "Success");
      assert.equal(f.counts().sends, stopAfterReservation ? 0 : 1);
      const row = yield* f.store.get(intent.commandId);
      assert.equal(row?.launchStarted, !stopAfterReservation);
      assert.equal(row?.status, stopAfterReservation ? "denied" : "recorded");
      if (stopAfterReservation)
        assert.equal(f.tasks().find((task) => task.id === intent.taskId)?.status, "interrupted");
    }).pipe(Effect.provide(layer)),
);

it.effect("timeout or lost ACK survives restart as unknown and never redispatches SEND", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    yield* f.service
      .send(intent, () =>
        f
          .network()
          .pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: "lost ACK" }),
              ),
            ),
          ),
      )
      .pipe(Effect.result);
    const restarted = yield* f.make();
    yield* restarted.start;
    const pending = (yield* f.store.get(intent.commandId))!;
    assert.isTrue(pending.launchStarted);
    assert.equal(pending.status, "pending");
    yield* restarted.send(pending, () => f.network()).pipe(Effect.result);
    assert.equal(f.counts().sends, 1);
    const lookups = f.readCalls.filter((call) => call.tool === "t3_thread_send_receipt_lookup");
    assert.isAbove(lookups.length, 0);
    assert.deepEqual(lookups[0]?.arguments, {
      threadId: f.sent.threadId,
      clientRequestId: intent.envelope.send.arguments.clientRequestId,
      requestDigest: intent.envelope.requestDigest,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { there: "starting", here: "running" },
  { there: "queued", here: "pending" },
] as const)(
  "a lost acknowledgement recovers a run $there there as $here without SEND",
  ({ there, here }) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.sql`CREATE TRIGGER injected_accept_failure BEFORE UPDATE OF launched_json ON jones_remote_delegation_intents
      BEGIN SELECT RAISE(FAIL, 'injected accepted-response failure'); END`;
      assert.equal(
        (yield* f.service.send(intent, () => f.network()).pipe(Effect.result))._tag,
        "Failure",
      );
      yield* f.sql`DROP TRIGGER injected_accept_failure`;
      assert.isNull((yield* f.store.get(intent.commandId))?.launched);
      f.receipt(intent, "accepted", { ...f.sent, status: there });
      const restarted = yield* f.make();
      yield* restarted.start;
      assert.equal((yield* f.store.get(intent.commandId))?.launched?.messageId, f.sent.messageId);
      const task = f.tasks().find((candidate) => candidate.id === intent.taskId);
      assert.equal(task?.remoteChild?.runId, f.sent.runId);
      assert.equal(task?.status, here);
      assert.equal(f.counts().sends, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect.each([false, true])(
  "periodic recovery hands a committed follow-up to the follower even when projection reads fail (cancelled: %s)",
  (cancelled) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      f.bindFailure(true);
      assert.equal(
        (yield* f.service.send(intent, () => f.network()).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.include((yield* f.store.get(intent.commandId))!, { status: "pending" });
      assert.deepEqual((yield* f.store.get(intent.commandId))?.launched, f.sent);
      if (cancelled)
        yield* f.service.cancel(intent.taskId!, CommandId.make("command:cancel-bound-late"));
      f.bindFailure(false);
      assert.deepEqual(yield* f.service.reconcileUncertain(120_000), []);

      yield* TestClock.adjust(cancelled ? 72 * hour : 120_000);
      f.failNextPostBindRead();
      assert.deepEqual(yield* f.service.reconcileUncertain(120_000), [
        { parentThreadId: intent.envelope.request.parentThreadId, taskId: intent.taskId! },
      ]);
      const task = f.tasks().find((task) => task.id === intent.taskId);
      assert.equal(task?.remoteChild?.runId, f.sent.runId);
      assert.equal(task?.remoteChild?.stoppedThere, cancelled ? false : undefined);
      assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
      assert.deepEqual(yield* f.service.reconcileUncertain(0), []);
      assert.equal(f.counts().sends, 1);
      assert.isFalse(f.readCalls.some((call) => call.tool === "t3_thread_send_receipt_lookup"));
    }).pipe(Effect.provide(layer)),
);

it.effect("old peers and missing core transaction owner fail before SEND", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const absent = yield* f.make(false);
    assert.equal((yield* absent.prepare(f.input).pipe(Effect.result))._tag, "Failure");
    assert.equal((yield* f.store.pending).length, 0);
    const intent = (yield* f.service.prepare(f.input))!;
    f.supported(false);
    assert.equal(
      (yield* f.service.send(intent, () => f.network()).pipe(Effect.result))._tag,
      "Failure",
    );
    assert.isFalse((yield* f.store.get(intent.commandId))?.launchStarted);
    assert.equal(f.counts().sends, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "Stop while unknown retains reservation, then exact receipt binds cancellation debt after restart",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.service
        .send(intent, () =>
          f.network().pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "interrupted socket",
                }),
              ),
            ),
          ),
        )
        .pipe(Effect.result);
      assert.isTrue(
        yield* f.service.cancel(intent.taskId!, CommandId.make("command:cancel"), "Stopped"),
      );
      assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
      f.receipt(intent, "accepted");
      yield* (yield* f.make()).start;
      assert.isTrue(f.counts().stopDebt);
      assert.equal(f.tasks().find((task) => task.id === intent.taskId)?.result, "Stopped");
      assert.deepEqual(f.tasks()[0], f.oldTask);
      assert.equal(f.counts().sends, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "definite exact refusal releases only new reservation; explicit steering allocates none",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      assert.isUndefined(
        yield* f.service.prepare({
          ...f.input,
          capture: {
            ...f.input.capture,
            arguments: { ...f.input.capture.arguments, mode: "steer" },
          },
        }),
      );
      assert.equal(f.tasks().length, 1);
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.service
        .send(intent, () =>
          f.network().pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "unknown response",
                }),
              ),
            ),
          ),
        )
        .pipe(Effect.result);
      f.receipt(intent, "rejected");
      yield* (yield* f.make()).start;
      assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
      assert.deepEqual(f.tasks()[0], f.oldTask);
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "runtime_mode_escalation_denied",
  "thread_not_sendable",
  "invalid_request",
] as const)(
  "a follow-up refused with %s releases its reservation and lets a corrected follow-up proceed",
  (code) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      const refusal = new OrchestratorMcpFailure({ code, message: "The peer refused this send." });
      const send = () => f.network().pipe(Effect.andThen(refusal));
      assert.equal(yield* f.service.send(intent, send).pipe(Effect.flip), refusal);
      assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
      assert.deepEqual(f.tasks()[0], f.oldTask);
      assert.equal(f.tasks().find((task) => task.id === intent.taskId)?.result, refusal.message);
      yield* f.service.send(intent, send).pipe(Effect.flip);
      assert.equal(f.counts().sends, 1);

      const corrected = yield* f.service.prepare({
        ...f.input,
        capture: {
          ...f.input.capture,
          arguments: { ...f.input.capture.arguments, clientRequestId: "corrected-key" },
        },
      });
      assert.isDefined(corrected);
      yield* f.service.send(corrected!, () => f.network());
      assert.equal(f.counts().sends, 2);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "startup cancels a committed unstarted reservation; ended parent or stale session never SENDs",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      f.endParent();
      yield* f.service.send(intent, () => f.network()).pipe(Effect.result);
      assert.equal(f.counts().sends, 0);
      assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
      const g = yield* fixture;
      // Distinct immutable key in the same real database.
      const next = (yield* g.service.prepare({
        ...g.input,
        capture: {
          ...g.input.capture,
          arguments: { ...g.input.capture.arguments, clientRequestId: "second-key" },
        },
      }))!;
      g.authenticate(false);
      assert.equal(
        (yield* g.service.send(next, () => g.network()).pipe(Effect.result))._tag,
        "Failure",
      );
      yield* (yield* g.make()).start;
      assert.equal((yield* g.store.get(next.commandId))?.status, "denied");
      assert.equal(g.counts().sends, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "legacy launch recovery excludes tagged follow-ups; corrupt tagged rows skip safely",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const legacy = yield* Store.make;
      yield* legacy.prepare(legacyCommand, { launch: true }, legacyEnvelope);
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.sql`INSERT INTO jones_remote_delegation_intents(command_id, request_json, envelope_json, status, created_at)
      VALUES ('corrupt-follow-up', '{}', '{"kind":"remote-followup/v1"}', 'pending', '2026-01-01T00:00:00Z')`;
      assert.deepEqual(
        (yield* legacy.pending).map((row) => row.commandId),
        [legacyCommand],
      );
      assert.deepEqual(
        (yield* f.store.pending).map((row) => row.commandId),
        [intent.commandId],
      );
      const [retained] = yield* f.sql<{
        n: number;
      }>`SELECT count(*) AS n FROM jones_remote_delegation_intents`;
      assert.equal(retained?.n, 3);
      assert.equal(
        (yield* f.store.get(CommandId.make("corrupt-follow-up")).pipe(Effect.result))._tag,
        "Failure",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["withdrawn", "pruned", "periodic"] as const)(
  "Stop reconciles a %s held admission without sending the follow-up again",
  (scenario) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.service
        .send(intent, () =>
          f.network().pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "remote_admission_pending",
                  message: "held",
                  remoteAdmission: {
                    id: "original-admission",
                    bindingDigest: "a".repeat(64),
                    status: "held",
                  },
                }),
              ),
            ),
          ),
        )
        .pipe(Effect.result);
      if (scenario === "periodic") yield* TestClock.adjust(72 * hour);
      yield* f.service.cancel(intent.taskId!, CommandId.make("command:cancel"), "Stopped");
      assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
      assert.equal(f.counts().withdrawals, 1);
      if (scenario !== "pruned") {
        f.withdrawal("cancelled");
      } else {
        f.failWithdrawal();
        f.receipt(intent, "accepted");
      }
      if (scenario === "periodic") yield* f.service.reconcileUncertain(sweep);
      else yield* (yield* f.make()).start;
      assert.equal(
        (yield* f.store.get(intent.commandId))?.status,
        scenario === "pruned" ? "recorded" : "stopped",
      );
      if (scenario === "pruned") {
        assert.isTrue(f.counts().stopDebt);
        const task = f.tasks().find(({ id }) => id === intent.taskId);
        assert.equal(task?.result, "Stopped");
        assert.equal(task?.remoteChild?.runId, f.sent.runId);
      }
      assert.equal(f.counts().sends, 1);
      const withdrawal = f.readCalls.find((call) => call.tool === "t3_remote_admission_cancel");
      assert.deepEqual(withdrawal?.arguments, {
        id: "original-admission",
        bindingDigest: "a".repeat(64),
      });
      assert.equal(withdrawal?.generation, intent.envelope.linkGeneration);
    }).pipe(Effect.provide(layer)),
);

it.effect("a held response arriving after cancellation withdraws its exact admission", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const sent = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const held = new OrchestratorMcpFailure({
      code: "remote_admission_pending",
      message: "held",
      remoteAdmission: {
        id: "late-held-admission",
        bindingDigest: "a".repeat(64),
        status: "held",
      },
    });
    f.withdrawal("cancelled");
    const sending = yield* f.service
      .send(intent, () =>
        f
          .network()
          .pipe(
            Effect.andThen(Deferred.succeed(sent, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.fail(held)),
          ),
      )
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(sent);
    yield* f.service.cancel(
      intent.taskId!,
      CommandId.make("command:cancel-before-hold"),
      "Stopped",
    );
    assert.equal(f.counts().withdrawals, 0);
    yield* Deferred.succeed(release, undefined);
    assert.equal((yield* Fiber.join(sending))._tag, "Failure");
    assert.deepEqual(f.counts(), { sends: 1, withdrawals: 1, stopDebt: false });
    assert.equal((yield* f.store.get(intent.commandId))?.status, "stopped");
    assert.deepEqual(
      f.readCalls.find((call) => call.tool === "t3_remote_admission_cancel")?.arguments,
      { id: "late-held-admission", bindingDigest: "a".repeat(64) },
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a message that restarts the previous task's run there becomes a task of its own", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const runId = f.oldTask.remoteChild!.runId!;
    const result = yield* f.service.send(intent, () =>
      f.network({ ...f.sent, runId, delivery: "restarted" }),
    );
    assert.equal(result.taskId, intent.taskId);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
    const task = f.tasks().find(({ id }) => id === intent.taskId);
    assert.isNull(task?.result);
    assert.equal(task?.remoteChild?.runId, runId);
    assert.deepEqual(f.tasks()[0], f.oldTask);
    const { envelope } = intent;
    assert.isUndefined(
      yield* f.store.pendingForTarget(
        envelope.request.parentThreadId,
        envelope.environmentId,
        f.sent.threadId,
      ),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a late steer releases the reservation and cannot masquerade as a new task", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const result = yield* f.service.send(intent, () =>
      f.network({ ...f.sent, delivery: "steered", taskId: NodeId.make("untrusted-peer-task") }),
    );
    assert.isUndefined(result.taskId);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
    assert.isUndefined(f.tasks().find((task) => task.id === intent.taskId)?.remoteChild);
    assert.deepEqual(f.tasks()[0], f.oldTask);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { sent: false, ends: "cancelled", says: "nothing was sent" },
  { sent: true, ends: "failed", says: "unconfirmed" },
] as const)(
  "a follow-up whose link was replaced ends and frees the thread (left this computer: $sent)",
  (scenario) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      const lost = new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Reply lost.",
      });
      f.supported(scenario.sent);
      yield* f.service
        .send(intent, () => f.network().pipe(Effect.andThen(Effect.fail(lost))))
        .pipe(Effect.result);
      assert.equal(f.counts().sends, scenario.sent ? 1 : 0);
      f.supported(true);
      const sweep = TestClock.adjust(120_000).pipe(
        Effect.andThen(f.service.reconcileUncertain(120_000)),
      );
      // The same link may still answer, or still take the message.
      yield* sweep;
      assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");

      f.replaceLink();
      yield* sweep;
      assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
      const task = f.tasks().find(({ id }) => id === intent.taskId);
      assert.equal(task?.status, scenario.ends);
      assert.include(task?.result, scenario.says);
      assert.isUndefined(task?.remoteChild);

      // The same key stays refused, and a new message to that thread goes out.
      const before = f.counts().sends;
      const replay = yield* f.service.send(intent, () => f.network()).pipe(Effect.result);
      assert.equal(replay._tag, "Failure");
      assert.equal(f.counts().sends, before);
      const next = (yield* f.service.prepare({
        ...f.input,
        requestDigest: "b".repeat(64),
        capture: {
          ...f.input.capture,
          arguments: { ...f.input.capture.arguments, clientRequestId: "after-linking-again" },
        },
      }))!;
      assert.equal((yield* f.service.send(next, () => f.network())).taskId, next.taskId);
      assert.equal(f.counts().sends, before + 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("a cancelled follow-up still held there frees the thread once its link is gone", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const held = new OrchestratorMcpFailure({
      code: "remote_admission_pending",
      message: "held",
      remoteAdmission: { id: "held-there", bindingDigest: "a".repeat(64), status: "held" },
    });
    yield* f.service
      .send(intent, () => f.network().pipe(Effect.andThen(Effect.fail(held))))
      .pipe(Effect.result);
    yield* f.service.cancel(intent.taskId!, CommandId.make("command:cancel"), "Stopped");
    assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");

    f.replaceLink();
    yield* TestClock.adjust(120_000);
    yield* f.service.reconcileUncertain(120_000);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "denied");
    assert.equal(f.tasks().find(({ id }) => id === intent.taskId)?.result, "Stopped");
    assert.equal(f.counts().withdrawals, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("an accepted historical run cannot be relabeled as the new follow-up", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const result = yield* f.service
      .send(intent, () => f.network({ ...f.sent, runId: f.oldTask.remoteChild!.runId! }))
      .pipe(Effect.result);
    assert.equal(result._tag, "Failure");
    assert.isNotNull((yield* f.store.get(intent.commandId))?.launched);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
    assert.isUndefined(f.tasks().find((task) => task.id === intent.taskId)?.remoteChild);
    assert.deepEqual(f.tasks()[0], f.oldTask);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a missing stable key refuses before reservation instead of inventing replay identity",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      assert.equal(
        (yield* f.service
          .prepare({ ...f.input, hasStableClientRequestId: false })
          .pipe(Effect.result))._tag,
        "Failure",
      );
      assert.equal(f.tasks().length, 1);
      assert.equal((yield* f.store.pending).length, 0);
      assert.equal(f.counts().sends, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a completion wake captures the current parent run while preserving the old child's run",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.nextParentRun();
      const intent = (yield* f.service.prepare(f.input))!;
      assert.equal(intent.envelope.request.parentRunId, "parent-wake-run");
      assert.equal(intent.envelope.previousRemoteRunId, f.oldTask.remoteChild!.runId);
      yield* f.service.send(intent, () => f.network());
      assert.deepEqual(f.tasks()[0], f.oldTask);
    }).pipe(Effect.provide(layer)),
);

it.effect("an interrupted potentially effective SEND remains unknown through restart", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    const entered = yield* Deferred.make<void>();
    const sending = yield* f.service
      .send(intent, () =>
        f
          .network()
          .pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(sending);
    yield* (yield* f.make()).start;
    const stored = (yield* f.store.get(intent.commandId))!;
    assert.isTrue(stored.launchStarted);
    assert.isNull(stored.launched);
    assert.equal(stored.status, "pending");
    assert.equal(f.counts().sends, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("bind command failure retains accepted evidence and retries only local binding", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    f.bindFailure(true);
    assert.equal(
      (yield* f.service.send(intent, () => f.network()).pipe(Effect.result))._tag,
      "Failure",
    );
    assert.equal((yield* f.store.get(intent.commandId))?.launched?.runId, f.sent.runId);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
    f.bindFailure(false);
    yield* (yield* f.make()).start;
    assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
    assert.equal(f.counts().sends, 1);
    assert.deepEqual(f.tasks()[0], f.oldTask);
  }).pipe(Effect.provide(layer)),
);

it.effect("tagged envelope and request bytes stay immutable after reservation", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    assert.equal(
      (yield* f.sql`UPDATE jones_remote_delegation_intents SET request_json = '{}' WHERE command_id = ${intent.commandId}`.pipe(
        Effect.result,
      ))._tag,
      "Failure",
    );
    assert.equal(
      (yield* f.sql`UPDATE jones_remote_delegation_intents SET envelope_json = '{}' WHERE command_id = ${intent.commandId}`.pipe(
        Effect.result,
      ))._tag,
      "Failure",
    );
    assert.deepEqual((yield* f.store.get(intent.commandId))?.envelope, intent.envelope);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "downgraded peer after unknown SEND stays pending without receipt inference or replay",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.service
        .send(intent, () =>
          f.network().pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "lost receipt",
                }),
              ),
            ),
          ),
        )
        .pipe(Effect.result);
      f.supported(false);
      yield* (yield* f.make()).start;
      assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
      assert.equal(
        f.readCalls.filter((call) => call.tool === "t3_thread_send_receipt_lookup").length,
        0,
      );
      assert.equal(f.counts().sends, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("an unknown original command fences a new-key replacement to the same child", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    yield* f.service
      .send(intent, () =>
        f.network().pipe(
          Effect.andThen(
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "unknown original effect",
              }),
            ),
          ),
        ),
      )
      .pipe(Effect.result);
    const replacement = yield* f.service
      .prepare({
        ...f.input,
        capture: {
          ...f.input.capture,
          arguments: { ...f.input.capture.arguments, clientRequestId: "replacement-key" },
        },
      })
      .pipe(Effect.result);
    assert.equal(replacement._tag, "Failure");
    assert.equal(f.tasks().length, 2);
    assert.equal((yield* f.store.pending).length, 1);
    assert.equal(f.counts().sends, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "foreground status leaves a live unstarted reservation alone and reconciles only exact evidence",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      assert.isNull((yield* f.service.refresh(intent.taskId!))?.result);
      assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
      yield* f.service
        .send(intent, () =>
          f.network().pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "unknown ACK",
                }),
              ),
            ),
          ),
        )
        .pipe(Effect.result);
      yield* TestClock.adjust(72 * hour);
      f.receipt(intent, "accepted");
      const refreshed = yield* f.service.refresh(intent.taskId!);
      assert.equal(refreshed?.remoteChild?.runId, f.sent.runId);
      assert.equal(f.counts().sends, 1);
      assert.deepEqual(f.tasks()[0], f.oldTask);
    }).pipe(Effect.provide(layer)),
);

it.effect("one advertised version never admits SEND; both exact versions are mandatory", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    for (const feature of ["remoteFollowUpSendVersion", "remoteFollowUpReceiptVersion"] as const) {
      f.features({ [feature]: FollowUp.receiptVersion });
      assert.equal(
        (yield* f.service.send(intent, () => f.network()).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.isFalse((yield* f.store.get(intent.commandId))?.launchStarted);
      assert.equal(f.counts().sends, 0);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "reads back an unanswered SEND while the server stays up, binds it, and never sends again",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const intent = (yield* f.service.prepare(f.input))!;
      yield* f.service
        .send(intent, () =>
          f
            .network()
            .pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({ code: "orchestration_error", message: "lost ACK" }),
                ),
              ),
            ),
        )
        .pipe(Effect.result);
      assert.isNull((yield* f.store.get(intent.commandId))?.launched);
      f.receipt(intent, "accepted");
      const lookups = () =>
        f.readCalls.filter((call) => call.tool === "t3_thread_send_receipt_lookup").length;
      const before = lookups();
      // Its own call may still be reading the answer: a recent send is left alone.
      assert.deepEqual(yield* f.service.reconcileUncertain(120_000), []);
      assert.equal(lookups(), before);
      yield* TestClock.adjust(120_000);
      assert.deepEqual(yield* f.service.reconcileUncertain(120_000), [
        { parentThreadId: intent.envelope.request.parentThreadId, taskId: intent.taskId! },
      ]);
      assert.equal(
        f.tasks().find((task) => task.id === intent.taskId)?.remoteChild?.runId,
        f.sent.runId,
      );
      assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
      // Bound, it is no longer uncertain; and nothing was sent a second time.
      assert.deepEqual(yield* f.service.reconcileUncertain(0), []);
      assert.equal(f.counts().sends, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("slows unknown SENDs at 72 hours and binds late exact proof without replay", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const intent = (yield* f.service.prepare(f.input))!;
    yield* f.service
      .send(intent, () =>
        f
          .network()
          .pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: "lost ACK" }),
              ),
            ),
          ),
      )
      .pipe(Effect.result);
    f.receipt(intent, "unknown");
    assert.deepEqual(yield* f.service.reconcileUncertain(0), []);
    assert.deepEqual(yield* f.service.reconcileUncertain(0), []);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");
    const lookups = () =>
      f.readCalls.filter((call) => call.tool === "t3_thread_send_receipt_lookup").length;
    const before = lookups();
    yield* TestClock.adjust(72 * hour - sweep);
    yield* f.service.reconcileUncertain(sweep);
    assert.equal(lookups(), before + 1);
    yield* TestClock.adjust(sweep);
    yield* f.service.reconcileUncertain(sweep);
    assert.equal(lookups(), before + 1);
    yield* TestClock.adjust(hour - 1);
    yield* f.service.reconcileUncertain(sweep);
    assert.equal(lookups(), before + 1);
    yield* TestClock.adjust(1);
    yield* f.service.reconcileUncertain(sweep);
    assert.equal(lookups(), before + 2);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "pending");

    f.receipt(intent, "accepted");
    yield* TestClock.adjust(hour);
    assert.deepEqual(yield* f.service.reconcileUncertain(sweep), [
      { parentThreadId: intent.envelope.request.parentThreadId, taskId: intent.taskId! },
    ]);
    assert.equal(lookups(), before + 3);
    assert.equal((yield* f.store.get(intent.commandId))?.status, "recorded");
    assert.equal(f.counts().sends, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "spreads old receipt probes after restart and an outage while newer work stays prompt",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const saved = (yield* f.service.prepare(f.input))!;
      f.bindFailure(true);
      yield* f.service.send(saved, () => f.network()).pipe(Effect.result);
      f.bindFailure(false);
      const seed = Effect.fnUntraced(function* (key: string) {
        const commandId = CommandId.make(`command:${key}`);
        const taskId = NodeId.make(`task:${key}`);
        const { send, request } = saved.envelope;
        const args = { ...send.arguments, clientRequestId: key, threadId: ThreadId.make(key) };
        yield* f.store.prepare(
          commandId,
          { environmentId: f.input.environmentId, arguments: args },
          {
            ...saved.envelope,
            request: { ...request, commandId },
            send: { ...send, arguments: args },
          },
        );
        yield* f.store.reserved(commandId, taskId);
        assert.isTrue(yield* f.store.beginSend(commandId, taskId));
      });
      for (let i = 0; i < 30; i++) yield* seed(`old-${i}`);
      yield* TestClock.adjust(80 * hour);
      yield* seed("young");
      const lookups = () =>
        f.readCalls
          .filter((call) => call.tool === "t3_thread_send_receipt_lookup")
          .map((call) => call.arguments.clientRequestId);
      const restarted = yield* f.make();
      yield* restarted.start;
      assert.equal((yield* f.store.get(saved.commandId))?.status, "recorded");
      assert.equal(lookups()[0], "young");
      assert.isAtMost(lookups().length, 5);

      f.readCalls.length = 0;
      for (let i = 0; i < 30; i++) {
        yield* TestClock.adjust(sweep);
        yield* restarted.reconcileUncertain(sweep);
        assert.equal(lookups().length, (i + 1) * 2);
      }
      assert.equal(lookups().filter((key) => key === "young").length, 30);
      assert.equal(new Set(lookups()).size, 31);
      f.readCalls.length = 0;
      yield* TestClock.adjust(12 * hour);
      yield* restarted.reconcileUncertain(sweep);
      assert.equal(lookups()[0], "young");
      assert.isAtMost(lookups().length, 5);
      assert.equal(f.counts().sends, 1);
    }).pipe(Effect.provide(layer)),
);
