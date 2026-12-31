/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RemoteAdmissionEnvelope } from "@t3tools/contracts/jones/remoteAdmission";
import type { ThreadResultRequest } from "@t3tools/contracts/jones/threadResultDependency";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Schema from "effect/Schema";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadPage,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { layerCallingEnvironment } from "../peerTransport/CallingEnvironment.testkit.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Fixture from "./testkit.ts";
import * as Exit from "effect/Exit";
import * as Admission from "../remoteAdmission/RemoteAdmission.ts";
import {
  admissionOperation,
  canRequestResult,
  threadSendIdentity,
} from "./RemoteRequestProtocol.ts";

const decodeSend = Schema.decodeSync(OrchestratorMcpThreadSendResult);
const encodeSend = Schema.encodeSync(OrchestratorMcpThreadSendResult);
const decodeRead = Schema.decodeSync(OrchestratorMcpThreadReadPage);
const decodeFulfill = Schema.decodeSync(
  OrchestratorToolkit.tools.t3_thread_request_fulfill.parametersSchema,
);
const decodeRelease = Schema.decodeSync(
  OrchestratorToolkit.tools.t3_thread_dependency_release.parametersSchema,
);

const nestedSender = () => {
  let threadId = ThreadId.make(`mcp:launch:${"a".repeat(64)}`);
  for (let i = 0; i < 4; i++) {
    const namespace = encodeURIComponent(`thread:${threadId}`);
    const commandId = CommandId.make(`command:mcp:${namespace}:delegate-task:child-${i}`);
    threadId = derive.delegatedTaskThread({ commandId });
  }
  return threadId;
};
const sender = nestedSender();
const { messageId } = threadSendIdentity(`thread:${sender}`, "ask");
const requestId = `request:${messageId}`;
const dependencyId = `dependency:${messageId}`;

it("admits a full escaped client key but refuses an unanswerable request before dispatch", () => {
  const key = "界".repeat(256);
  const parent = `mcp:launch:${"a".repeat(64)}`;
  const commandId = CommandId.make(
    `command:mcp:${encodeURIComponent(`thread:${parent}`)}:delegate-task:${encodeURIComponent(key)}`,
  );
  const child = derive.delegatedTaskThread({ commandId });
  const send = threadSendIdentity(`thread:${child}`, key);
  assert.equal(child.length, 3991);
  assert.equal(`dependency:${send.messageId}`.length, 7894);
  assert.isTrue(canRequestResult(send.messageId));
  assert.isFalse(canRequestResult(threadSendIdentity(`thread:${child}:${child}`, key).messageId));
});

it("t3_thread_send can return the complete dependency for a nested sender", () => {
  assert.isAbove(sender.length, 512);
  const receipt = {
    threadId: "receiver",
    messageId,
    runId: "run",
    status: "running",
    delivery: "started",
    dependency: { dependencyId, requestId, state: "awaiting" },
  } as const;
  const result = decodeSend(receipt);
  assert.deepEqual(encodeSend(result), receipt);
});

it("t3_thread_request_fulfill accepts the exact ID from the nested send", () => {
  const input = { requestId, outcome: "fulfilled", result: "Done" } as const;
  assert.deepEqual(decodeFulfill(input), input);
});

it("rejects oversized result IDs at the tool boundary", () => {
  const oversized = "x".repeat(8193);
  assert.throws(() =>
    decodeFulfill({ requestId: oversized, outcome: "fulfilled", result: "Done" }),
  );
  assert.throws(() => decodeRelease({ dependencyId: oversized }));
});

it("t3_thread_read preserves a stored request and t3_thread_dependency_release accepts its binding", () => {
  const owed: ThreadResultRequest = {
    requestId,
    operationId: `result:${messageId}`,
    messageId,
    targetThreadId: ThreadId.make("receiver"),
    originThreadId: sender,
    originEnvironmentId: "local",
    originLabel: "Child",
    state: "pending",
    result: null,
    resolvedByRunId: null,
    requesterReleased: false,
  };
  const read = decodeRead({
    thread: { threadId: "receiver", title: "Target", owedRequests: [owed] },
    recentRuns: [],
    items: [],
    nextPosition: null,
    hasMore: false,
  });
  assert.deepEqual(read.thread.owedRequests, [owed]);
  assert.equal(decodeRelease({ dependencyId }).dependencyId, dependencyId);
});

