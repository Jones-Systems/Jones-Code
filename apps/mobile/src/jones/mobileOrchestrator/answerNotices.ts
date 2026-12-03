import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { Nodes, Root } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { ORCHESTRATOR_ANSWER_HEADER, readOrchestratorRequest } from "./draft";

const answerIdentity = {
  environmentId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
};
const Request = Schema.Struct({
  ...answerIdentity,
  kind: Schema.Literal("request"),
  messageId: Schema.NonEmptyString,
  requestedAt: Schema.Number,
});
const Answer = Schema.Struct({
  ...answerIdentity,
  kind: Schema.Literal("answer"),
  direct: Schema.Boolean,
  title: Schema.NonEmptyString,
  preview: Schema.NonEmptyString,
  markdown: Schema.NonEmptyString,
  answeredAt: Schema.Number,
});
const Dismissal = Schema.Struct({
  ...answerIdentity,
  kind: Schema.Literal("dismissed"),
  direct: Schema.Boolean,
  dismissedAt: Schema.Number,
});
const AnswerRecord = Schema.Union([Request, Answer, Dismissal]);
const isAnswerRecord = Schema.is(AnswerRecord);
export type AnswerRecord = typeof AnswerRecord.Type;
export type AnswerNotice = typeof Answer.Type;
type AnswerIdentity = Pick<AnswerRecord, keyof typeof answerIdentity>;

export const EMPTY_ANSWER_RECORDS: readonly AnswerRecord[] = [];

export function readAnswerRecords(value: unknown): readonly AnswerRecord[] | undefined {
  return Array.isArray(value) ? value.filter(isAnswerRecord) : undefined;
}

export function answerNoticeKey(ref: AnswerIdentity): string {
  return JSON.stringify([ref.environmentId, ref.threadId, ref.requestId]);
}

export function dismissAnswerNotice(
  records: readonly AnswerRecord[],
  notice: AnswerIdentity,
  dismissedAt: number,
): readonly AnswerRecord[] {
  const key = answerNoticeKey(notice);
  const index = records.findIndex((record) => answerNoticeKey(record) === key);
  const current = records[index];
  if (current?.kind !== "answer") return records;

  const { environmentId, threadId, requestId, direct } = current;
  const next = [...records];
  next[index] = {
    kind: "dismissed",
    environmentId,
    threadId,
    requestId,
    direct,
    dismissedAt,
  };
  return next;
}

export function hasDirectAnswer(records: readonly AnswerRecord[], ref: AnswerIdentity): boolean {
  const key = answerNoticeKey(ref);
  return records.some(
    (record) => record.kind !== "request" && record.direct && answerNoticeKey(record) === key,
  );
}

const markdownParser = unified().use(remarkParse).freeze();

function blockText(node: Nodes): string {
  if (node.type === "html" || node.type === "definition") return "";
  if ("children" in node) {
    return node.children.map(blockText).join(node.type === "list" ? " " : "");
  }
  if ("value" in node) return node.value;
  return "alt" in node ? (node.alt ?? "") : " ";
}

