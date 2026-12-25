import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import {
  makeRetirementLedger,
  receiptMatches,
  waitsForPerson,
  WriterRetirementError,
} from "./RetirementLedger.ts";

const threadId = ThreadId.make("retiring-app-thread");
const sessionId = ProviderSessionId.make("retiring-session");
const binding: ProviderRuntimeBinding = {
  threadId,
  providerThreadId: ProviderThreadId.make("retiring-provider-thread"),
  providerSessionId: sessionId,
  providerInstanceId: ProviderInstanceId.make("source-account"),
  driver: ProviderDriverKind.make("codex"),
  nativeThreadId: "saved-native-conversation",
  runtimeGeneration: "source-generation",
};

it.effect(
  "a retained shared writer fences its app thread across session changes while preserving sibling admission",
  () =>
    Effect.gen(function* () {
      const ledger = makeRetirementLedger();
      const scope = yield* Scope.make();
      const source = {};
      const input = {
        source,
        scope,
        providerSessionId: sessionId,
        threadIds: new Set([threadId]),
        kind: "transfer" as const,
        sessionWide: false,
        bindings: [binding],
      };
      const record = ledger.retain(input);
      assert.strictEqual(ledger.retain(input), record);
      assert.isTrue(
        ledger.blocks({
          providerSessionId: ProviderSessionId.make("replacement-session"),
          threadId,
        }),
      );
      assert.isTrue(ledger.blocks({ providerSessionId: sessionId, threadId, source }));
      assert.isFalse(
        ledger.blocks({ providerSessionId: sessionId, threadId: ThreadId.make("sibling"), source }),
      );
      assert.isTrue(
        ledger.blocks({
          providerSessionId: sessionId,
          threadId: ThreadId.make("sibling"),
          source: {},
        }),
      );
      yield* ledger.complete(record);
      yield* Deferred.await(record.completion);
      assert.isFalse(ledger.blocks({ providerSessionId: sessionId, threadId, source }));
    }),
);

it.effect("late completion clears only its captured generation and scope", () =>
  Effect.gen(function* () {
    const ledger = makeRetirementLedger();
    const oldScope = yield* Scope.make();
    const newScope = yield* Scope.make();
    const old = ledger.retain({
      source: {},
      scope: oldScope,
      providerSessionId: sessionId,
      threadIds: new Set([threadId]),
      kind: "session",
      sessionWide: true,
      bindings: [binding],
    });
    const current = ledger.retain({
      source: {},
      scope: newScope,
      providerSessionId: sessionId,
      threadIds: new Set([threadId]),
      kind: "transfer",
      sessionWide: true,
      bindings: [{ ...binding, runtimeGeneration: "replacement-generation" }],
    });
    yield* ledger.completeScope(oldScope);
    yield* ledger.complete(old);
    assert.strictEqual(ledger.find(sessionId, threadId), current);
    assert.isTrue(
      ledger.blocks({
        providerSessionId: sessionId,
        threadId: ThreadId.make("new-attachment"),
        source: current.source,
      }),
    );
    yield* ledger.complete(current);
  }),
);

it.effect(
  "an unsuccessful retirement result leaves admission fenced until its captured scope finishes",
  () =>
    Effect.gen(function* () {
      const ledger = makeRetirementLedger();
      const scope = yield* Scope.make();
      const record = ledger.retain({
        source: {},
        scope,
        providerSessionId: sessionId,
        threadIds: new Set([threadId]),
        kind: "transfer",
        sessionWide: false,
        bindings: [binding],
      });
      yield* Deferred.fail(
        record.completion,
        new WriterRetirementError({
          providerSessionId: sessionId,
          cause: "retirement unavailable",
        }),
      );
      assert.isTrue(ledger.blocks({ providerSessionId: sessionId, threadId }));
      yield* ledger.completeScope(scope);
      assert.isUndefined(ledger.find(sessionId, threadId));
    }),
);

it("accepts only the exact captured source binding", () => {
  assert.isTrue(receiptMatches(binding, { ...binding }));
  for (const changed of [
    { threadId: ThreadId.make("another-app-thread") },
    { providerThreadId: ProviderThreadId.make("another-provider-thread") },
    { providerSessionId: ProviderSessionId.make("another-session") },
    { providerInstanceId: ProviderInstanceId.make("target-account") },
    { driver: ProviderDriverKind.make("claudeAgent") },
    { nativeThreadId: "another-native-conversation" },
    { runtimeGeneration: "another-generation" },
  ])
    assert.isFalse(receiptMatches(binding, { ...binding, ...changed }));
});

