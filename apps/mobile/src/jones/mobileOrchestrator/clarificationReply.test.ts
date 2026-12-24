import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  clarificationReplyInput,
  drainClarificationReply,
  readClarificationReplies,
  type ClarificationRead,
  type ClarificationReply,
} from "./clarificationReply";
import { orchestratorRequest } from "./draft";

const now = DateTime.makeUnsafe("2026-12-02T12:00:00Z");
const reply: ClarificationReply = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("dispatcher"),
  requestId: RuntimeRequestId.make("clarification"),
  questionId: "project",
  originalMessageId: MessageId.make("owner-message"),
  routingRequestId: "routing-request",
  text: "Use the preview project.",
  commandId: CommandId.make("owner-reply-operation"),
  state: "queued",
};
const runId = RunId.make("dispatcher-run");
const nodeId = NodeId.make("question-node");

function read(status: "pending" | "expired" | "resolved" = "pending"): ClarificationRead {
  const projection = {
    thread: { id: reply.threadId },
    runs: [{ id: runId, userMessageId: reply.originalMessageId }],
    messages: [
      {
        id: reply.originalMessageId,
        threadId: reply.threadId,
        runId,
        role: "user",
        creationSource: "mobile",
        text: orchestratorRequest("Resolve the build problem.", reply.routingRequestId),
      },
    ],
    runtimeRequests: [
      {
        id: reply.requestId,
        nodeId,
        kind: "user_input",
        status,
        responseCapability: { type: "message" },
        createdAt: now,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("request-item"),
        type: "user_input_request",
        threadId: reply.threadId,
        runId,
        nodeId,
        requestId: reply.requestId,
        questions: [
          {
            id: reply.questionId,
            header: "Project",
            question: "Which project?",
            options: [],
            allowCustomAnswer: true,
          },
        ],
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  return { state: "live", projection };
}

function persistedReply() {
  let document = JSON.stringify([reply]);
  return {
    restart: () => readClarificationReplies(JSON.parse(document))![0]!,
    save: vi.fn(async (from: ClarificationReply, state: ClarificationReply["state"]) => {
      const next = { ...from, state };
      document = JSON.stringify([next]);
      return next;
    }),
  };
}

describe("request-bound clarification delivery", () => {
  it("keeps a reply through offline restart and sends it after the exact request is live", async () => {
    const disk = persistedReply();
    const dispatch = vi.fn(async () => "accepted" as const);
    expect(
      await drainClarificationReply(disk.restart(), {
        ...disk,
        read: () => ({ state: "waiting" }),
        dispatch,
      }),
    ).toBe("wait");
    expect(dispatch).not.toHaveBeenCalled();
    expect(disk.restart()).toEqual(reply);
    expect(
      await drainClarificationReply(disk.restart(), {
        ...disk,
        read,
        dispatch: async (issued) => {
          expect(disk.restart()).toEqual({ ...reply, state: "issued" });
          expect(clarificationReplyInput(issued)).toMatchObject({
            commandId: reply.commandId,
            threadId: reply.threadId,
            requestId: reply.requestId,
            answers: { project: expect.stringContaining(reply.text) },
          });
          return dispatch();
        },
      }),
    ).toBe("done");
    expect(disk.restart()).toEqual({ ...reply, state: "accepted" });
  });

  it("reconciles a lost acknowledgment with the original command even if the reply closed the question", async () => {
    const disk = persistedReply();
    const attempts: ReturnType<typeof clarificationReplyInput>[] = [];
    const dispatch = async (issued: ClarificationReply) => {
      attempts.push(clarificationReplyInput(issued));
      return attempts.length === 1 ? "unknown" : "accepted";
    };
    expect(await drainClarificationReply(disk.restart(), { ...disk, read, dispatch })).toBe(
      "retry",
    );
    expect(disk.restart()).toEqual({ ...reply, state: "issued" });
    await drainClarificationReply(disk.restart(), {
      ...disk,
      read: () => read("resolved"),
      dispatch,
    });
    expect(attempts).toEqual([clarificationReplyInput(reply), clarificationReplyInput(reply)]);
    expect(disk.restart()).toEqual({ ...reply, state: "accepted" });
  });

  it.each(["expired", "resolved"] as const)(
    "retains a queued reply when the request is %s before the first send",
    async (status) => {
      const disk = persistedReply();
      const dispatch = vi.fn(async () => "accepted" as const);
      await drainClarificationReply(disk.restart(), {
        ...disk,
        read: () => read(status),
        dispatch,
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(disk.restart()).toEqual({ ...reply, state: "unavailable" });
    },
  );

  it("rechecks the pending request after persisting the issuance fence", async () => {
    const disk = persistedReply();
    const replyState = vi.fn().mockReturnValueOnce(read()).mockReturnValue(read("expired"));
    const dispatch = vi.fn(async () => "accepted" as const);
    await drainClarificationReply(disk.restart(), { ...disk, read: replyState, dispatch });
    expect(dispatch).not.toHaveBeenCalled();
    expect(disk.restart()).toEqual({ ...reply, state: "unavailable" });
  });
});
