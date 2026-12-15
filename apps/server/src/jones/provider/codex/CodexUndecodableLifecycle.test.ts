import { assert, describe, it } from "@effect/vitest";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Schema from "effect/Schema";

import {
  CODEX_EVENT_UNDECODABLE,
  recoverItemCompleted,
  recoverUndecodableCodexNotification as recover,
} from "./CodexUndecodableLifecycle.ts";

const decodeCompleted = Schema.decodeUnknownSync(CodexSchema.V2TurnCompletedNotification);
const decodeError = Schema.decodeUnknownSync(CodexSchema.V2ErrorNotification);
const isCompleted = Schema.is(CodexSchema.V2TurnCompletedNotification);
const isError = Schema.is(CodexSchema.V2ErrorNotification);

const agentMessage = {
  type: "agentMessage",
  id: "msg-1",
  text: "partial answer",
  phase: "final_answer",
  memoryCitation: null,
  delivery: null,
  questions: null,
} as const;
const futureItem = { type: "futureCodexItem", id: "future-1", payload: { nested: true } };
const futureErrorInfo = { futureQuotaExceeded: { resetsAt: 1790295409 } };

const completed = (turn: Record<string, unknown>) => ({
  threadId: "thread-1",
  turn: {
    id: "turn-1",
    items: [agentMessage],
    itemsView: "summary",
    status: "completed",
    error: null,
    startedAt: 1790295404,
    completedAt: 1790295409,
    durationMs: 4289,
    ...turn,
  },
});

describe("CodexUndecodableLifecycle", () => {
  it("keeps a failed turn's message and native code when its error and items have new shapes", () => {
    const raw = completed({
      items: [agentMessage, futureItem],
      status: "failed",
      error: {
        message: "Codex quota exhausted",
        codexErrorInfo: futureErrorInfo,
        additionalDetails: "retry later",
      },
    });
    assert.isFalse(isCompleted(raw));

    const recovered = decodeCompleted(recover("turn/completed", raw));
    assert.deepEqual(recovered, {
      threadId: "thread-1",
      turn: {
        id: "turn-1",
        items: [agentMessage],
        itemsView: "summary",
        status: "failed",
        error: {
          message: "Codex quota exhausted",
          codexErrorInfo: "futureQuotaExceeded",
          additionalDetails: "retry later",
        },
        startedAt: 1790295404,
        completedAt: 1790295409,
        durationMs: 4289,
      },
    });
  });

  it("completes a turn whose only unreadable part is a new item type", () => {
    const raw = completed({ items: [futureItem, agentMessage] });
    assert.isFalse(isCompleted(raw));

    const recovered = decodeCompleted(recover("turn/completed", raw));
    assert.equal(recovered.turn.status, "completed");
    assert.deepEqual(recovered.turn.items, [agentMessage]);
    assert.isUndefined(recovered.turn.error);
  });

  it("keeps an unreadable user message as a stand-in with its readable parts", () => {
    const text = { type: "text", text: "Continue" } as const;
    const raw = completed({
      status: "interrupted",
      items: [
        {
          type: "userMessage",
          id: "user-1",
          clientId: "client-1",
          content: [text, { type: "futureInput", ref: "x" }],
        },
        { type: "userMessage", id: "user-2", content: "not a list" },
        { type: "userMessage", content: [text] },
      ],
    });
    assert.isFalse(isCompleted(raw));

    const recovered = decodeCompleted(recover("turn/completed", raw));
    assert.deepEqual(recovered.turn.items, [
      { type: "userMessage", id: "user-1", clientId: "client-1", content: [text] },
      { type: "userMessage", id: "user-2", content: [] },
    ]);
  });

  it("fails a turn with an unknown status and names the version mismatch", () => {
    const raw = completed({
      status: "suspended",
      error: { message: "Paused by Codex", codexErrorInfo: "other" },
    });

    const recovered = decodeCompleted(recover("turn/completed", raw));
    assert.equal(recovered.turn.status, "failed");
    assert.equal(recovered.turn.error?.codexErrorInfo, CODEX_EVENT_UNDECODABLE);
    assert.match(recovered.turn.error?.message ?? "", /^Paused by Codex\n\n/);
    assert.include(recovered.turn.error?.message ?? "", '"suspended"');
    assert.include(recovered.turn.error?.message ?? "", "newer than Jones Code supports");
  });

  it("drops completions that cannot name their thread and turn", () => {
    assert.isUndefined(recover("turn/completed", { turn: { id: "turn-1" } }));
    assert.isUndefined(recover("turn/completed", { threadId: "thread-1", turn: { status: "x" } }));
    assert.isUndefined(recover("turn/completed", null));
  });

  it("keeps a native error's retry decision, message and code", () => {
    const raw = {
      threadId: "thread-1",
      turnId: "turn-1",
      willRetry: false,
      error: { message: "Quota exhausted", codexErrorInfo: futureErrorInfo },
    };
    assert.isFalse(isError(raw));

    assert.deepEqual(decodeError(recover("error", raw)), {
      threadId: "thread-1",
      turnId: "turn-1",
      willRetry: false,
      error: { message: "Quota exhausted", codexErrorInfo: "futureQuotaExceeded" },
    });
  });

  it("drops errors whose retry decision or message is unreadable", () => {
    const error = { message: "Quota exhausted" };
    assert.isUndefined(recover("error", { threadId: "thread-1", turnId: "turn-1", error }));
    assert.isUndefined(
      recover("error", { threadId: "thread-1", turnId: "turn-1", willRetry: true, error: {} }),
    );
  });

  it("leaves other notifications to the strict schema", () => {
    assert.isUndefined(recover("item/started", { threadId: "thread-1", turnId: "turn-1" }));
  });
});

