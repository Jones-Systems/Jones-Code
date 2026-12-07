import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import {
  DispatcherDestinationUnreachable,
  EnvironmentId,
  type MessageId,
  type OrchestrationV2Run,
  type RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { latestRootProviderFailureItem } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { ORCHESTRATOR_ANSWER_HEADER, readOrchestratorRequest } from "./draft";

export type RoutingEvidence =
  | { readonly kind: "routed"; readonly target: ScopedThreadRef }
  | {
      readonly kind: typeof DispatcherDestinationUnreachable.Type;
      readonly target: ScopedThreadRef;
    }
  | { readonly kind: "held" | "declined" | "unknown" | "attach-required" };
type ObservedRoutingEvidence = RoutingEvidence & { readonly operationId: string };

type DynamicToolItem = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
type RoutingToolItem = Pick<DynamicToolItem, "input" | "output" | "status" | "toolName">;

interface RoutingReceiptEntry {
  readonly key: DynamicToolItem["id"];
  readonly item: DynamicToolItem;
  readonly evidence: RoutingEvidence | null;
  readonly preflight: boolean;
  readonly allowBlockedSend: boolean;
  readonly fetch: boolean;
  readonly unattributed?: boolean;
}

function routingTool(toolName: string | null) {
  const tool = resolveT3McpToolId(toolName);
  return tool === "t3_thread_send" || tool === "t3_thread_launch" ? tool : null;
}

export function dispatcherSendCandidates(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
) {
  if (
    item.type !== "dynamic_tool" ||
    item.threadId !== projection.thread.id ||
    item.status !== "completed" ||
    !routingTool(item.toolName)
  ) {
    return [];
  }
  const { args } = readT3ToolCall(item.input, undefined);
  return projection.messages.flatMap((message) => {
    if (message.role !== "user" || message.creationSource !== "mobile") return [];
    const request = readOrchestratorRequest(message.text);
    if (
      !request ||
      (!matchesRequest(args?.clientRequestId, request.id) &&
        !(args?.truncated === true && item.runId !== null && message.runId === item.runId))
    ) {
      return [];
    }
    const receipt = recentOrchestratorReceipt(environmentId, projection, message.id);
    const entry = receipt?.entries.find(({ key }) => key === item.id);
    return receipt && entry ? [{ receipt, entry }] : [];
  });
}

export function verifiedSentDestination(
  environmentId: EnvironmentId,
  requestId: string,
  entry: RoutingReceiptEntry,
  fetched?: OrchestrationV2TurnItem | null,
) {
  const evidence = resolveRoutingReceiptEntry(environmentId, requestId, entry, fetched);
  if (evidence?.kind !== "routed") return undefined;
  const item = entry.evidence ? entry.item : fetched;
  if (item?.type !== "dynamic_tool") return undefined;
  const { result } = readT3ToolCall(item.input, item.output);
  const output = result.data;
  const sent =
    routingTool(item.toolName) === "t3_thread_send"
      ? output?.delivery === "started" ||
        output?.delivery === "steered" ||
        output?.delivery === "restarted"
      : output?.status === "running" ||
        output?.status === "waiting" ||
        output?.status === "completed";
  return sent ? evidence.target : undefined;
}

function matchesRequest(operationId: unknown, requestId: string): operationId is string {
  return (
    typeof operationId === "string" &&
    (operationId.includes(":")
      ? operationId.startsWith(`${requestId}:`)
      : /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId) &&
        operationId.startsWith(`${requestId}-`))
  );
}

export function observedRoutingEvidence(
  environmentId: EnvironmentId,
  requestId: string,
  item: RoutingToolItem,
): ObservedRoutingEvidence | null {
  const tool = routingTool(item.toolName);
  if (!tool) return null;
  const { args, result } = readT3ToolCall(item.input, item.output);
  const operationId = args?.clientRequestId;
  if (!args || !matchesRequest(operationId, requestId)) return null;
  const output = result.data;
  const blocked = tool === "t3_thread_send" ? blockedDestination(environmentId, item) : null;
  if (blocked) return { operationId, ...blocked };
  if (output?.code === "remote_admission_pending") return { operationId, kind: "held" };
  if (output?.code === "remote_admission_denied") return { operationId, kind: "declined" };
  if (output?.code === "attach_required") return { operationId, kind: "attach-required" };
  if (output?.initialMessage === "unknown" || output?.preparation === "unknown_effect")
    return { operationId, kind: "unknown" };
  if (result.failed || item.status !== "completed" || typeof output?.link !== "string") return null;

  if (typeof output.runId !== "string" || !output.runId) return null;
  const namedEnvironment = args.environmentId ?? environmentId;
  const bareLink = parseThreadLinkHref(output.link);
  const candidates = bareLink
    ? threadLinkCandidates(bareLink, environmentId)
    : threadLinkRefs(output.link, environmentId);
  const target = candidates.find(
    (ref) => ref.environmentId === namedEnvironment && ref.threadId === output.threadId,
  );
  if (!target) return null;
  if (tool === "t3_thread_send" && args.threadId !== target.threadId) return null;
  if (
    tool === "t3_thread_send"
      ? output.delivery !== "started" &&
        output.delivery !== "queued" &&
        output.delivery !== "steered" &&
        output.delivery !== "restarted"
      : output.initialMessage !== undefined && output.initialMessage !== "accepted"
  )
    return null;

  return { operationId, kind: "routed", target };
}

