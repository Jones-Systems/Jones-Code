import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { classifyOrchestratorPreamble, readOrchestratorRequest } from "./draft";
import type { CadenceRequest } from "./preambleCadence";

type HistoryProjection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "messages" | "turnItems" | "visibleTurnItems"
> & {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
};

export function cadenceRequest(
  messageId: string,
  text: string,
  confirmed: boolean,
): CadenceRequest | null {
  const preamble = classifyOrchestratorPreamble(text);
  if (preamble === null) return null;
  const request = readOrchestratorRequest(text);
  return request ? { messageId, id: request.id, preamble, confirmed } : null;
}

export function dispatcherPreambleHistory(
  target: ScopedThreadRef,
  projection: HistoryProjection | undefined,
) {
  const requests: CadenceRequest[] = [];
  const invalidRequestIds = new Set<string>();
  const invalidMessageIds = new Set<string>();
  if (projection?.thread.id !== target.threadId) {
    return { requests, invalidRequestIds, invalidMessageIds };
  }
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  const runsByMessageId = new Map(projection.runs.map((run) => [run.userMessageId, run]));
  const items = [
    ...projection.turnItems,
    ...projection.visibleTurnItems
      .filter(({ sourceThreadId }) => sourceThreadId === target.threadId)
      .map(({ item }) => item),
  ]
    .filter((item) => item.type === "user_message")
    .filter(
      (item) =>
        item.threadId === target.threadId &&
        item.createdBy === "user" &&
        item.creationSource === "mobile",
    );
  const itemByMessage = new Map(items.map((item) => [item.messageId, item]));
  const rows = new Map(
    projection.messages
      .filter(
        (message) =>
          message.role === "user" &&
          message.createdBy === "user" &&
          message.creationSource === "mobile" &&
          message.threadId === target.threadId &&
          !message.senderThreadId &&
          !message.linkedSender &&
          !message.scheduledTaskId,
      )
      .map((message) => [
        message.id,
        {
          messageId: message.id,
          text: message.text,
          runId: message.runId,
          at: message.createdAt,
          ordinal: itemByMessage.get(message.id)?.ordinal ?? 0,
        },
      ]),
  );
  for (const item of items) {
    if (item.senderThreadId || item.linkedSender || item.scheduledTaskId) continue;
    const row = rows.get(item.messageId);
    if (!row || (!row.text && item.text)) {
      rows.set(item.messageId, {
        messageId: item.messageId,
        text: item.text,
        runId: item.runId,
        at: row?.at ?? item.startedAt ?? item.updatedAt,
        ordinal: item.ordinal,
      });
    }
  }
  const epoch = (date: DateTime.Utc | undefined) => (date ? DateTime.toEpochMillis(date) : 0);
  for (const row of [...rows.values()].sort(
    (a, b) => epoch(a.at) - epoch(b.at) || a.ordinal - b.ordinal,
  )) {
    const run = (row.runId ? runs.get(row.runId) : undefined) ?? runsByMessageId.get(row.messageId);
    const item = itemByMessage.get(row.messageId);
    const beforeStart = run?.startedAt === null && run.workStartedAt === undefined;
    const excluded =
      item?.status === "cancelled" ||
      run?.status === "rolled_back" ||
      (beforeStart && (run?.status === "failed" || run?.status === "cancelled"));
    if (excluded) invalidMessageIds.add(row.messageId);
    const request = cadenceRequest(
      row.messageId,
      row.text,
      !beforeStart &&
        run?.status !== "queued" &&
        run?.status !== "preparing" &&
        run?.status !== "starting" &&
        item?.status !== "pending",
    );
    if (!request) continue;
    if (excluded) invalidRequestIds.add(request.id);
    else requests.push(request);
  }
  for (const request of requests) {
    if (request.confirmed) invalidRequestIds.delete(request.id);
  }
  return { requests, invalidRequestIds, invalidMessageIds };
}