describe("CodexUndecodableLifecycle item/completed", () => {
  const decodeItemCompleted = Schema.decodeUnknownSync(CodexSchema.V2ItemCompletedNotification);
  const isItemCompleted = Schema.is(CodexSchema.V2ItemCompletedNotification);

  const itemCompleted = (item: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    threadId: "thread-1",
    turnId: "turn-1",
    completedAtMs: 1790295409000,
    item,
    ...extra,
  });
  const recovered = (raw: unknown) => {
    assert.isFalse(isItemCompleted(raw), "fixture must be rejected by the strict schema");
    return decodeItemCompleted(recoverItemCompleted(raw, () => 42));
  };

  it("keeps the assistant text when the message's optional parts have new shapes", () => {
    const raw = itemCompleted({
      ...agentMessage,
      text: "the final answer",
      phase: "future_phase",
      memoryCitation: { newShape: true },
      delivery: "future_delivery",
    });

    assert.deepEqual(recovered(raw), {
      threadId: "thread-1",
      turnId: "turn-1",
      completedAtMs: 1790295409000,
      item: {
        type: "agentMessage",
        id: "msg-1",
        text: "the final answer",
        questions: null,
      },
    });
  });

  it("keeps the parts of an agent message it can still read", () => {
    const question = { title: "Pick one", options: ["a", "b"] };
    const raw = itemCompleted({
      ...agentMessage,
      text: "ask",
      phase: "commentary",
      delivery: "async",
      questions: [question, { unreadable: true }],
    });

    const { item } = recovered(raw);
    assert.equal(item.type, "agentMessage");
    if (item.type !== "agentMessage") return;
    assert.equal(item.phase, "commentary");
    assert.equal(item.delivery, "async");
    assert.deepEqual(item.questions, [question]);
  });

  it("keeps a plan, reasoning and compaction completion", () => {
    // Codex may also change the envelope, for example by reporting the completion time as a string.
    const reshapedTime = { completedAtMs: "2026-12-05T10:00:00Z" };
    assert.deepEqual(
      recovered(itemCompleted({ type: "plan", id: "plan-1", text: "1. do it" }, reshapedTime)).item,
      { type: "plan", id: "plan-1", text: "1. do it" },
    );
    assert.deepEqual(
      recovered(
        itemCompleted({
          type: "reasoning",
          id: "reason-1",
          summary: ["thought", 7, { new: true }],
          content: "no longer a list",
        }),
      ).item,
      { type: "reasoning", id: "reason-1", summary: ["thought"] },
    );
    assert.deepEqual(
      recovered(itemCompleted({ type: "contextCompaction", id: "compact-1" }, reshapedTime)).item,
      { type: "contextCompaction", id: "compact-1" },
    );
  });

  it("keeps a user message with its readable parts as delivery proof", () => {
    const text = { type: "text", text: "Continue" } as const;
    const { item } = recovered(
      itemCompleted({
        type: "userMessage",
        id: "user-1",
        clientId: "client-1",
        content: [text, { type: "futureInput", ref: "x" }],
      }),
    );
    assert.deepEqual(item, {
      type: "userMessage",
      id: "user-1",
      clientId: "client-1",
      content: [text],
    });
  });

  it("ends a command with its output and fails an unreadable status", () => {
    const action = { type: "listFiles", command: "ls" } as const;
    const { item } = recovered(
      itemCompleted({
        type: "commandExecution",
        id: "cmd-1",
        command: "ls",
        cwd: "/work",
        status: "futureStatus",
        commandActions: [action, { type: "futureAction" }],
        aggregatedOutput: "file.txt\n",
        exitCode: 0,
        durationMs: 12,
        processId: "99",
        source: "futureSource",
      }),
    );

    assert.deepEqual(item, {
      type: "commandExecution",
      id: "cmd-1",
      command: "ls",
      cwd: "/work",
      status: "failed",
      commandActions: [action],
      aggregatedOutput: "file.txt\n",
      exitCode: 0,
      durationMs: 12,
      processId: "99",
    });
  });

  it("keeps a known status and drops unreadable tool results", () => {
    const mcp = recovered(
      itemCompleted({
        type: "mcpToolCall",
        id: "mcp-1",
        server: "files",
        tool: "read",
        arguments: { path: "a" },
        status: "completed",
        result: { content: "not a list" },
        error: null,
        durationMs: 3,
      }),
    ).item;
    assert.deepEqual(mcp, {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "files",
      tool: "read",
      arguments: { path: "a" },
      status: "completed",
      error: null,
      durationMs: 3,
    });

    const dynamic = recovered(
      itemCompleted({
        type: "dynamicToolCall",
        id: "dyn-1",
        tool: "lookup",
        arguments: null,
        status: "futureStatus",
        contentItems: [{ type: "inputText", text: "found" }, { type: "futureContent" }],
        success: true,
      }),
    ).item;
    assert.deepEqual(dynamic, {
      type: "dynamicToolCall",
      id: "dyn-1",
      tool: "lookup",
      arguments: null,
      status: "failed",
      contentItems: [{ type: "inputText", text: "found" }],
      success: true,
    });

    const fileChange = recovered(
      itemCompleted({
        type: "fileChange",
        id: "patch-1",
        status: "completed",
        changes: [
          { path: "a.ts", diff: "+x", kind: { type: "add" } },
          { path: "b.ts", diff: "+y", kind: { type: "futureKind" } },
        ],
      }),
    ).item;
    assert.deepEqual(fileChange, {
      type: "fileChange",
      id: "patch-1",
      status: "completed",
      changes: [{ path: "a.ts", diff: "+x", kind: { type: "add" } }],
    });

    const search = recovered(
      itemCompleted({
        type: "webSearch",
        id: "search-1",
        query: "effect",
        action: { type: "futureAction" },
      }),
    ).item;
    assert.deepEqual(search, { type: "webSearch", id: "search-1", query: "effect" });
  });

  it("stands in the arrival time for an unreadable completion time", () => {
    const raw = itemCompleted(
      { ...agentMessage, text: "x", phase: "future" },
      { completedAtMs: "soon" },
    );
    assert.equal(recovered(raw).completedAtMs, 42);
  });

  it("drops completions it cannot read the identity or required text of", () => {
    const drops = (params: unknown) => assert.isUndefined(recoverItemCompleted(params));
    drops(null);
    drops(itemCompleted({ type: "agentMessage", id: "msg-1" }));
    drops(itemCompleted({ type: "agentMessage", text: "no id" }));
    drops(itemCompleted({ type: "futureCodexItem", id: "future-1", payload: {} }));
    drops(itemCompleted({ type: "commandExecution", id: "cmd-1", status: "completed" }));
    drops({ ...itemCompleted(agentMessage), turnId: undefined });
    drops({ ...itemCompleted(agentMessage), threadId: 7 });
    drops({ ...itemCompleted(agentMessage), item: "text" });
  });

  it("is chosen for item/completed only through the notification hook", () => {
    const raw = itemCompleted({ ...agentMessage, text: "kept", phase: "future" });
    const viaHook = recover("item/completed", raw);
    assert.isTrue(isItemCompleted(viaHook));
  });
});