type Seen = {
  tool: string;
  arguments: Record<string, unknown>;
  reuseForSession?: true;
};
const threadPorts = Layer.unwrap(
  Effect.gen(function* () {
    const projections = yield* Projection.ProjectionStoreV2;
    return Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) =>
        projections
          .getThreadShell(id)
          .pipe(
            Effect.mapError(
              (cause) => new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
            ),
          ),
      getThreadRecords: (id, fields, filter) =>
        projections
          .getThreadRecords(id, fields, filter)
          .pipe(
            Effect.mapError(
              (cause) => new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
            ),
          ),
    });
  }),
);
const withPeer = (seen: Seen[], mode: "old" | "held" | "lost" | "answered" | "read-only") =>
  Forwarding.layer.pipe(
    Layer.provideMerge(threadPorts),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone })),
    Layer.provide(
      Layer.mock(Links.PeerLinks)({
        disabled: undefined,
        enabled: Effect.succeed(true),
        get: () => Effect.succeedNone,
        currentGeneration: () => Effect.succeedSome("original-link"),
      }),
    ),
    Layer.provide(
      Layer.mock(Peers.PeerMcpClient)({
        call: (input) =>
          Effect.suspend(() => {
            seen.push({
              tool: input.tool,
              arguments: input.arguments,
              ...(input.reuseForSession === undefined
                ? {}
                : { reuseForSession: input.reuseForSession }),
            });
            if (input.tool === "t3_thread_read")
              return Effect.succeed({
                thread: { title: "Linked receiver" },
                remoteMessagePolicy: {
                  schemaVersion: "t3.linked-message-policy/v1",
                  authenticatedOrigin: true,
                  incomingAcceptance: true,
                  ...(mode === "old" ? {} : { maxThreadIdLength: 4096 }),
                },
              } as never);
            if (input.tool === "orchestrator_capabilities")
              return Effect.succeed({
                features:
                  mode === "old"
                    ? {}
                    : { threadResultRequestVersion: "t3.thread-result-request/v1" },
              } as never);
            if (input.tool === "t3_thread_send") {
              if (mode === "read-only")
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: "The sender's MCP session does not have write access.",
                  }),
                );
              if (mode === "held")
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "remote_admission_pending",
                    message: "Owner review required",
                  }),
                );
              if (mode === "lost")
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Lost response after possible dispatch",
                  }),
                );
              return Effect.succeed({
                threadId: "receiver",
                messageId: "remote-message",
                runId: "remote-run",
                status: "running",
                delivery: "started",
              } as never);
            }
            if (input.tool === "t3_thread_request_observe") {
              const request = {
                requestId: "remote-request",
                operationId: input.arguments.operationId,
                targetThreadId: "receiver",
                messageId: "remote-message",
                originThreadId: "waiter",
                originEnvironmentId: "local",
                originLabel: "Waiter",
                state: "fulfilled",
                result: "Early explicit answer",
                resolvedByRunId: "remote-run",
                requesterReleased: false,
              } as ThreadResultRequest;
              return Effect.succeed({
                token: "answered",
                state: "answered",
                request,
                admissionId: null,
                observation: "receiver_working",
                outcome: "fulfilled",
                result: request.result,
              } as never);
            }
            return Effect.die("Unexpected fake-peer operation");
          }),
      }),
    ),
    Layer.provide(layerCallingEnvironment),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(Fixture.layer),
  );
const scopeFor = (f: Effect.Success<typeof Fixture.seed>): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("local"),
  issuedAt: 0,
  requestNamespace: "original-namespace",
  capabilities: new Set(["orchestration"]),
  client: undefined,
  thread: {
    threadId: f.waiter.id,
    providerSessionId: "original-session",
    providerInstanceId: f.waiter.providerInstanceId,
  },
});

it.effect("capability denial occurs before any send or durable intent", () => {
  const seen: Seen[] = [];
  return Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const forwarding = yield* Forwarding.PeerForwarding;
    const result = yield* forwarding
      .call(scopeFor(f), OrchestratorToolkit.tools.t3_thread_send, EnvironmentId.make("peer"), {
        threadId: f.receiver.id,
        message: "Need a result",
        awaitResult: true,
        clientRequestId: "old",
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) assert.equal(result.failure.code, "capability_denied");
    assert.isFalse(seen.some((call) => call.tool === "t3_thread_send"));
    assert.deepEqual(yield* f.store.dependencies(f.waiter.id), []);
  }).pipe(Effect.provide(withPeer(seen, "old")));
});