function answerSection(markdown: string) {
  if (!markdown.includes(ORCHESTRATOR_ANSWER_HEADER)) return null;
  // Remark's position offsets exclude a leading BOM.
  const source = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const { children }: Root = markdownParser.parse(source);
  let heading: { index: number; end: number; requestId: string } | undefined;
  for (const [index, block] of children.entries()) {
    if (block.type !== "heading" || block.depth !== 2) continue;
    const start = block.position?.start.offset;
    const end = block.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const line = source.slice(start, end);
    if (!line.startsWith(ORCHESTRATOR_ANSWER_HEADER)) continue;
    const requestId = line.slice(ORCHESTRATOR_ANSWER_HEADER.length).trimEnd();
    if (!requestId || /\s/.test(requestId) || heading) return null;
    heading = { index, end, requestId };
  }
  if (!heading) return null;

  const blocks = children.slice(heading.index + 1);
  const nextHeading = blocks.findIndex((block) => block.type === "heading" && block.depth <= 2);
  const end = nextHeading === -1 ? source.length : blocks[nextHeading]?.position?.start.offset;
  const body = source.slice(heading.end, end).trim();
  if (!body) return null;

  const [first, ...rest] = (nextHeading === -1 ? blocks : blocks.slice(0, nextHeading))
    .map((block) => blockText(block).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const title = first ?? body.replace(/\s+/g, " ");
  return {
    requestId: heading.requestId,
    markdown: body,
    title: title.slice(0, 100),
    preview: (rest[0] ?? title).slice(0, 220),
  };
}

type Message = Pick<
  OrchestrationV2ThreadProjection["messages"][number],
  | "id"
  | "runId"
  | "threadId"
  | "role"
  | "text"
  | "creationSource"
  | "createdBy"
  | "createdAt"
  | "updatedAt"
  | "streaming"
  | "notification"
>;
type AnswerProjection = {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
  readonly messages: readonly Message[];
  readonly turnItems: OrchestrationV2ThreadProjection["turnItems"];
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["runs"][number],
      "id" | "threadId" | "userMessageId" | "status"
    >
  >;
};

/** Accumulate scoped request identities and first accepted answers across history windows. */
export function reconcileAnswerRecords(
  records: readonly AnswerRecord[],
  dispatcher: ScopedThreadRef,
  projection: AnswerProjection | undefined,
): readonly AnswerRecord[] {
  if (projection?.thread.id !== dispatcher.threadId) return records;

  const { environmentId, threadId } = dispatcher;
  const scoped = new Map(
    records
      .filter((row) => row.environmentId === environmentId && row.threadId === threadId)
      .map((row) => [row.requestId, row]),
  );
  const changes = new Map<string, AnswerRecord>();
  const messages = new Map<string, Message>();
  const finalReplies = new Map<string, Message>();
  const assistantItems = new Map(
    projection.turnItems.flatMap((item) =>
      item.type === "assistant_message" && item.threadId === threadId
        ? [[item.messageId, item] as const]
        : [],
    ),
  );
  for (const message of projection.messages) {
    if (message.threadId !== threadId) continue;
    messages.set(message.id, message);
    if (message.role === "assistant" && message.runId !== null) {
      const item = assistantItems.get(message.id);
      if (
        item?.delivery !== "async" &&
        item?.phase !== "commentary" &&
        item?.phase !== "partial_answer"
      ) {
        const previous = finalReplies.get(message.runId);
        if (
          item?.phase === "final_answer" ||
          !previous ||
          assistantItems.get(previous.id)?.phase !== "final_answer"
        ) {
          finalReplies.set(message.runId, message);
        }
      }
    }
    if (
      message.role !== "user" ||
      message.createdBy !== "user" ||
      message.creationSource !== "mobile"
    )
      continue;
    const request = readOrchestratorRequest(message.text);
    if (request && !scoped.has(request.id) && !changes.has(request.id)) {
      changes.set(request.id, {
        environmentId,
        threadId,
        requestId: request.id,
        kind: "request",
        messageId: message.id,
        requestedAt: DateTime.toEpochMillis(message.createdAt),
      });
    }
  }

  for (const run of projection.runs) {
    if (run.threadId !== threadId || run.status !== "completed") continue;
    const reply = finalReplies.get(run.id);
    if (!reply || reply.streaming) continue;
    const section = answerSection(reply.text);
    if (!section) continue;
    const request = changes.get(section.requestId) ?? scoped.get(section.requestId);
    if (
      request?.kind !== "request" ||
      DateTime.toEpochMillis(reply.createdAt) < request.requestedAt
    )
      continue;

    const direct = run.userMessageId === request.messageId;
    const trigger = messages.get(run.userMessageId);
    const resultWake =
      trigger?.role === "user" &&
      trigger.createdBy === "agent" &&
      trigger.creationSource === "server" &&
      trigger.notification?.source.kind === "background_task" &&
      trigger.notification.outcome === "completed" &&
      DateTime.toEpochMillis(trigger.createdAt) >= request.requestedAt;
    if (!direct && !resultWake) continue;
    changes.set(section.requestId, {
      environmentId,
      threadId,
      kind: "answer",
      ...section,
      direct,
      answeredAt: DateTime.toEpochMillis(reply.updatedAt),
    });
  }

  return changes.size === 0
    ? records
    : [
        ...records.filter(
          (row) => !changes.has(row.requestId) || scoped.get(row.requestId) !== row,
        ),
        ...changes.values(),
      ];
}
