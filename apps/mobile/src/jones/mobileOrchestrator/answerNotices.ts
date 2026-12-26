import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { Nodes, Root } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  ANSWER_REPLY_EXCERPT_LIMIT,
  ORCHESTRATOR_ANSWER_HEADER,
  readOrchestratorRequest,
} from "./draft";
import { requestIdentityKey } from "./requestIdentity";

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
  sourceMessageId: Schema.optional(Schema.NonEmptyString),
  excerpt: Schema.optional(Schema.String),
  dispatcherTitle: Schema.optional(Schema.NonEmptyString),
  origin: Schema.optional(
    Schema.Struct({
      environmentId: EnvironmentId,
      threadId: ThreadId,
      title: Schema.NonEmptyString,
    }),
  ),
});
const Dismissal = Schema.Struct({
  ...answerIdentity,
  kind: Schema.Literal("dismissed"),
  direct: Schema.Boolean,
  dismissedAt: Schema.Number,
  sourceMessageId: Schema.optional(Schema.NonEmptyString),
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
  return requestIdentityKey(ref);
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

  const { environmentId, threadId, requestId, direct, sourceMessageId } = current;
  const next = [...records];
  next[index] = {
    kind: "dismissed",
    environmentId,
    threadId,
    requestId,
    direct,
    dismissedAt,
    ...(sourceMessageId ? { sourceMessageId } : {}),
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
    excerpt: title.slice(0, ANSWER_REPLY_EXCERPT_LIMIT),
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
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id"> &
    Partial<Pick<OrchestrationV2ThreadProjection["thread"], "title">>;
  readonly messages: readonly Message[];
  readonly turnItems: OrchestrationV2ThreadProjection["turnItems"];
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["runs"][number],
      "id" | "threadId" | "userMessageId" | "status"
    >
  >;
};

// A streamed update keeps the objects of the other messages, so their answers need no new parse.
const answerSections = new WeakMap<Message, ReturnType<typeof answerSection>>();

function messageAnswerSection(message: Message) {
  let section = answerSections.get(message);
  if (section === undefined) {
    section = answerSection(message.text);
    answerSections.set(message, section);
  }
  return section;
}

function completedResultWake(trigger: Message | undefined, requestedAt: number) {
  const notification = trigger?.notification;
  if (
    trigger?.role !== "user" ||
    trigger.createdBy !== "agent" ||
    trigger.creationSource !== "server" ||
    notification?.source.kind !== "background_task" ||
    notification.outcome !== "completed" ||
    DateTime.toEpochMillis(trigger.createdAt) < requestedAt
  )
    return null;
  return notification;
}

/** Result dependencies append the target to the server-authored notification after the result data. */
function resultOrigin(
  notification: NonNullable<ReturnType<typeof completedResultWake>>,
  dispatcherEnvironmentId: EnvironmentId,
): AnswerNotice["origin"] {
  const summary = /^Result from (.+): fulfilled$/s.exec(notification.summary);
  const title = summary?.[1];
  const detail = notification.detail;
  const marker = "\n\nCorrelation: dependency ";
  const offset = detail?.lastIndexOf(marker) ?? -1;
  if (!title?.trim() || !detail || offset < 0) return undefined;
  const fields =
    /^[^;\s]+; request [^;\s]+; message [^;\s]+; target (.*); environment ([^;\s]+)\.$/s.exec(
      detail.slice(offset + marker.length),
    );
  const target = fields?.[1];
  const environment = fields?.[2];
  if (!target || !environment) return undefined;

  const local = /^\[Receiving thread\]\(t3-thread:\/\/v1\/([^\s;()]+)\)$/.exec(target);
  if (environment === "local" && local?.[1]) {
    return { environmentId: dispatcherEnvironmentId, threadId: ThreadId.make(local[1]), title };
  }
  const prefix = `Receiving thread ${title} (`;
  if (environment === "local" || !target.startsWith(prefix) || !target.endsWith(")"))
    return undefined;
  const threadId = target.slice(prefix.length, -1);
  if (!/^[^\s;()]+$/.test(threadId)) return undefined;
  return {
    environmentId: EnvironmentId.make(environment),
    threadId: ThreadId.make(threadId),
    title,
  };
}

/** Accumulate scoped request identities and first accepted answers across history windows. */
export function reconcileAnswerRecords(
  records: readonly AnswerRecord[],
  dispatcher: ScopedThreadRef,
  projection: AnswerProjection | undefined,
): readonly AnswerRecord[] {
  if (projection?.thread.id !== dispatcher.threadId) return records;

  const { environmentId, threadId } = dispatcher;
  const dispatcherTitle = projection.thread.title?.trim();
  const scoped = new Map(
    records
      .filter((row) => row.environmentId === environmentId && row.threadId === threadId)
      .map((row) => [row.requestId, row]),
  );
  const changes = new Map<string, AnswerRecord>();
  const messages = new Map<string, Message>();
  const finalReplies = new Map<string, Message>();
  const mobileRequests = new Map<string, string>();
  const requestsByRun = new Map<string, Set<string>>();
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
    if (!request) continue;
    mobileRequests.set(message.id, request.id);
    if (message.runId !== null) {
      const inputs = requestsByRun.get(message.runId) ?? new Set<string>();
      inputs.add(request.id);
      requestsByRun.set(message.runId, inputs);
    }
    const requestedAt = DateTime.toEpochMillis(message.createdAt);
    const previous = changes.get(request.id);
    if (
      !scoped.has(request.id) &&
      (previous?.kind !== "request" ||
        requestedAt < previous.requestedAt ||
        (requestedAt === previous.requestedAt && message.id < previous.messageId))
    ) {
      changes.set(request.id, {
        environmentId,
        threadId,
        requestId: request.id,
        kind: "request",
        messageId: message.id,
        requestedAt,
      });
    }
  }

  for (const run of projection.runs) {
    if (run.threadId !== threadId || run.status !== "completed") continue;
    const reply = finalReplies.get(run.id);
    if (!reply || reply.streaming) continue;
    const section = messageAnswerSection(reply);
    if (!section) continue;
    const request = changes.get(section.requestId) ?? scoped.get(section.requestId);
    if (!request || request.kind === "dismissed") continue;
    const answeredAt = DateTime.toEpochMillis(reply.updatedAt);
    const trigger = messages.get(run.userMessageId);
    if (request.kind === "answer") {
      if (request.answeredAt !== answeredAt || request.markdown !== section.markdown) continue;
      const wake = request.direct ? null : completedResultWake(trigger, 0);
      const origin = wake ? resultOrigin(wake, environmentId) : undefined;
      if (
        (dispatcherTitle && !request.dispatcherTitle) ||
        (!request.origin && origin) ||
        request.excerpt === undefined
      ) {
        changes.set(section.requestId, {
          ...request,
          excerpt: section.excerpt,
          ...(dispatcherTitle && !request.dispatcherTitle ? { dispatcherTitle } : {}),
          ...(origin && !request.origin ? { origin } : {}),
        });
      }
      continue;
    }
    if (DateTime.toEpochMillis(reply.createdAt) < request.requestedAt) continue;
    const direct =
      (run.userMessageId === request.messageId &&
        (!trigger || mobileRequests.get(trigger.id) === request.requestId)) ||
      mobileRequests.get(run.userMessageId) === request.requestId ||
      requestsByRun.get(run.id)?.has(request.requestId) === true;
    const resultWake = direct ? null : completedResultWake(trigger, request.requestedAt);
    if (!direct && !resultWake) continue;
    const origin = resultWake ? resultOrigin(resultWake, environmentId) : undefined;
    changes.set(section.requestId, {
      environmentId,
      threadId,
      kind: "answer",
      ...section,
      direct,
      answeredAt,
      sourceMessageId: request.messageId,
      ...(dispatcherTitle ? { dispatcherTitle } : {}),
      ...(origin ? { origin } : {}),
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