it.effect.each(["old", "answered"] as const)(
  "checks a long target before sending to a %s peer",
  (mode) => {
    const seen: Seen[] = [];
    return Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const forwarding = yield* Forwarding.PeerForwarding;
      const result = yield* forwarding
        .call(scopeFor(f), OrchestratorToolkit.tools.t3_thread_send, EnvironmentId.make("peer"), {
          threadId: sender,
          message: "Need a result",
          awaitResult: true,
          clientRequestId: "long-target",
        })
        .pipe(Effect.result);
      if (mode === "old") {
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result))
          assert.include(result.failure.message, "up to 256 characters");
        assert.deepEqual(
          seen.map((call) => call.tool),
          ["t3_thread_read"],
        );
        assert.deepEqual(yield* f.store.dependencies(f.waiter.id), []);
      } else {
        assert.isTrue(Result.isSuccess(result));
        assert.equal(
          seen.find((call) => call.tool === "t3_thread_send")?.arguments.threadId,
          sender,
        );
      }
    }).pipe(Effect.provide(withPeer(seen, mode)));
  },
);

it.effect("a conflicting ordinary SEND key cannot leave a result duty behind", () => {
  const seen: Seen[] = [];
  return Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const forwarding = yield* Forwarding.PeerForwarding;
    const send = (awaitResult?: true) =>
      forwarding
        .call(scopeFor(f), OrchestratorToolkit.tools.t3_thread_send, EnvironmentId.make("peer"), {
          threadId: f.receiver.id,
          message: "Same text",
          clientRequestId: "first-was-ordinary",
          ...(awaitResult ? { awaitResult } : {}),
        })
        .pipe(Effect.flip);
    assert.equal((yield* send()).code, "orchestration_error");
    assert.equal((yield* send(true)).code, "request_conflict");
    assert.lengthOf(
      seen.filter((call) => call.tool === "t3_thread_send"),
      1,
    );
    assert.deepEqual(yield* f.store.dependencies(f.waiter.id), []);
    assert.equal((yield* f.store.duties(f.waiter.id)).outgoing, 0);
  }).pipe(Effect.provide(withPeer(seen, "lost")));
});

it.effect("a receiver's write refusal releases the await-result duty", () => {
  const seen: Seen[] = [];
  return Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const forwarding = yield* Forwarding.PeerForwarding;
    const failure = yield* forwarding
      .call(scopeFor(f), OrchestratorToolkit.tools.t3_thread_send, EnvironmentId.make("peer"), {
        threadId: f.receiver.id,
        message: "Need a result",
        awaitResult: true,
        clientRequestId: "write-refused",
      })
      .pipe(Effect.flip);
    assert.equal(failure.code, "capability_denied");
    assert.isUndefined(failure.remoteAdmission);
    assert.equal(failure.dependency?.state, "released");
    assert.equal((yield* f.store.duties(f.waiter.id)).outgoing, 0);
    assert.isTrue(seen.some((call) => call.tool === "t3_thread_send"));
  }).pipe(Effect.provide(withPeer(seen, "read-only")));
});

it.effect.each(["held", "lost"] as const)(
  "%s remote response preserves one exact forwarding intent and a visible duty",
  (mode) => {
    const seen: Seen[] = [];
    return Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const forwarding = yield* Forwarding.PeerForwarding;
      const result = yield* forwarding
        .call(scopeFor(f), OrchestratorToolkit.tools.t3_thread_send, EnvironmentId.make("peer"), {
          threadId: f.receiver.id,
          message: "Need a result",
          awaitResult: true,
          clientRequestId: mode,
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.isDefined(result.failure.dependency);
        assert.equal(
          result.failure.message,
          mode === "held" ? "Owner review required" : "Lost response after possible dispatch",
        );
      }
      const dependency = (yield* f.store.dependencies(f.waiter.id))[0]!;
      assert.equal(dependency.observation, mode === "held" ? "admission_held" : "delivery_unknown");
      assert.equal(dependency.state, mode === "held" ? "awaiting" : "sending");
      assert.equal((yield* f.store.duties(f.waiter.id)).outgoing, 1);
      const send = seen.find((call) => call.tool === "t3_thread_send")!;
      assert.isUndefined(send.arguments.awaitResult);
      assert.deepEqual(send.arguments.resultRequest, {
        schemaVersion: "t3.thread-result-request/v1",
        operationId: dependency.operationId,
      });
      assert.equal(dependency.forwardedRequestKey, send.arguments.clientRequestId);
      assert.equal(dependency.scope?.requestNamespace, "original-namespace");
    }).pipe(Effect.provide(withPeer(seen, mode)));
  },
);