function remoteTarget(
  environmentId: EnvironmentId,
  args: ReturnType<typeof readT3ToolCall>["args"],
) {
  if (
    typeof args?.environmentId !== "string" ||
    !args.environmentId ||
    args.environmentId === environmentId ||
    typeof args.threadId !== "string" ||
    !args.threadId
  )
    return null;
  return {
    environmentId: EnvironmentId.make(args.environmentId),
    threadId: ThreadId.make(args.threadId),
  };
}

function blockedDestination(environmentId: EnvironmentId, item: RoutingToolItem) {
  const { args, result } = readT3ToolCall(item.input, item.output);
  const target = remoteTarget(environmentId, args);
  return target &&
    result.failed &&
    result.data?.deliveryDisposition === DispatcherDestinationUnreachable.literal
    ? { kind: DispatcherDestinationUnreachable.literal, target }
    : null;
}

/** Uses the existing on-demand work-log detail when the stream withholds a tool result. */
export function routingReceiptEntries(
  environmentId: EnvironmentId,
  requestId: string,
  items: ReadonlyArray<DynamicToolItem>,
) {
  const entries: RoutingReceiptEntry[] = [];
  for (const item of items) {
    if (!routingTool(item.toolName)) continue;
    const { args } = readT3ToolCall(item.input, undefined);
    const operationId = args?.clientRequestId;
    const truncated = args?.truncated === true;
    if (!matchesRequest(operationId, requestId) && !truncated) continue;
    const evidence = observedRoutingEvidence(environmentId, requestId, item);
    entries.push({
      key: item.id,
      item,
      evidence,
      preflight: false,
      allowBlockedSend: true,
      fetch: !evidence && (item.outputOmitted === true || truncated),
    });
  }
  entries.sort((a, b) => b.item.ordinal - a.item.ordinal);
  // A refused retry cannot establish that another attempt never reached its destination.
  return entries.length > 1
    ? entries.map((entry) => ({
        ...entry,
        allowBlockedSend: false,
        evidence: entry.evidence?.kind === "destination_unreachable" ? null : entry.evidence,
      }))
    : entries;
}

export function resolveRoutingReceiptEntry(
  environmentId: EnvironmentId,
  requestId: string,
  entry: RoutingReceiptEntry,
  fetched: OrchestrationV2TurnItem | null | undefined,
) {
  const { item } = entry;
  if (
    entry.evidence ||
    fetched?.type !== "dynamic_tool" ||
    fetched.id !== item.id ||
    fetched.threadId !== item.threadId ||
    fetched.runId !== item.runId ||
    resolveT3McpToolId(fetched.toolName) !== resolveT3McpToolId(item.toolName)
  )
    return entry.evidence;
  if (entry.preflight) return blockedDestination(environmentId, fetched);
  const evidence = observedRoutingEvidence(environmentId, requestId, fetched);
  return !entry.allowBlockedSend && evidence?.kind === "destination_unreachable" ? null : evidence;
}

function blockedPreflight(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
  message: OrchestrationV2ThreadProjection["messages"][number],
  run: OrchestrationV2Run | undefined,
): RoutingReceiptEntry | null {
  // A read has no routing request ID. Attribute it only in a completed, unshared
  // request run that never attempted to route and checked a single remote destination.
  if (
    run?.status !== "completed" ||
    run.userMessageId !== message.id ||
    projection.messages.some(
      (other) => other.runId === run.id && other.role === "user" && other.id !== message.id,
    )
  )
    return null;
  const reads = [];
  for (const item of projection.turnItems) {
    if (item.runId !== run.id || item.threadId !== message.threadId || item.type !== "dynamic_tool")
      continue;
    const tool = resolveT3McpToolId(item.toolName);
    if (
      routingTool(item.toolName) ||
      tool === "t3_thread_handoff" ||
      tool === "delegate_task" ||
      tool === "create_threads"
    ) {
      return null;
    }
    if (tool !== "t3_thread_read") continue;
    const target = remoteTarget(environmentId, readT3ToolCall(item.input, undefined).args);
    if (target) reads.push({ item, target });
  }
  reads.sort((left, right) => right.item.ordinal - left.item.ordinal);
  const latest = reads[0];
  if (
    !latest ||
    reads.some(
      ({ target }) =>
        target.environmentId !== latest.target.environmentId ||
        target.threadId !== latest.target.threadId,
    )
  )
    return null;
  const { item } = latest;
  const evidence = blockedDestination(environmentId, item);
  if (!evidence && item.outputOmitted !== true) return null;
  return {
    key: item.id,
    item,
    evidence,
    preflight: true,
    allowBlockedSend: false,
    fetch: !evidence,
  };
}

