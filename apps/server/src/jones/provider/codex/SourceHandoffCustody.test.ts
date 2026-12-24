import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  answer,
  model,
  nativeItemRef,
  node,
  profile,
  recorded,
  summary,
  turn,
  makeSourceHandoffFixture as makeHarness,
} from "./SourceHandoffCustody.testkit.ts";

it.effect("requires exact source acknowledgement, native terminal and accepted intent", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    h.custody.terminal(turn, true);
    h.custody.acknowledge({ ...turn, attemptId: RunAttemptId.make("different-attempt") });
    h.custody.terminal(turn, true);
    expect(yield* h.custody.author(turn, recorded)).toBeNull();
    h.custody.acknowledge(turn);
    h.custody.terminal({ ...turn, nativeTurnId: "different-turn" }, true);
    expect(yield* h.custody.author(turn, recorded)).toBeNull();
    expect(h.accessKeys).toEqual([]);
    h.custody.terminal(turn, true);
    const differentBindings = {
      environmentId: EnvironmentId.make("another-environment"),
      instanceId: ProviderInstanceId.make("another-instance"),
      sessionId: ProviderSessionId.make("another-session"),
      generation: "another-generation",
      threadId: ThreadId.make("another-thread"),
      providerThreadId: ProviderThreadId.make("another-provider-thread"),
      nativeThreadId: "another-native-thread",
      runId: RunId.make("another-run"),
      attemptId: RunAttemptId.make("another-attempt"),
      rootNodeId: NodeId.make("another-node"),
      providerTurnId: ProviderTurnId.make("another-provider-turn"),
      nativeTurnId: "another-native-turn",
    } satisfies typeof turn;
    for (const [key, value] of Object.entries(differentBindings)) {
      expect(yield* h.custody.author({ ...turn, [key]: value }, recorded), key).toBeNull();
    }
    expect(h.requests).toEqual([]);
    expect(yield* h.custody.author(turn, recorded)).toEqual({
      text: summary,
      sourceItemIds: [answer.id],
    });
  }),
);

it.effect(
  "uses one tool-free request with the original model and successfully renewed profile",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.completed();
      const later = { ...answer, runId: RunId.make("later-run"), text: "Later private message" };
      const related = { ...answer, nodeId: NodeId.make("child-answer"), text: "Child response" };
      const uncertain = { ...answer, providerTurnId: null, text: "Unproved response" };
      const attachment = { ...answer, text: "![private](/api/attachments/secret)" };
      const tool = {
        ...answer,
        type: "command_execution" as const,
        input: "Tool command",
        output: "Tool output",
        exitCode: 0,
      };
      const material = {
        items: [...recorded.items, later, related, uncertain, attachment, tool],
        nodes: recorded.nodes,
      };
      const outcomes = yield* Effect.all(
        [h.custody.author(turn, material), h.custody.author(turn, material)],
        { concurrency: "unbounded" },
      );
      expect(outcomes).toEqual([{ text: summary, sourceItemIds: [answer.id] }, null]);
      expect(h.accessKeys).toEqual([profile]);
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]?.token).toBe("Bearer renewed-synthetic-token");
      const body = JSON.parse(h.requests[0]!.body);
      expect(body).toMatchObject({ model, store: false, tools: [], tool_choice: "none" });
      expect(body.input[0].content[0].text.split("\n\n").at(-1)).toBe(
        JSON.stringify([answer.text]),
      );
      expect(h.requests[0]?.body).not.toContain(profile);
      expect(h.requests[0]?.body).not.toContain(turn.nativeTurnId);
    }),
);

it.effect(
  "sends no transcript after reconnect, replacement, unknown profile or incomplete terminal",
  () =>
    Effect.gen(function* () {
      const stale = yield* makeHarness();
      stale.completed();
      stale.reconnect();
      expect(yield* stale.custody.author(turn, recorded)).toBeNull();
      expect(stale.accessKeys).toEqual([profile]);
      expect(stale.requests).toEqual([]);

      const replaced = yield* makeHarness();
      replaced.completed();
      replaced.replaceProducer();
      expect(yield* replaced.custody.author(turn, recorded)).toBeNull();
      expect(replaced.accessKeys).toEqual([]);
      expect(replaced.requests).toEqual([]);
      replaced.enable();
      expect(yield* replaced.custody.author(turn, recorded)).toBeNull();
      expect(replaced.requests).toEqual([]);

      const unknown = yield* makeHarness({ launchProfileKey: "" });
      unknown.completed();
      expect(yield* unknown.custody.author(turn, recorded)).toBeNull();
      expect(unknown.requests).toEqual([]);

      const failed = yield* makeHarness();
      failed.custody.acknowledge(turn);
      failed.custody.terminal(turn, false);
      failed.custody.terminal(turn, true);
      expect(yield* failed.custody.author(turn, recorded)).toBeNull();
      expect(failed.requests).toEqual([]);
    }),
);