it.effect(
  "an explicit answer before forwarding returns is bound and resolved without waiting for run completion",
  () => {
    const seen: Seen[] = [];
    return Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const forwarding = yield* Forwarding.PeerForwarding;
      const result = yield* forwarding.call(
        scopeFor(f),
        OrchestratorToolkit.tools.t3_thread_send,
        EnvironmentId.make("peer"),
        {
          threadId: f.receiver.id,
          message: "Need a result",
          awaitResult: true,
          clientRequestId: "early",
        },
      );
      const dependency = (yield* f.store.dependencies(f.waiter.id))[0]!;
      assert.equal(result.status, "running");
      assert.equal(dependency.state, "resolved");
      assert.equal(dependency.requestId, "remote-request");
      assert.equal(dependency.result, "Early explicit answer");
      assert.equal(result.dependency?.dependencyId, dependency.dependencyId);
      assert.equal(
        seen.find((call) => call.tool === "orchestrator_capabilities")?.reuseForSession,
        true,
      );
      assert.isUndefined(seen.find((call) => call.tool === "t3_thread_read")?.reuseForSession);
    }).pipe(Effect.provide(withPeer(seen, "answered")));
  },
);

describe("remote request protocol", () => {
  const envelope = (
    operationId: string,
    sessionId = "linked-session",
  ): RemoteAdmissionEnvelope => ({
    identity: { clientId: sessionId, linkId: "link" },
    operation: "t3_thread_send",
    payload: {
      params: { resultRequest: { schemaVersion: "t3.thread-result-request/v1", operationId } },
      invocation: {
        client: {
          linked: true,
          sessionId,
          remoteOrigin: { environmentId: "authenticated-origin", linkSessionId: "linked-session" },
        },
      },
    },
    target: {
      projectId: "project",
      threadId: "receiver",
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    receiverPolicy: { enabled: false, revision: "test-policy", modelSelection: null },
  });

  it("extracts only a descriptor bound to the authenticated linked session", () => {
    assert.deepEqual(admissionOperation(envelope("operation")), {
      origin: "authenticated-origin",
      operation: "operation",
    });
    assert.isUndefined(admissionOperation(envelope("operation", "different-session")));
    assert.isUndefined(
      admissionOperation({
        ...envelope("operation"),
        identity: { clientId: "client", linkId: null },
      }),
    );
    assert.isUndefined(admissionOperation({ ...envelope("operation"), payload: null }));
  });

  it("preserves existing MCP send receipt and message identities when reconciling a forwarded key", () => {
    assert.deepEqual(threadSendIdentity("linked:original/namespace", "fwd:original/key"), {
      commandId: "command:mcp:linked%3Aoriginal%2Fnamespace:thread-send:fwd%3Aoriginal%2Fkey",
      messageId: "message:mcp:linked%3Aoriginal%2Fnamespace:thread-send:fwd%3Aoriginal%2Fkey",
    });
  });

  it.effect(
    "admission records its result identity atomically and a receiver fence refuses a late arrival",
    () =>
      Effect.gen(function* () {
        const f = yield* Fixture.seed;
        const admissions = yield* Admission.RemoteAdmission;
        const first = yield* admissions.request({
          idempotencyKey: "original-key",
          envelope: envelope("admitted-operation"),
        });
        const rows =
          yield* f.sql`SELECT origin_environment_id, operation_id FROM jones_remote_admissions WHERE id = ${first.id}`;
        assert.deepEqual(rows, [
          { origin_environment_id: "authenticated-origin", operation_id: "admitted-operation" },
        ]);
        yield* f.sql.withTransaction(f.store.fence("authenticated-origin", "late-operation"));
        const refused = yield* admissions
          .request({ idempotencyKey: "late-key", envelope: envelope("late-operation") })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(refused));
        assert.deepEqual(
          yield* f.sql`SELECT id FROM jones_remote_admissions WHERE operation_id = 'late-operation'`,
          [],
        );
      }).pipe(
        Effect.provide(
          Admission.layerWithEvaluator(() =>
            Effect.succeed({ verdict: "pass", category: "none", reason: "Test admission" }),
          ).pipe(Layer.provideMerge(Fixture.layer)),
        ),
      ),
  );
});