it.effect(
  "account-transfer fences follow the conversation, while the runtime marker survives every completion path",
  () =>
    Effect.gen(function* () {
      for (const finish of ["complete", "failed", "scope"] as const) {
        const ledger = makeRetirementLedger();
        const source = {};
        const scope = yield* Scope.make();
        const record = ledger.retain({
          source,
          scope,
          providerSessionId: sessionId,
          threadIds: new Set([threadId]),
          kind: "transfer",
          sessionWide: false,
          bindings: [binding],
          conversationKey: "K",
        });
        const target = { providerSessionId: ProviderSessionId.make("target"), threadId };
        assert.isTrue(ledger.retiredWriter(source, threadId));
        assert.isFalse(ledger.retiredWriter({}, threadId));
        assert.isFalse(ledger.retiredWriter(source, ThreadId.make("sibling")));
        assert.isTrue(ledger.blocks({ ...target, destinationKey: "K" }));
        assert.isTrue(ledger.blocks(target));
        assert.isFalse(ledger.blocks({ ...target, destinationKey: "unrelated" }));
        assert.deepEqual(ledger.pendingConversation(threadId, "K"), [record]);
        assert.deepEqual(ledger.pendingConversation(threadId, undefined), [record]);
        assert.deepEqual(ledger.pendingConversation(threadId, "unrelated"), []);
        if (finish === "failed")
          yield* Deferred.fail(
            record.completion,
            new WriterRetirementError({ providerSessionId: sessionId, cause: "proof failed" }),
          );
        else if (finish === "scope") yield* ledger.completeScope(scope);
        else yield* ledger.complete(record);
        assert.isTrue(ledger.retiredWriter(source, threadId));
        if (finish === "failed") assert.isTrue(ledger.blocks({ ...target, destinationKey: "K" }));
      }
      const ledger = makeRetirementLedger();
      const source = {};
      ledger.retain({
        source,
        scope: yield* Scope.make(),
        providerSessionId: sessionId,
        threadIds: new Set([threadId]),
        kind: "session",
        sessionWide: true,
        bindings: [],
      });
      assert.isFalse(ledger.retiredWriter(source, threadId));
      assert.isTrue(
        ledger.blocks({
          providerSessionId: ProviderSessionId.make("different"),
          threadId,
          destinationKey: "unrelated",
        }),
      );
      assert.deepEqual(ledger.pendingConversation(threadId, "K"), []);
    }),
);

it.effect(
  "an unfinished retirement keeps its session and its thread from being proved writer-free",
  () =>
    Effect.gen(function* () {
      const ledger = makeRetirementLedger();
      const scope = yield* Scope.make();
      const sibling = ThreadId.make("sibling");
      const elsewhere = ProviderSessionId.make("replacement-session");
      assert.isFalse(ledger.pendingFor({ providerSessionId: sessionId, threadId }));
      // A closing session runtime has no bindings, only the threads attached when it left.
      const closing = ledger.retain({
        source: {},
        scope,
        providerSessionId: sessionId,
        threadIds: new Set([threadId]),
        kind: "session",
        sessionWide: true,
        bindings: [],
      });
      assert.isTrue(ledger.pendingFor({ providerSessionId: sessionId, threadId: sibling }));
      assert.isTrue(ledger.pendingFor({ providerSessionId: elsewhere, threadId }));
      assert.isFalse(ledger.pendingFor({ providerSessionId: elsewhere, threadId: sibling }));
      yield* ledger.completeScope(scope);
      assert.isTrue(yield* Deferred.isDone(closing.completion));
      assert.isFalse(ledger.pendingFor({ providerSessionId: sessionId, threadId }));
    }),
);

it.effect("only a teardown that can still finish is worth waiting for", () =>
  Effect.gen(function* () {
    const ledger = makeRetirementLedger();
    const retain = (scope: Scope.Closeable, kind: "session" | "opening" | "transfer") =>
      ledger.retain({
        source: {},
        scope,
        providerSessionId: sessionId,
        threadIds: new Set([threadId]),
        kind,
        sessionWide: true,
        bindings: [],
      });
    const failedScope = yield* Scope.make();
    const closing = retain(yield* Scope.make(), "session");
    const opening = retain(yield* Scope.make(), "opening");
    retain(yield* Scope.make(), "transfer");
    retain(failedScope, "session");
    ledger.markUnprovable(failedScope);
    assert.deepEqual(ledger.pendingClosures(threadId), [closing, opening]);
    assert.deepEqual(ledger.pendingClosures(ThreadId.make("sibling")), []);
    yield* ledger.complete(closing);
    yield* ledger.complete(opening);
    assert.deepEqual(ledger.pendingClosures(threadId), []);
    assert.isTrue(
      ledger.blocks({ providerSessionId: ProviderSessionId.make("different"), threadId }),
      "an unprovable writer stays fenced",
    );
    assert.isTrue(ledger.pendingForThread(threadId));
    assert.isFalse(ledger.pendingForThread(ThreadId.make("sibling")));
  }),
);

it.effect("an abandoned writer stops holding its thread but still fences its own session", () =>
  Effect.gen(function* () {
    const ledger = makeRetirementLedger();
    const source = {};
    const sibling = ThreadId.make("sibling");
    ledger.retain({
      source,
      scope: yield* Scope.make(),
      providerSessionId: sessionId,
      threadIds: new Set([threadId, sibling]),
      kind: "session",
      sessionWide: true,
      bindings: [],
    });
    const elsewhere = ProviderSessionId.make("different");
    ledger.abandon({ providerSessionId: sessionId, threadId, live: undefined });
    assert.isFalse(ledger.blocks({ providerSessionId: elsewhere, threadId }));
    assert.isFalse(ledger.pendingForThread(threadId));
    assert.isTrue(ledger.blocks({ providerSessionId: sessionId, threadId }));
    assert.isTrue(ledger.retiredWriter(source, threadId));
    // One person's answer about one thread says nothing about the others.
    assert.isTrue(ledger.pendingForThread(sibling));
    assert.isFalse(ledger.abandoned(source, sibling));
  }),
);

it.effect("only a question that is still open waits for a person", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const waits = (status: "pending" | "resolved" | "cancelled") =>
      waitsForPerson({
        type: "runtime_request.updated",
        driver: binding.driver,
        runtimeRequest: {
          id: RuntimeRequestId.make("request"),
          nodeId: NodeId.make("node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: status === "pending" ? null : now,
        },
      });
    assert.isTrue(waits("pending"));
    // How an old agent's question ended is still recorded.
    assert.isFalse(waits("resolved"));
    assert.isFalse(waits("cancelled"));
  }),
);
