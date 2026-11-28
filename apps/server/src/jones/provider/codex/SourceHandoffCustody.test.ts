import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient } from "effect/http";

import { makeSourceHandoffCustody } from "./SourceHandoffCustody.ts";

const source = {
  environmentId: EnvironmentId.make("source-environment"),
  instanceId: ProviderInstanceId.make("source-instance"),
  sessionId: ProviderSessionId.make("source-session"),
  generation: "source-generation",
  threadId: ThreadId.make("source-thread"),
  providerThreadId: ProviderThreadId.make("source-provider-thread"),
  nativeThreadId: "source-native-thread",
  runId: RunId.make("source-run"),
  attemptId: RunAttemptId.make("source-attempt"),
  rootNodeId: NodeId.make("source-root"),
};
const turn = {
  ...source,
  providerTurnId: ProviderTurnId.make("source-provider-turn"),
  nativeTurnId: "source-native-turn",
};
const now = DateTime.makeUnsafe("2026-11-28T12:00:00Z");
const nativeItemRef = {
  driver: ProviderDriverKind.make("codex"),
  nativeId: "source-native-answer",
  strength: "strong" as const,
};
const node: OrchestrationV2ExecutionNode = {
  id: NodeId.make("source-answer"),
  threadId: source.threadId,
  runId: source.runId,
  parentNodeId: source.rootNodeId,
  rootNodeId: source.rootNodeId,
  providerThreadId: source.providerThreadId,
  providerTurnId: turn.providerTurnId,
  nativeItemRef,
  kind: "assistant_message",
  status: "completed",
  countsForRun: false,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: now,
  completedAt: now,
};
const answer = {
  id: TurnItemId.make("source-answer"),
  threadId: source.threadId,
  runId: source.runId,
  nodeId: node.id,
  providerThreadId: source.providerThreadId,
  providerTurnId: turn.providerTurnId,
  nativeItemRef,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "assistant_message",
  messageId: MessageId.make("source-answer"),
  text: "Recorded source answer",
  streaming: false,
} satisfies OrchestrationV2TurnItem;
const recorded = { items: [answer], nodes: [node] };
const model = "synthetic-source-model";
const profile = "original-synthetic-profile";
const summary = "Keep the existing storage layout.";

const makeHarness = Effect.fnUntraced(function* (options?: {
  readonly accessBarrier?: Effect.Effect<void>;
  readonly transportBarrier?: Effect.Effect<void>;
  readonly responseBarrier?: () => Promise<void>;
  readonly responseText?: string;
  readonly launchProfileKey?: string;
}) {
  const requests: Array<{ readonly token: string | undefined; readonly body: string }> = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    if (!(init?.body instanceof Uint8Array)) throw new Error("Expected a JSON request");
    requests.push({
      token: new Headers(init.headers).get("authorization") ?? undefined,
      body: new TextDecoder().decode(init.body),
    });
    await options?.responseBarrier?.();
    const response = {
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: options?.responseText ?? JSON.stringify({ summary }) },
            ],
          },
        ],
      },
    };
    return new Response(`data: ${JSON.stringify(response)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const http = (yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))).pipe(
    HttpClient.mapRequestEffect((request) =>
      (options?.transportBarrier ?? Effect.void).pipe(Effect.as(request)),
    ),
  );
  const accessKeys: Array<string> = [];
  let selected = profile;
  let current = true;
  const custody = yield* makeSourceHandoffCustody({
    source,
    launchProfileKey: options?.launchProfileKey ?? profile,
    sentModel: model,
    isCurrent: () => current,
    isIdle: () => true,
    withProfileAccess: (key, use) =>
      Effect.gen(function* () {
        accessKeys.push(key);
        yield* options?.accessBarrier ?? Effect.void;
        if (key !== selected) return yield* Effect.fail("profile changed");
        return yield* use({ accessToken: "renewed-synthetic-token" }, () => key === selected);
      }),
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return {
    custody,
    completed: () => {
      custody.acknowledge(turn);
      custody.terminal(turn, true);
    },
    replaceProducer: () => {
      current = false;
    },
    enable: () => {
      current = true;
    },
    reconnect: () => {
      selected = "another-synthetic-profile";
    },
    requests,
    accessKeys,
  };
});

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
