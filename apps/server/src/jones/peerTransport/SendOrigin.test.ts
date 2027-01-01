import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { LinkedSendReceiptInput } from "@t3tools/contracts/jones/linkedSendReceipt";
import {
  LINKED_SEND_RECEIPT_VERSION,
  LinkedSendPeerReceipt,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendReceiptLookupResult,
  REMOTE_FOLLOW_UP_RECEIPT_VERSION,
} from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  McpInvocationScope,
  McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { layerWorkspace } from "../orchestration/ProviderTurnStart.testkit.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { makeRemoteSendReceiptStore } from "../orchestration/RemoteSendReceiptStore.ts";
import linkedSendRejections from "../persistence/Migrations/194_JonesLinkedSendRejections.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { writeAcceptedSendReceipt } from "../remoteAdmissionIntegration/receiver.testkit.ts";
import {
  p1Owner,
  p1Scope,
  p1Services,
  receiverP1Layer,
} from "../remoteAdmissionIntegration/receiverP1.testkit.ts";
import { sha256Hex } from "../testing/PinnedFixtures.testkit.ts";
import { canonicalSendArguments } from "../remoteDelegation/shared.ts";
import { threadSendIdentity } from "../threadResultDependencies/RemoteRequestProtocol.ts";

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
const decodeLinkedReply = Schema.decodeUnknownEffect(LinkedSendPeerReceipt);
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
    linkedVersion: undefined as string | undefined,
    preflightFailure: false,
    dispatch: Effect.void as Effect.Effect<unknown, OrchestratorMcpFailure>,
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
        yield* peer.dispatch;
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
            ? {
                remoteFollowUpReceiptVersion: REMOTE_FOLLOW_UP_RECEIPT_VERSION,
                linkedSendReceiptVersion: peer.linkedVersion,
              }
            : {},
        } as never;
      assert.equal(invocation.tool, "t3_thread_send_receipt_lookup");
      if (peer.linkedVersion === LINKED_SEND_RECEIPT_VERSION) {
        assert.deepEqual(invocation.arguments, { ...request, receiptVersion: peer.linkedVersion });
        assert.isTrue(Object.is(invocation.success, LinkedSendPeerReceipt));
        return (yield* decodeLinkedReply(peer.reply).pipe(Effect.mapError(() => failure))) as never;
      }
      assert.deepEqual(invocation.arguments, request);
      if (peer.reply === undefined) return yield* failure;
      assert.isTrue(Object.is(invocation.success, OrchestratorMcpThreadSendReceiptLookupResult));
      return (yield* decodeReply(peer.reply).pipe(Effect.mapError(() => failure))) as never;
    });
  const unexpected = () => Effect.die("Receipt lookup must not resolve or mutate a link");
  const layer = Forwarding.layer.pipe(
    Layer.updateService(Threads.ThreadManagementService, (threads) => ({
      ...threads,
      getThreadShell: () => Effect.succeed(peer.caller),
      getThreadRecords: () => Effect.succeed(idleThreadProjection(peer.caller)),
    })),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(scope.environmentId),
          getDescriptor: Effect.die("Send receipt lookups do not list linked environments."),
        }),
        liveThreadsLayer,
        layerWorkspace,
        Layer.succeed(Links.PeerLinks, {
          enabled: Effect.succeed(true),
          currentGeneration: () => peer.generation,
          list: Effect.succeed([]),
          names: Effect.succeed([]),
          link: unexpected,
          linkUnlessLinked: unexpected,
          describe: unexpected,
          get: unexpected,
          unlink: unexpected,
          resolve: unexpected,
          recordOutcome: unexpected,
          recordExpiry: unexpected,
        }),
        Layer.succeed(Peers.PeerMcpClient, { call }),
        Layer.succeed(SqlClient.SqlClient, sql),
        NodeCrypto.layer,
      ),
    ),
  );
  // Rebuild the service for every read to rule out an in-memory correlation.
  // Building it can only fail on fixture setup, so a test reads just the service's own failures.
  const service = Forwarding.PeerForwarding.pipe(Effect.provide(layer), Effect.orDie);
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

