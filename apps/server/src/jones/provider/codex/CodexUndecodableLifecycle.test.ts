import { assert, describe, it } from "@effect/vitest";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Schema from "effect/Schema";

import {
  CODEX_EVENT_UNDECODABLE,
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
    assert.isUndefined(recover("item/completed", { threadId: "thread-1", turnId: "turn-1" }));
  });
});
