import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  LinkedSendReceiptInput,
  MessageId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendReceiptLookupResult,
  PeerLinkError,
  ProviderInstanceId,
  REMOTE_FOLLOW_UP_RECEIPT_VERSION,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  McpInvocationScope,
  McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import { liveThreadShell, idleThreadProjection } from "../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { sha256Hex } from "../testing/PinnedFixtures.testkit.ts";
import { canonicalSendArguments } from "../remoteDelegation/shared.ts";

const scope: McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("sender"),
  issuedAt: 1,
  registryIssued: true,
  requestNamespace: "first-session",
  capabilities: new Set(["orchestration"]),
  client: undefined,
  thread: {
    threadId: ThreadId.make("sender-thread"),
    providerSessionId: "first-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};
const input = {
  environmentId: EnvironmentId.make("destination"),
  threadId: ThreadId.make("target"),
  clientRequestId: "original-key",
};
const message = "Synthetic message not retained in the binding";
const forwarded = forwardedRequestId("thread:sender-thread", input.clientRequestId);
const wire = { threadId: input.threadId, clientRequestId: forwarded, message, mode: "steer" };
const request = {
  threadId: input.threadId,
  clientRequestId: forwarded,
  requestDigest: sha256Hex(canonicalSendArguments(wire)),
};
const unknown = { outcome: "unknown", sent: null } as const;
const sent = {
  messageId: MessageId.make("original-message"),
  runId: RunId.make("existing-run"),
  status: "running",
  delivery: "steered",
} as const;
const accepted = {
  ...request,
  environmentId: input.environmentId,
  version: REMOTE_FOLLOW_UP_RECEIPT_VERSION,
  outcome: "accepted",
  sent: { ...sent, threadId: input.threadId, link: "not returned to caller" },
};
const failure = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Synthetic peer failure",
});
const decodeInput = Schema.decodeUnknownSync(LinkedSendReceiptInput);
const decodeReply = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendReceiptLookupResult);

it("rejects namespace, digest and routing overrides in caller selectors", () => {
  assert.deepEqual(decodeInput(input), input);
  for (const key of ["requestNamespace", "requestDigest", "expectedGeneration", "origin"])
    assert.throws(() => decodeInput({ ...input, [key]: "caller override" }));
});

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const calls: string[] = [];
  const rows = sql`SELECT * FROM jones_linked_send_origins`;
  const peer = {
    generation: Effect.succeedSome("link-1") as ReturnType<
      Links.PeerLinks["Service"]["currentGeneration"]
    >,
    supported: true,
    preflightFailure: false,
    reply: undefined as unknown,
    caller: liveThreadShell(scope.thread.threadId, { runtimeMode: "auto" }),
  };
  const call: Peers.PeerMcpClient["Service"]["call"] = (invocation) =>
    Effect.gen(function* () {
      calls.push(invocation.tool);
      assert.equal(invocation.expectedGeneration, "link-1");
      if (invocation.tool === "t3_thread_read") {
        if (peer.preflightFailure) return yield* failure;
        return {
          thread: { createdAt: "2026-12-01T12:00:00.000Z" },
          remoteMessagePolicy: {
            schemaVersion: "t3.linked-message-policy/v1",
            authenticatedOrigin: true,
            incomingAcceptance: true,
          },
        } as never;
      }
      if (invocation.tool === "t3_thread_send") {
        assert.deepEqual(invocation.arguments, wire);
        assert.lengthOf(yield* rows.pipe(Effect.orDie), 1);
        peer.reply = accepted;
        return yield* failure;
      }
      assert.strictEqual(invocation.recordLinkMetadata, false);
      assert.deepEqual(invocation.limits, { runtimeMode: "auto", interactionMode: "default" });
      assert.deepEqual(invocation.origin, {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: scope.environmentId,
        thread: { threadId: scope.thread.threadId },
      });
      if (invocation.tool === "orchestrator_capabilities")
        return {
          features: peer.supported
            ? { remoteFollowUpReceiptVersion: REMOTE_FOLLOW_UP_RECEIPT_VERSION }
            : {},
        } as never;
      assert.equal(invocation.tool, "t3_thread_send_receipt_lookup");
      assert.deepEqual(invocation.arguments, request);
      if (peer.reply === undefined) return yield* failure;
      assert.isTrue(Object.is(invocation.success, OrchestratorMcpThreadSendReceiptLookupResult));
      return (yield* decodeReply(peer.reply).pipe(Effect.mapError(() => failure))) as never;
    });
  const layer = Forwarding.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(peer.caller),
          getThreadRecords: () => Effect.succeed(idleThreadProjection(peer.caller)),
        }),
        Layer.mock(Links.PeerLinks)({
          enabled: Effect.succeed(true),
          currentGeneration: () => peer.generation,
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(Peers.PeerMcpClient)({ call }),
        Layer.succeed(SqlClient.SqlClient, sql),
        NodeCrypto.layer,
      ),
    ),
  );
  // Rebuild the service for every read to rule out an in-memory correlation.
  const service = Forwarding.PeerForwarding.pipe(Effect.provide(layer));
  const sendOptions: { expectedGeneration?: string } = {};
  const send = Effect.flatMap(service, (forwarding) =>
    forwarding
      .call(
        scope,
        OrchestratorToolkit.tools.t3_thread_send,
        input.environmentId,
        {
          ...input,
          message,
          mode: "steer",
        },
        sendOptions,
      )
      .pipe(Effect.flip),
  );
  const lookup = (caller: McpInvocationScope = scope, selector = input) =>
    Effect.flatMap(service, (forwarding) => forwarding.lookupSendReceipt(caller, selector));
  return { rows, calls, send, sendOptions, lookup, peer, sql };
});