export function dispatcherRunBinding(
  runs: OrchestrationV2ThreadProjection["runs"],
  threadId: ThreadId,
  messageId: MessageId,
  assignedRunId: RunId | null | undefined,
  observedRunId?: RunId,
) {
  const original = runs.find((run) => run.threadId === threadId && run.userMessageId === messageId);
  // The message assignment survives a queue-to-steer move. The old run still names
  // this message as its input, even after cancellation.
  const runId = assignedRunId ?? observedRunId ?? original?.id;
  const run = runs.find((entry) => entry.threadId === threadId && entry.id === runId);
  return { runId, run, superseded: original?.id === runId ? undefined : original };
}

export function dispatcherProviderFailure(
  run: OrchestrationV2ThreadProjection["runs"][number] | undefined,
  items: OrchestrationV2ThreadProjection["turnItems"],
  threadError?: {
    readonly lastError?: string | null;
    readonly lastErrorSource?: string | null;
  } | null,
) {
  const item = latestRootProviderFailureItem(run ?? null, items);
  const correlatedError =
    run && threadError?.lastErrorSource?.startsWith(`${run.id}@`) ? threadError.lastError : null;
  return { item, reason: item?.failure.message.trim() || correlatedError?.trim() || undefined };
}

const markdownParser = unified().use(remarkParse).freeze();
const receiptLabels = ["Destination", "What was sent", "Dispatch receipt", "Client request ID"];