it.effect("rechecks producer custody after profile access and before transcript dispatch", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* makeHarness({
      accessBarrier: Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      ),
    });
    h.completed();
    const author = yield* h.custody.author(turn, recorded).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    h.replaceProducer();
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(author)).toBeNull();
    expect(h.requests).toEqual([]);
  }),
);

it.effect("strong references without native IDs cannot authorize a POST", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    h.completed();
    const missingId = { ...nativeItemRef, nativeId: null };
    expect(
      yield* h.custody.author(turn, {
        items: [{ ...answer, nativeItemRef: missingId }],
        nodes: [{ ...node, nativeItemRef: missingId }],
      }),
    ).toBeNull();
    expect(h.requests).toEqual([]);
  }),
);

it.effect.each(["deadline", "revocation", "replacement"] as const)(
  "sends zero bytes when transport is paused after credential validation and loses %s",
  (loss) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeHarness({
        transportBarrier: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.uninterruptible,
        ),
      });
      h.completed();
      const author = yield* h.custody.author(turn, recorded).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      expect(h.accessKeys).toEqual([profile]);
      if (loss === "deadline") yield* TestClock.adjust("4 seconds");
      else if (loss === "revocation") h.reconnect();
      else h.replaceProducer();
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(author)).toBeNull();
      expect(h.requests).toEqual([]);
      expect(yield* h.custody.author(turn, recorded)).toBeNull();
    }),
);

it.effect.each(["access", "response"] as const)(
  "falls back at the deadline during late %s",
  (phase) =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const late = async () => {
        entered.resolve();
        await release.promise;
        finished.resolve();
      };
      const h = yield* makeHarness(
        phase === "access"
          ? { accessBarrier: Effect.promise(late).pipe(Effect.uninterruptible) }
          : { responseBarrier: late },
      );
      h.completed();
      const author = yield* h.custody.author(turn, recorded).pipe(Effect.forkChild);
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust("4 seconds");
      expect(yield* Fiber.join(author)).toBeNull();
      release.resolve();
      yield* Effect.promise(() => finished.promise);
      expect(yield* h.custody.author(turn, recorded)).toBeNull();
      expect(h.requests).toHaveLength(phase === "access" ? 0 : 1);
    }),
);

it.effect("closes the one-shot request when the handoff is interrupted", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* makeHarness({
      accessBarrier: Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.uninterruptible,
      ),
    });
    h.completed();
    const author = yield* h.custody.author(turn, recorded).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(author);
    expect(Exit.isFailure(yield* Fiber.await(author))).toBe(true);
    yield* Deferred.succeed(release, undefined);
    expect(yield* h.custody.author(turn, recorded)).toBeNull();
    expect(h.requests).toEqual([]);
  }),
);

it.effect.each([
  "",
  "{",
  '{"summary":" "}',
  '{"summary":"valid","unexpected":true}',
  JSON.stringify({ summary: "界".repeat(600) }),
])("rejects invalid or oversized summaries", (responseText) =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ responseText });
    h.completed();
    expect(yield* h.custody.author(turn, recorded)).toBeNull();
    expect(h.requests).toHaveLength(1);
    expect(yield* h.custody.author(turn, recorded)).toBeNull();
    expect(h.requests).toHaveLength(1);
  }),
);

it.effect("keeps empty, unproved and over-budget source material off the transport", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    h.completed();
    expect(yield* h.custody.author(turn, { items: [answer], nodes: [] })).toBeNull();
    const large = yield* makeHarness();
    large.completed();
    expect(
      yield* large.custody.author(turn, {
        ...recorded,
        items: [{ ...answer, text: "界".repeat(4_001) }],
      }),
    ).toBeNull();
    expect([...h.requests, ...large.requests]).toEqual([]);
  }),
);