it.effect(
  "distinguishes an unlinked destination from an unreadable or stale link before sending",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.peer.generation = Effect.succeedNone;
      assert.equal((yield* f.send).code, "invalid_request");
      f.peer.generation = Effect.fail(
        new PeerLinkError({ reason: "storage", message: "Read failed" }),
      );
      assert.equal((yield* f.send).code, "orchestration_error");
      f.peer.generation = Effect.succeedSome("link-2");
      f.sendOptions.expectedGeneration = "link-1";
      assert.equal((yield* f.send).code, "orchestration_error");
      assert.isEmpty(f.calls);
      assert.isEmpty(yield* f.rows);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "recovers a lost steer response after re-issue with only the original read operations",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      assert.equal((yield* f.send).code, "orchestration_error");
      const before = yield* f.rows;
      for (const value of [message, scope.requestNamespace, input.clientRequestId])
        assert.notInclude(JSON.stringify(before), value);
      const renewed = {
        ...scope,
        requestNamespace: "reissued",
        thread: { ...scope.thread, providerSessionId: "reissued" },
      };
      f.peer.caller = { ...f.peer.caller, runtimeMode: "full-access", title: "renamed" };
      assert.deepEqual(yield* f.lookup(renewed), { outcome: "accepted", sent });
      assert.deepEqual(f.calls, [
        "t3_thread_read",
        "t3_thread_send",
        "orchestrator_capabilities",
        "t3_thread_send_receipt_lookup",
      ]);
      assert.deepEqual(yield* f.rows, before);
      yield* f.sql`UPDATE jones_linked_send_origins SET thread_id = 'replacement'`.pipe(
        Effect.flip,
      );
      yield* f.sql`INSERT OR REPLACE INTO jones_linked_send_origins SELECT * FROM jones_linked_send_origins`.pipe(
        Effect.flip,
      );
      assert.deepEqual(yield* f.rows, before);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("keeps missing, stale and mismatched evidence unknown without replay", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.peer.preflightFailure = true;
    yield* f.send;
    assert.deepEqual(yield* f.lookup(), unknown);
    assert.isEmpty(yield* f.rows);
    assert.deepEqual(f.calls, ["t3_thread_read"]);
    f.peer.preflightFailure = false;
    yield* f.send;
    f.calls.length = 0;
    const { registryIssued: _issued, ...otherNamespace } = scope;
    assert.deepEqual(yield* f.lookup(otherNamespace), unknown);
    // Even an identical forwarding namespace cannot stand in for its owner.
    const client = {
      ...otherNamespace,
      requestNamespace: "thread:sender-thread",
      thread: undefined,
      client: { sessionId: "other-session", label: "Synthetic", access: "full-access" },
    } as const;
    assert.deepEqual(yield* f.lookup(client), unknown);
    for (const denied of [
      { ...client, client: { ...client.client, linked: true } },
      { ...scope, linkedEnvironments: false },
    ]) {
      assert.equal((yield* f.lookup(denied).pipe(Effect.flip)).code, "capability_denied");
    }
    assert.deepEqual(
      yield* f.lookup({ ...scope, environmentId: EnvironmentId.make("other-source") }),
      unknown,
    );
    assert.deepEqual(
      yield* f.lookup(scope, { ...input, environmentId: EnvironmentId.make("other-peer") }),
      unknown,
    );
    const original = f.peer.caller;
    f.peer.caller = { ...original, createdAt: DateTime.makeUnsafe("2026-12-11T12:00:00Z") };
    assert.deepEqual(yield* f.lookup(), unknown);
    assert.equal(
      (yield* f.lookup({ ...scope, capabilities: new Set() }).pipe(Effect.flip)).code,
      "capability_denied",
    );
    f.peer.caller = original;
    assert.isEmpty(f.calls);
    f.peer.supported = false;
    assert.deepEqual(yield* f.lookup(), unknown);
    assert.deepEqual(f.calls, ["orchestrator_capabilities"]);
    f.peer.supported = true;
    for (const reply of [
      undefined,
      { ...accepted, ...unknown },
      { ...accepted, version: "future" },
      { ...accepted, requestDigest: "c".repeat(64) },
      { ...accepted, clientRequestId: "different" },
      { ...accepted, environmentId: "other" },
      { ...accepted, threadId: "other" },
      { ...accepted, sent: { ...accepted.sent, threadId: "other" } },
    ]) {
      f.peer.reply = reply;
      assert.deepEqual(yield* f.lookup(), unknown);
    }
    f.peer.reply = { ...accepted, outcome: "rejected", sent: null };
    assert.deepEqual(yield* f.lookup(), { outcome: "rejected", sent: null });
    f.peer.generation = Effect.succeedSome("link-2");
    f.peer.reply = accepted;
    assert.deepEqual(yield* f.lookup(), unknown);
    assert.isTrue(
      f.calls.every(
        (name) => name === "orchestrator_capabilities" || name === "t3_thread_send_receipt_lookup",
      ),
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
