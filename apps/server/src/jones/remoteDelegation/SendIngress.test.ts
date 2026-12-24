import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  LINKED_SEND_RECEIPT_VERSION,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { threadSendIdentity } from "../threadResultDependencies/RemoteRequestProtocol.ts";
import { fixture as parentFixture } from "../taskContinuation/testkit.ts";
import * as Ingress from "./SendIngress.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Fixture from "../threadResultDependencies/testkit.ts";
import { runtime } from "../threadResultDependencies/runtimeTestkit.ts";
import { IncomingLinkedMessage } from "../peerTransport/LinkedMessageOrigin.ts";
import { canonicalSendArguments } from "./shared.ts";
import { sha256Hex } from "../testing/PinnedFixtures.testkit.ts";

const fixture = Effect.gen(function* () {
  const base = parentFixture();
  const scope: McpInvocationScope = {
    ...base.scope,
    thread: undefined,
    requestNamespace: "authenticated-peer-namespace",
    client: {
      sessionId: "authenticated-link-session",
      label: "Peer",
      access: "full-access",
      linked: true,
      remoteOrigin: {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: "origin-peer",
        thread: { threadId: "parent" },
        linkSessionId: "authenticated-link-session",
      },
    },
  };
  const input: Ingress.SendInput = {
    threadId: ThreadId.make("receiver-child"),
    message: "follow up",
    clientRequestId: "fwd:original-stable-key",
    mode: "queue",
    expectedThreadCreatedAt: "2026-11-16T00:00:00.000Z",
  };
  const key = input.clientRequestId!;
  const identity = {
    ...threadSendIdentity(scope.requestNamespace, key),
    key,
    link: "original-link",
  };
  const sent: OrchestratorMcpThreadSendResult = {
    threadId: input.threadId,
    messageId: identity.messageId,
    runId: RunId.make("original-accepted-run"),
    status: "starting",
    delivery: "queued",
  };
  const captures: Ingress.SendCapture[] = [];
  const lookups: Array<Ingress.ReceiptLookupInput & { originNamespace: string }> = [];
  let known: OrchestratorMcpThreadSendResult | undefined;
  let operations = 0;
  const owner: Ingress.SendIngressPorts = {
    remoteSendReceipts: {
      guardPreparation: (_id, effect) => effect,
      withSendCommit: (capture, operation) =>
        Effect.gen(function* () {
          captures.push({ ...capture });
          // The actual core port validates/freeze-captures and returns the original
          // receipt even if today's operation fails. Its SQL/lock proof stays core's.
          if (known !== undefined) return known;
          operations++;
          // The core returns the receipt it recorded for this capture, not the operation's own value.
          yield* operation;
          return sent;
        }),
      lookup: (request) =>
        Effect.sync(() => {
          lookups.push(request);
          return known === undefined
            ? { outcome: "unknown" as const, sent: null }
            : { outcome: "accepted" as const, sent: known };
        }),
    },
  };
  const service = yield* Ingress.make(owner);
  return {
    scope,
    input,
    identity,
    sent,
    captures,
    lookups,
    service,
    operation: Effect.succeed(sent),
    operations: () => operations,
    accept: () => {
      known = sent;
    },
  };
});

