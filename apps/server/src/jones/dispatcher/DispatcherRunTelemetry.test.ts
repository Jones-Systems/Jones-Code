import {
  EventId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { makeDispatcherRunTelemetry } from "./DispatcherRunTelemetry.ts";

const threadId = ThreadId.make("private-thread");
const runId = RunId.make("private-run");
const providerThreadId = ProviderThreadId.make("private-conversation");
const providerSessionId = ProviderSessionId.make("private-session");
const providerInstanceId = ProviderInstanceId.make("codex");
const started = DateTime.makeUnsafe(5_000);
const done = DateTime.makeUnsafe(5_600);
const run: OrchestrationV2Run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  providerThreadId,
  modelSelection: { instanceId: providerInstanceId, model: "codex-test" },
  userMessageId: MessageId.make("private-message"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: started,
  startedAt: started,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};

function fixture() {
  const telemetry = makeDispatcherRunTelemetry();
  let sequence = 0;
  const observe = (type: OrchestrationV2DomainEvent["type"], payload: unknown) =>
    telemetry.observeEvent({
      sequence: ++sequence,
      commandId: null,
      event: {
        type,
        payload,
        threadId,
        runId,
        occurredAt: started,
        id: EventId.make("private-event"),
      } as OrchestrationV2DomainEvent,
    });
  telemetry.bind(threadId);
  observe("provider-thread.updated", { id: providerThreadId, providerSessionId });
  observe("provider-turn.updated", {
    providerThreadId,
    tokenUsage: { usedTokens: 900, updatedAt: DateTime.formatIso(started) },
  });
  observe("message.updated", {
    id: run.userMessageId,
    role: "user",
    createdBy: "user",
    text: "private-prompt",
  });
  return {
    telemetry,
    observe,
    begin: (tool: string, time = 5_020) =>
      telemetry.beginTool({ threadId, providerSessionId }, tool, time),
    complete: () => observe("run.updated", { ...run, status: "completed", completedAt: done }),
  };
}

describe("Dispatcher run telemetry", () => {
  it("attributes actual UTF-8 results to the original run across completion and rebinding", () => {
    const { telemetry, observe, begin, complete } = fixture();
    observe("run.created", run);
    expect(begin("tool_call")).toBeUndefined();
    expect(
      telemetry.beginTool({ threadId, providerSessionId: "stale" }, "t3_thread_send", 5_010),
    ).toBeUndefined();
    begin("t3_thread_read")!({ kind: "input" });
    const discovery = begin("t3_thread_read")!;
    begin("t3_thread_search")!({ kind: "result", value: {} });
    begin("t3_thread_send", 5_100)!({ kind: "result", value: {} });
    begin("t3_thread_launch", 5_200)!({ kind: "result", value: {} });
    observe("provider-turn.updated", {
      providerThreadId,
      tokenUsage: { usedTokens: 1050, updatedAt: DateTime.formatIso(done) },
    });
    observe("provider-turn.updated", {
      providerThreadId: "other",
      tokenUsage: { usedTokens: 99999, updatedAt: DateTime.formatIso(done) },
    });
    expect(complete()).toBeUndefined();
    telemetry.bind(ThreadId.make("replacement"));
    const record = discovery({ kind: "result", value: "é" });
    expect(record).toEqual({
      run: { ...run, status: "completed", completedAt: done },
      runClass: "owner_launch",
      outcome: "completed",
      observedModel: null,
      completeObservation: true,
      usage: {
        startingContextTokens: 900,
        endingContextTokens: 1050,
        discoveryCalls: 2,
        discoveryResultBytes: 6,
        discoveryByTool: {
          t3_thread_read: { calls: 1, resultBytes: 4 },
          t3_thread_search: { calls: 1, resultBytes: 2 },
        },
        sendCalls: 1,
        launchCalls: 1,
        timeToFirstSendMs: 100,
        timeToFirstLaunchMs: 200,
      },
    });
    expect(JSON.stringify(record)).not.toContain("private-prompt");
    expect(discovery({ kind: "result", value: "again" })).toBeUndefined();
    expect(complete()).toBeUndefined();
  });

  it("deduplicates terminal rewrites and treats an unobserved start and unavailable bytes as partial evidence", () => {
    const { observe, begin, complete } = fixture();
    observe("run.updated", run);
    begin("t3_routing_index")!({ kind: "unavailable" });
    expect(complete()).toMatchObject({
      completeObservation: false,
      usage: { discoveryCalls: 1, discoveryResultBytes: null, startingContextTokens: 900 },
    });
    expect(complete()).toBeUndefined();
  });

  it("reports the model the provider named for the account that ran it", () => {
    const observedOn = (account: string) => {
      const { observe, complete } = fixture();
      observe("run.created", run);
      observe("provider-thread.updated", {
        id: providerThreadId,
        providerSessionId,
        runtimeIdentity: {
          requested: { providerInstanceId: account, model: "codex-test" },
          observed: { model: { status: "observed", value: "codex-actual" } },
        },
      });
      return complete()?.observedModel;
    };
    expect(observedOn("codex")).toBe("codex-actual");
    expect(observedOn("codex_other")).toBeNull();
  });
});