it.effect("a denied retry cannot rule out late acceptance of an unscreened SEND", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const receiver = yield* Layer.build(receiverP1Layer);
    const { sql, intake } = yield* p1Services.pipe(Effect.provide(receiver));
    const receipts = makeRemoteSendReceiptStore(sql, makeJonesTablePresence(sql));
    // The minimal admission fixture predates the receiver's ordinary SEND proof table.
    assert.isFalse(yield* receipts.linked.available);
    yield* linkedSendRejections.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, created_at TEXT)`;
    assert.isTrue(yield* receipts.linked.available);
    const sender = {
      ...p1Scope,
      environmentId: input.environmentId,
      client: {
        ...p1Scope.client!,
        remoteOrigin: {
          ...p1Scope.client!.remoteOrigin!,
          thread: { threadId: scope.thread.threadId },
        },
      },
    };
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let dispatched = 0;
    intake.register(
      "t3_thread_send",
      () =>
        Effect.gen(function* () {
          dispatched++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return yield* writeAcceptedSendReceipt(sql, sender.requestNamespace, wire).pipe(
            Effect.orDie,
          );
        }),
      () => Effect.succeed({ receiverResolvedTarget: "synthetic" }),
    );
    f.peer.dispatch = intake.invoke("t3_thread_send", wire, sender);
    const lookup = (version?: typeof LINKED_SEND_RECEIPT_VERSION) =>
      Effect.gen(function* () {
        const query = {
          ...request,
          originNamespace: sender.requestNamespace,
          linkSessionId: sender.client.sessionId,
        };
        f.peer.linkedVersion = version;
        const receipt =
          version === undefined
            ? yield* receipts.lookup(query)
            : yield* receipts.linked.lookup(query, {
                linkSessionId: sender.client.sessionId,
                sourceEnvironmentId: sender.client.remoteOrigin.environmentId,
                sourceThreadId: scope.thread.threadId,
                destinationId: input.environmentId,
              });
        f.peer.reply = {
          ...accepted,
          ...receipt,
          version: version ?? REMOTE_FOLLOW_UP_RECEIPT_VERSION,
        };
        return yield* f.lookup();
      });

    yield* sql`UPDATE jones_remote_admission_policy SET policy_json=json_set(policy_json,'$.enabled',json('false'))`;
    const first = yield* f.send.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* sql`UPDATE jones_remote_admission_policy SET policy_json=json_set(policy_json,'$.enabled',json('true'))`;
    const held = yield* f.send;
    assert.equal(held.code, "remote_admission_pending");
    const { id, bindingDigest } = held.remoteAdmission!;
    const denied = yield* intake.decide({ id, bindingDigest, decision: "deny" }, p1Owner);
    assert.equal(denied.status, "denied");
    const pending = yield* lookup();
    const pendingV2 = yield* lookup(LINKED_SEND_RECEIPT_VERSION);
    yield* Deferred.succeed(release, undefined);
    assert.equal((yield* Fiber.join(first)).code, "orchestration_error");
    const recovered = yield* lookup();
    assert.deepEqual(pendingV2, unknown);
    assert.deepEqual(yield* lookup(LINKED_SEND_RECEIPT_VERSION), recovered);
    assert.deepEqual(pending, unknown);
    assert.deepEqual(recovered, {
      outcome: "accepted",
      sent: {
        messageId: threadSendIdentity(sender.requestNamespace, forwarded).messageId,
        runId: RunId.make("synthetic-run"),
        status: "queued",
        delivery: "queued",
      },
    });
    assert.equal(dispatched, 1);
    assert.lengthOf(
      f.calls.filter((tool) => tool === "t3_thread_send"),
      2,
    );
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
      { ...accepted, outcome: "rejected", sent: null },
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

it.effect("requires negotiated message-only proof and never resends after refusal", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.send;
    f.calls.length = 0;
    const version = LINKED_SEND_RECEIPT_VERSION;
    const rejected = { ...accepted, version, outcome: "rejected", sent: null };
    f.peer.reply = rejected;
    assert.deepEqual(yield* f.lookup(), unknown);
    f.peer.linkedVersion = version;
    assert.deepEqual(yield* f.lookup(), {
      outcome: "rejected",
      sent: null,
      notice:
        "This message was permanently rejected and was never delivered. Workspace changes or other work may have occurred. Do not resend.",
    });
    for (const reply of [
      { ...rejected, version: REMOTE_FOLLOW_UP_RECEIPT_VERSION },
      { ...rejected, requestDigest: "b".repeat(64) },
      { ...rejected, clientRequestId: "other" },
      { ...rejected, environmentId: "other" },
      { ...rejected, threadId: "other" },
      { ...rejected, sent },
      { ...rejected, unrecognized: true },
    ]) {
      f.peer.reply = reply;
      assert.deepEqual(yield* f.lookup(), unknown);
    }
    f.peer.reply = { ...accepted, version };
    assert.deepEqual(yield* f.lookup(), { outcome: "accepted", sent });
    f.peer.reply = rejected;
    f.peer.generation = Effect.succeedSome("new-link");
    assert.deepEqual(yield* f.lookup(), unknown);
    assert.isTrue(
      f.calls.every(
        (tool) => tool === "orchestrator_capabilities" || tool === "t3_thread_send_receipt_lookup",
      ),
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
