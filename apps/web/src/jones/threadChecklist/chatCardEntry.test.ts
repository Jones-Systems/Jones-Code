import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "../../components/chat/MessagesTimeline.logic";
import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import { threadChecklistCardFromToolItem, threadChecklistCardsEqual } from "./chatCardEntry";

const runId = RunId.make("checklist-run");
const at = (second: number) =>
  DateTime.makeUnsafe(`2026-12-19T12:00:${String(second).padStart(2, "0")}.000Z`);
const base = (id: string, second: number) => ({
  id: TurnItemId.make(id),
  threadId: ThreadId.make("checklist-thread"),
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: second,
  status: "completed" as const,
  title: null,
  startedAt: at(second),
  completedAt: at(second),
  updatedAt: at(second),
});
const visible = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
  position: item.ordinal,
  visibility: "local",
  sourceThreadId: item.threadId,
  sourceItemId: item.id,
  item,
});
const card = { threadId: "checklist-thread", checklistId: "qa" };
const checklistCall = (
  status: OrchestrationV2TurnItem["status"],
  output?: unknown,
  toolName = "mcp__t3-code__t3_thread_checklist_update",
): OrchestrationV2TurnItem => ({
  ...base("checklist", 2),
  status,
  type: "dynamic_tool",
  toolName,
  input: { action: "set", showInChat: true },
  ...(output === undefined ? {} : { output }),
});
const resultWithCard = {
  content: [
    { type: "text", text: JSON.stringify({ threadId: card.threadId, threadChecklistCard: card }) },
  ],
};
const turn = (call: OrchestrationV2TurnItem) =>
  deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        ...base("prompt", 0),
        type: "user_message",
        messageId: MessageId.make("prompt"),
        inputIntent: "turn_start",
        text: "Track it",
        createdBy: "user",
        creationSource: "server",
        attachments: [],
      } satisfies OrchestrationV2TurnItem,
      {
        ...base("before", 1),
        type: "command_execution",
        input: "vp test run",
      } as OrchestrationV2TurnItem,
      call,
      {
        ...base("reply", 3),
        type: "assistant_message",
        messageId: MessageId.make("reply"),
        text: "Here is the plan.",
        streaming: false,
      } satisfies OrchestrationV2TurnItem,
    ].map(visible),
    optimisticMessages: [],
  });
const rowsFor = (entries: TimelineEntry[]) =>
  deriveMessagesTimelineRows({
    timelineEntries: entries,
    latestRun: {
      runId,
      status: "completed",
      startedAt: DateTime.formatIso(at(0)),
      completedAt: DateTime.formatIso(at(4)),
    },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  }).map((row) => row.kind);

describe("thread checklist chat cards in the timeline", () => {
  it("shows a completed showInChat checklist call as a card above the reply", () => {
    const entries = turn(checklistCall("completed", resultWithCard));
    expect(entries.find((entry) => entry.kind === "thread-checklist")).toMatchObject({
      id: "checklist",
      runId,
      checklistCard: card,
    });
    expect(rowsFor(entries)).toEqual(["message", "turn-fold", "thread-checklist", "message"]);
  });

  it("shows no card for running, failed, or other tools' results", () => {
    for (const call of [
      checklistCall("running"),
      checklistCall("completed", { ...resultWithCard, isError: true }),
      checklistCall("completed", resultWithCard, "mcp__t3-code__t3_thread_read"),
      checklistCall("completed", { content: [{ type: "text", text: "{}" }] }),
    ]) {
      expect(turn(call).some((entry) => entry.kind === "thread-checklist")).toBe(false);
    }
  });

  it("reads and compares card references", () => {
    expect(
      threadChecklistCardFromToolItem({
        toolName: "mcp__t3-code__t3_thread_checklist_read",
        output: resultWithCard,
      }),
    ).toEqual(card);
    expect(
      threadChecklistCardFromToolItem({ toolName: null, output: resultWithCard }),
    ).toBeUndefined();
    expect(threadChecklistCardsEqual(card, { ...card })).toBe(true);
    expect(threadChecklistCardsEqual(card, { ...card, checklistId: "default" })).toBe(false);
  });
});