function requestReplySections(markdown: string, requestId: string) {
  const source = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const { children } = markdownParser.parse(source);
  const sections: string[] = [];
  for (const [blockIndex, block] of children.entries()) {
    const start = block.position?.start.offset;
    const end = block.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    if (
      block.type === "heading" &&
      block.depth === 2 &&
      source.slice(start, end).trimEnd() === `${ORCHESTRATOR_ANSWER_HEADER}${requestId}`
    ) {
      const nextHeading = children.findIndex(
        (next, index) => index > blockIndex && next.type === "heading" && next.depth <= 2,
      );
      const body = children.slice(blockIndex + 1, nextHeading === -1 ? undefined : nextHeading);
      // A routing receipt belongs outside an answer. A mixed section has no reliable boundary.
      const mixed = body.some(
        (node) =>
          node.type === "list" &&
          node.children.some((item) => {
            const offset = item.position?.start.offset;
            return offset !== undefined && source.startsWith("- **Client request ID:** ", offset);
          }),
      );
      const answer = source.slice(end, children[nextHeading]?.position?.start.offset).trim();
      if (answer && !mixed) sections.push(answer);
    }
    if (block.type !== "list" || block.ordered) continue;
    // Each routing receipt has four adjacent bullets, ending in its operation's key.
    // A tool call's key alone cannot attribute neighboring assistant prose.
    for (let index = 0; index + receiptLabels.length <= block.children.length; index++) {
      const bullets = block.children.slice(index, index + receiptLabels.length).map((item) => {
        const itemStart = item.position?.start.offset;
        const itemEnd = item.position?.end.offset;
        return itemStart === undefined || itemEnd === undefined
          ? ""
          : source.slice(itemStart, itemEnd);
      });
      if (!bullets.every((bullet, i) => bullet.startsWith(`- **${receiptLabels[i]}:** `))) continue;
      const key = /^- \*\*Client request ID:\*\* `?([^\s`]+)`?\s*$/.exec(bullets[3] ?? "")?.[1];
      if (key && (key === requestId || key.startsWith(`${requestId}:`))) {
        sections.push(bullets.join("\n"));
      }
    }
  }
  return sections.join("\n\n") || undefined;
}

export function resolveDispatcherReply(
  projection:
    | (Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems"> & {
        readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
      })
    | undefined,
  request: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly requestId: string;
  },
  run: Pick<OrchestrationV2Run, "id" | "threadId" | "userMessageId" | "status"> | undefined,
): string | undefined {
  if (
    projection?.thread.id !== request.threadId ||
    run?.threadId !== request.threadId ||
    (run.status !== "completed" &&
      run.status !== "failed" &&
      run.status !== "interrupted" &&
      run.status !== "cancelled")
  ) {
    return undefined;
  }
  const shared =
    run.userMessageId !== request.messageId ||
    projection.messages.some(
      (message) =>
        message.threadId === run.threadId &&
        message.runId === run.id &&
        message.role === "user" &&
        message.id !== request.messageId,
    );
  const assistantItems = new Map(
    projection.turnItems.flatMap((item) =>
      item.type === "assistant_message" && item.threadId === run.threadId && item.runId === run.id
        ? [[item.messageId, item] as const]
        : [],
    ),
  );
  let legacy: string | undefined;
  for (let index = projection.messages.length - 1; index >= 0; index--) {
    const message = projection.messages[index];
    if (
      !message ||
      message.role !== "assistant" ||
      message.threadId !== run.threadId ||
      message.runId !== run.id ||
      message.streaming ||
      message.notification ||
      !message.text.trim()
    ) {
      continue;
    }
    const item = assistantItems.get(message.id);
    if (
      item?.delivery === "async" ||
      item?.phase === "commentary" ||
      item?.phase === "partial_answer" ||
      (item && (item.streaming || item.status !== "completed"))
    ) {
      continue;
    }
    const markdown = shared ? requestReplySections(message.text, request.requestId) : message.text;
    if (!markdown) continue;
    if (item?.phase === "final_answer") return markdown;
    // Older projections may have no phase. Only a successful run can establish its final reply.
    if (run.status === "completed") legacy ??= markdown;
  }
  return legacy;
}

export function latestDispatcherActivity(...dates: readonly (DateTime.Utc | null | undefined)[]) {
  return Math.max(
    ...dates.map((at) => (at ? DateTime.toEpochMillis(at) : Number.NEGATIVE_INFINITY)),
  );
}

export function recentOrchestratorReceipt(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection | undefined,
  messageId: OrchestrationV2ThreadProjection["messages"][number]["id"] | null,
  selection: "attempt" | "request" = "attempt",
  exactRequestId?: string,
) {
  if (!projection) return null;
  const belongsToDispatcher = (message: OrchestrationV2ThreadProjection["messages"][number]) =>
    message.threadId === projection.thread.id &&
    message.role === "user" &&
    message.creationSource === "mobile";
  const original =
    selection === "request" && messageId !== null
      ? projection.messages.find(
          (message) => message.id === messageId && belongsToDispatcher(message),
        )
      : undefined;
  const requestId = exactRequestId ?? (original && readOrchestratorRequest(original.text)?.id);
  for (let index = projection.messages.length - 1; index >= 0; index--) {
    const message = projection.messages[index];
    if (
      !message ||
      !belongsToDispatcher(message) ||
      (messageId !== null && !requestId && message.id !== messageId)
    )
      continue;
    const request = readOrchestratorRequest(message.text);
    if (!request || (requestId && request.id !== requestId)) continue;
    const binding = dispatcherRunBinding(
      projection.runs,
      message.threadId,
      message.id,
      message.runId,
    );
    const { run, runId } = binding;
    const calls = projection.turnItems.filter(
      (item): item is DynamicToolItem =>
        item.type === "dynamic_tool" &&
        item.threadId === message.threadId &&
        routingTool(item.toolName) !== null &&
        (item.runId === runId ||
          matchesRequest(readT3ToolCall(item.input, undefined).args?.clientRequestId, request.id)),
    );
    const entries = routingReceiptEntries(environmentId, request.id, calls);
    const sharedRun =
      run?.userMessageId !== message.id ||
      projection.messages.some(
        (other) =>
          other.threadId === message.threadId &&
          other.runId === runId &&
          other.role === "user" &&
          other.id !== message.id,
      );
    const preflight =
      calls.length === 0 ? blockedPreflight(environmentId, projection, message, run) : null;
    if (preflight) entries.push(preflight);
    const attributedEntries = sharedRun
      ? entries.map((entry) =>
          matchesRequest(
            readT3ToolCall(entry.item.input, undefined).args?.clientRequestId,
            request.id,
          )
            ? entry
            : { ...entry, unattributed: true },
        )
      : entries;
    return {
      messageId: message.id,
      text: request.text,
      status: run?.status ?? null,
      beforeStart: run?.startedAt === null,
      run,
      failure: dispatcherProviderFailure(run, projection.turnItems).reason,
      waitingForInput: projection.runtimeRequests.some(
        (entry) =>
          runId !== undefined &&
          entry.status === "pending" &&
          entry.kind !== "auth_refresh" &&
          projection.nodes.some((node) => node.id === entry.nodeId && node.runId === runId),
      ),
      requestId: request.id,
      attachments: message.attachments.map(({ name }) => name),
      entries: attributedEntries,
      activityAt: latestDispatcherActivity(
        message.updatedAt,
        message.createdAt,
        sharedRun ? undefined : run?.startedAt,
        sharedRun ? undefined : run?.completedAt,
        ...attributedEntries
          .filter((entry) => !entry.unattributed)
          .map(({ item }) => item.updatedAt),
      ),
    };
  }
  return null;
}