it.effect(
  "captures the authenticated namespace, original key/message and canonical final argument digest",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      assert.deepEqual(yield* f.service.commit(f.scope, f.input, f.identity, f.operation), f.sent);
      const original = f.captures[0]!;
      assert.equal(original.originNamespace, f.scope.requestNamespace);
      assert.equal(original.clientRequestId, f.input.clientRequestId);
      assert.equal(original.messageId, f.identity.messageId);
      assert.equal(original.threadId, f.input.threadId);
      assert.equal(original.expectedThreadCreatedAt, f.input.expectedThreadCreatedAt);
      assert.isUndefined(original.linkedPeer);
      assert.match(original.requestDigest, /^[a-f0-9]{64}$/);
      const reordered = {
        expectedThreadCreatedAt: f.input.expectedThreadCreatedAt!,
        mode: f.input.mode!,
        message: f.input.message,
        threadId: f.input.threadId,
        clientRequestId: f.input.clientRequestId!,
      };
      yield* f.service.commit(
        f.scope,
        { ...reordered, environmentId: EnvironmentId.make("routing-only") },
        f.identity,
        f.operation,
      );
      assert.equal(f.captures[1]?.requestDigest, original.requestDigest);
      yield* f.service.commit(
        f.scope,
        { ...f.input, message: "different" },
        f.identity,
        f.operation,
      );
      assert.notEqual(f.captures[2]?.requestDigest, original.requestDigest);
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("missing core receipt port or unauthenticated origin refuses before the operation", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const absent = yield* Ingress.make({});
    assert.equal(
      (yield* absent.commit(f.scope, f.input, f.identity, f.operation).pipe(Effect.result))._tag,
      "Failure",
    );
    const stale = {
      ...f.scope,
      client: { ...f.scope.client!, sessionId: "replaced-link-session" },
    };
    assert.equal(
      (yield* f.service.commit(stale, f.input, f.identity, f.operation).pipe(Effect.result))._tag,
      "Failure",
    );
    assert.equal(f.operations(), 0);
    assert.equal(f.captures.length, 0);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "a caller namespace or changed key cannot replace the authenticated command identity",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const forged = {
        ...f.identity,
        ...threadSendIdentity("caller-supplied-namespace", f.identity.key),
      };
      assert.equal(
        (yield* f.service.commit(f.scope, f.input, forged, f.operation).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.equal(
        (yield* f.service
          .commit(f.scope, { ...f.input, clientRequestId: "changed-key" }, f.identity, f.operation)
          .pipe(Effect.result))._tag,
        "Failure",
      );
      assert.equal(f.operations(), 0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "accepted replay returns original exact run/message even when today's target operation fails",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.accept();
      const replay = yield* f.service.commit(
        f.scope,
        f.input,
        f.identity,
        Effect.fail("target deleted or replaced"),
      );
      assert.deepEqual(replay, f.sent);
      assert.equal(f.operations(), 0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("ordinary local sends preserve their operation without a linked receipt owner", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const local = yield* Ingress.make({});
    const scope = parentFixture().scope;
    assert.deepEqual(yield* local.commit(scope, f.input, f.identity, f.operation), f.sent);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("read-only lookup uses only authenticated namespace and absence remains unknown", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const input = {
      threadId: f.input.threadId,
      clientRequestId: f.identity.key,
      requestDigest: "a".repeat(64),
    };
    const unknown = yield* f.service.lookup(f.scope, input);
    assert.equal(unknown.outcome, "unknown");
    assert.isNull(unknown.sent);
    assert.equal(f.lookups[0]?.originNamespace, f.scope.requestNamespace);
    f.accept();
    const accepted = yield* f.service.lookup(f.scope, input);
    assert.equal(accepted.outcome, "accepted");
    assert.equal(accepted.sent?.messageId, f.sent.messageId);
    assert.equal(accepted.sent?.runId, f.sent.runId);
    const stale = { ...f.scope, client: { ...f.scope.client!, sessionId: "different-session" } };
    const absent = yield* Ingress.make({});
    for (const lookup of [f.service.lookup(stale, input), absent.lookup(f.scope, input)]) {
      const failure = yield* lookup.pipe(Effect.flip);
      assert.equal(failure.code, "capability_denied");
      assert.include(failure.message, "original send outcome is unknown");
    }
    assert.equal(f.operations(), 0);
    assert.equal(f.lookups.length, 2);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("only the negotiated ordinary lookup certifies a real permanent dispatch rejection", () =>
  Effect.gen(function* () {
    const f = yield* Fixture.seed;
    const { scope } = yield* fixture;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ingress = yield* Ingress.make(orchestrator);
    const key = `fwd:${"1".repeat(64)}`;
    const identity = threadSendIdentity(scope.requestNamespace, key);
    const input = {
      threadId: f.receiver.id,
      clientRequestId: key,
      message: "synthetic steer",
      mode: "steer",
    } as const;
    const request = {
      threadId: input.threadId,
      clientRequestId: key,
      requestDigest: sha256Hex(canonicalSendArguments(input)),
    };
    const query = { ...request, receiptVersion: LINKED_SEND_RECEIPT_VERSION } as const;
    const capabilities = yield* ingress.capabilities(scope);
    assert.deepInclude(capabilities, { linkedSendReceiptVersion: LINKED_SEND_RECEIPT_VERSION });
    const send = (targetRunId: RunId) =>
      ingress
        .commit(
          scope,
          input,
          { ...identity, key, link: "synthetic" },
          orchestrator
            .dispatch({
              ...identity,
              type: "message.dispatch",
              threadId: f.receiver.id,
              text: input.message,
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(
              Effect.provideService(IncomingLinkedMessage, true),
              Effect.andThen(Effect.die("The missing target must not accept the steer")),
            ),
        )
        .pipe(Effect.flip);
    assert.equal((yield* ingress.lookup(scope, query)).outcome, "unknown");
    yield* send(RunId.make("vanished"));
    const before = yield* f.sink.latestSequence();
    assert.equal((yield* ingress.lookup(scope, request)).outcome, "unknown");
    const proof = yield* ingress.lookup(scope, query);
    assert.deepEqual(proof, {
      ...request,
      version: LINKED_SEND_RECEIPT_VERSION,
      environmentId: scope.environmentId,
      outcome: "rejected",
      sent: null,
    });
    const origin = scope.client!.remoteOrigin!;
    for (const remoteOrigin of [
      { ...origin, environmentId: "other" },
      { ...origin, thread: { threadId: "other" } },
      { ...origin, linkSessionId: "rotated" },
    ]) {
      const changed = {
        ...scope,
        client: { ...scope.client!, sessionId: remoteOrigin.linkSessionId, remoteOrigin },
      };
      assert.equal((yield* ingress.lookup(changed, query)).outcome, "unknown");
    }
    const absent = yield* Ingress.make({
      remoteSendReceipts: {
        ...orchestrator.remoteSendReceipts,
        linked: undefined,
        lookup: () => Effect.die("v2 must never fall back to a v1 denial"),
      },
    });
    assert.equal((yield* absent.lookup(scope, query)).outcome, "unknown");
    assert.equal(yield* f.sink.latestSequence(), before);
    yield* send(f.receiverRun.id);
    assert.deepEqual(yield* ingress.lookup(scope, query), proof);
    assert.equal(yield* f.sink.latestSequence(), before);
  }).pipe(Effect.provide(Layer.merge(runtime, NodeCrypto.layer))),
);
