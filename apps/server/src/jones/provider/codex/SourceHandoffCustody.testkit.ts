import { expect } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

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
export const turn = {
  ...source,
  providerTurnId: ProviderTurnId.make("source-provider-turn"),
  nativeTurnId: "source-native-turn",
};
const now = DateTime.makeUnsafe("2026-11-28T12:00:00Z");
export const nativeItemRef = {
  driver: ProviderDriverKind.make("codex"),
  nativeId: "source-native-answer",
  strength: "strong" as const,
};
export const node: OrchestrationV2ExecutionNode = {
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
export const answer = {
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
export const recorded = { items: [answer], nodes: [node] };
export const model = "synthetic-source-model";
export const profile = "original-synthetic-profile";
export const summary = "Keep the existing storage layout.";

export const makeSourceHandoffFixture = Effect.fnUntraced(function* (options?: {
  readonly accessBarrier?: Effect.Effect<void>;
  readonly transportBarrier?: Effect.Effect<void>;
  readonly responseBarrier?: () => Promise<void>;
  readonly responseText?: string;
  readonly launchProfileKey?: string;
  readonly isCurrent?: () => boolean;
  readonly withProfileAccess?: Parameters<
    typeof makeSourceHandoffCustody<unknown>
  >[0]["withProfileAccess"];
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
    isCurrent: () => current && (options?.isCurrent?.() ?? true),
    isIdle: () => true,
    withProfileAccess:
      options?.withProfileAccess ??
      ((key, use) =>
        Effect.gen(function* () {
          accessKeys.push(key);
          yield* options?.accessBarrier ?? Effect.void;
          if (key !== selected) return yield* Effect.fail("profile changed");
          return yield* use({ accessToken: "renewed-synthetic-token" }, () => key === selected);
        })),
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
