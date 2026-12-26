import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import type {
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";

import { readOrchestratorRequest } from "./draft";

export type DynamicToolItem = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
export type RoutingToolItem = Pick<DynamicToolItem, "input" | "output" | "status" | "toolName">;
export type ErrorTurnItem = Extract<OrchestrationV2TurnItem, { type: "error" }>;

export type IndexedDispatcherProjection = Pick<
  OrchestrationV2ThreadProjection,
  "messages" | "runs" | "turnItems"
> & {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id">;
  readonly visibleTurnItems?: OrchestrationV2ThreadProjection["visibleTurnItems"];
  readonly runtimeRequests?: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "nodeId" | "status" | "kind">
  >;
  readonly nodes?: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["nodes"][number], "id" | "runId">
  >;
};

export interface ParsedToolCall {
  readonly resolvedTool: ReturnType<typeof resolveT3McpToolId>;
  readonly routingTool: "t3_thread_send" | "t3_thread_launch" | null;
  readonly args: ReturnType<typeof readT3ToolCall>["args"];
  readonly result: ReturnType<typeof readT3ToolCall>["result"];
  readonly clientRequestId: string | undefined;
}

export interface IndexedMobileRequest {
  readonly message: OrchestrationV2ConversationMessage;
  readonly request: { readonly id: string; readonly text: string };
}

export interface IndexedRoutingCall {
  readonly item: DynamicToolItem;
  readonly order: number;
}

interface UserMessageRunOccupancy {
  readonly firstId: MessageId;
  multiple: boolean;
}

export interface ProjectionDispatcherIndex {
  readonly threadId: ThreadId;
  readonly firstMobileRequestByMessageId: ReadonlyMap<MessageId, IndexedMobileRequest>;
  readonly latestMobileRequestByMessageId: ReadonlyMap<MessageId, IndexedMobileRequest>;
  readonly latestMobileRequestByRequestId: ReadonlyMap<string, IndexedMobileRequest>;
  readonly latestMobileRequest: IndexedMobileRequest | undefined;
  readonly runsById: ReadonlyMap<RunId, OrchestrationV2Run>;
  readonly runsByUserMessageId: ReadonlyMap<MessageId, OrchestrationV2Run>;
  readonly rootFailureByRunId: ReadonlyMap<RunId, ErrorTurnItem>;
  readonly anyThreadRootFailureByRunId: ReadonlyMap<RunId, ErrorTurnItem>;
  readonly routingCallsByRunId: ReadonlyMap<RunId, readonly IndexedRoutingCall[]>;
  readonly routingCallsByColonPrefix: ReadonlyMap<string, readonly IndexedRoutingCall[]>;
  readonly routingCallsByDashPrefix: ReadonlyMap<string, readonly IndexedRoutingCall[]>;
  readonly routingCallsByUuidDashPrefix: ReadonlyMap<string, readonly IndexedRoutingCall[]>;
  readonly preflightDisqualifiedRunIds: ReadonlySet<RunId>;
  readonly threadReadCallsByRunId: ReadonlyMap<RunId, readonly DynamicToolItem[]>;
  readonly deferredWorkByRunId: ReadonlyMap<RunId, readonly TurnItemId[]>;
  readonly pendingRuntimeRequestRunIds: ReadonlySet<RunId>;
  hasOtherUserMessageInRun(runId: RunId, messageId: MessageId, anyThread?: boolean): boolean;
}

export const UUID_REQUEST_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const EMPTY_ROUTING_CALLS: readonly DynamicToolItem[] = [];
export const EMPTY_DEFERRED_WORK: readonly TurnItemId[] = [];

const parsedToolCalls = new WeakMap<RoutingToolItem, ParsedToolCall>();
const projectionIndices = new WeakMap<IndexedDispatcherProjection, ProjectionDispatcherIndex>();

export function parseDispatcherToolCall(item: RoutingToolItem): ParsedToolCall {
  const cached = parsedToolCalls.get(item);
  if (cached !== undefined) return cached;
  const resolvedTool = resolveT3McpToolId(item.toolName);
  const routingTool =
    resolvedTool === "t3_thread_send" || resolvedTool === "t3_thread_launch" ? resolvedTool : null;
  const shouldParse = routingTool !== null || resolvedTool === "t3_thread_read";
  const { args, result } = shouldParse
    ? readT3ToolCall(item.input, item.output)
    : { args: undefined, result: { failed: false } };
  const rawId = args?.clientRequestId;
  const parsed: ParsedToolCall = {
    resolvedTool,
    routingTool,
    args,
    result,
    clientRequestId: typeof rawId === "string" ? rawId : undefined,
  };
  parsedToolCalls.set(item, parsed);
  return parsed;
}

export function matchesReceiptRequest(
  operationId: unknown,
  requestId: string,
): operationId is string {
  return (
    typeof operationId === "string" &&
    (operationId.includes(":")
      ? operationId.startsWith(`${requestId}:`)
      : UUID_REQUEST_ID_PATTERN.test(requestId) && operationId.startsWith(`${requestId}-`))
  );
}

function appendToMapList<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function recordUserMessageOccupancy(
  map: Map<RunId, UserMessageRunOccupancy>,
  runId: RunId,
  messageId: MessageId,
) {
  const existing = map.get(runId);
  if (!existing) {
    map.set(runId, { firstId: messageId, multiple: false });
  } else if (existing.firstId !== messageId) {
    existing.multiple = true;
  }
}

function isLaterErrorItem(item: ErrorTurnItem, latest: ErrorTurnItem | undefined): boolean {
  if (latest === undefined) return true;
  const itemMs = DateTime.toEpochMillis(item.updatedAt);
  const latestMs = DateTime.toEpochMillis(latest.updatedAt);
  return (
    itemMs > latestMs ||
    (itemMs === latestMs &&
      (item.ordinal > latest.ordinal || (item.ordinal === latest.ordinal && item.id > latest.id)))
  );
}

function buildProjectionDispatcherIndex(
  projection: IndexedDispatcherProjection,
): ProjectionDispatcherIndex {
  const threadId = projection.thread.id;
  const firstMobileRequestByMessageId = new Map<MessageId, IndexedMobileRequest>();
  const seenMobileUserMessageIds = new Set<MessageId>();
  const latestMobileRequestByMessageId = new Map<MessageId, IndexedMobileRequest>();
  const latestMobileRequestByRequestId = new Map<string, IndexedMobileRequest>();
  let latestMobileRequest: IndexedMobileRequest | undefined;
  const threadUserMessagesByRunId = new Map<RunId, UserMessageRunOccupancy>();
  const anyThreadUserMessagesByRunId = new Map<RunId, UserMessageRunOccupancy>();

  for (const message of projection.messages) {
    if (message.role === "user" && message.runId !== null) {
      recordUserMessageOccupancy(anyThreadUserMessagesByRunId, message.runId, message.id);
      if (message.threadId === threadId) {
        recordUserMessageOccupancy(threadUserMessagesByRunId, message.runId, message.id);
      }
    }
    if (
      message.threadId !== threadId ||
      message.role !== "user" ||
      message.creationSource !== "mobile"
    ) {
      continue;
    }
    const isFirstForId = !seenMobileUserMessageIds.has(message.id);
    if (isFirstForId) seenMobileUserMessageIds.add(message.id);
    const request = readOrchestratorRequest(message.text);
    if (!request) continue;
    const entry: IndexedMobileRequest = { message, request };
    if (isFirstForId) firstMobileRequestByMessageId.set(message.id, entry);
    latestMobileRequestByMessageId.set(message.id, entry);
    latestMobileRequestByRequestId.set(request.id, entry);
    latestMobileRequest = entry;
  }

  const runsById = new Map<RunId, OrchestrationV2Run>();
  const runsByUserMessageId = new Map<MessageId, OrchestrationV2Run>();
  for (const run of projection.runs) {
    if (run.threadId !== threadId) continue;
    if (!runsById.has(run.id)) runsById.set(run.id, run);
    if (!runsByUserMessageId.has(run.userMessageId)) {
      runsByUserMessageId.set(run.userMessageId, run);
    }
  }

  const rootFailureByRunId = new Map<RunId, ErrorTurnItem>();
  let anyThreadRootFailureMap: Map<RunId, ErrorTurnItem> | null = null;
  const routingCallsByRunId = new Map<RunId, IndexedRoutingCall[]>();
  const routingCallsByColonPrefix = new Map<string, IndexedRoutingCall[]>();
  const routingCallsByDashPrefix = new Map<string, IndexedRoutingCall[]>();
  const routingCallsByUuidDashPrefix = new Map<string, IndexedRoutingCall[]>();
  const preflightDisqualifiedRunIds = new Set<RunId>();
  const threadReadCallsByRunId = new Map<RunId, DynamicToolItem[]>();

  for (let order = 0; order < projection.turnItems.length; order += 1) {
    const item = projection.turnItems[order]!;
    if (item.type === "error") {
      if (item.status === "failed" && item.runId !== null) {
        const run = runsById.get(item.runId);
        if (run?.status === "failed" && item.nodeId === run.rootNodeId) {
          if (item.threadId === threadId) {
            if (isLaterErrorItem(item, rootFailureByRunId.get(run.id))) {
              rootFailureByRunId.set(run.id, item);
            }
            if (
              anyThreadRootFailureMap &&
              isLaterErrorItem(item, anyThreadRootFailureMap.get(run.id))
            ) {
              anyThreadRootFailureMap.set(run.id, item);
            }
          } else {
            anyThreadRootFailureMap ??= new Map(rootFailureByRunId);
            if (isLaterErrorItem(item, anyThreadRootFailureMap.get(run.id))) {
              anyThreadRootFailureMap.set(run.id, item);
            }
          }
        }
      }
      continue;
    }

    if (item.type !== "dynamic_tool" || item.threadId !== threadId) continue;
    const parsed = parseDispatcherToolCall(item);
    if (parsed.routingTool !== null) {
      const indexed: IndexedRoutingCall = { item, order };
      if (item.runId !== null) {
        appendToMapList(routingCallsByRunId, item.runId, indexed);
        preflightDisqualifiedRunIds.add(item.runId);
      }
      const opId = parsed.clientRequestId;
      if (opId !== undefined) {
        let hasColon = false;
        for (let pos = opId.indexOf(":"); pos !== -1; pos = opId.indexOf(":", pos + 1)) {
          hasColon = true;
          if (pos > 0) appendToMapList(routingCallsByColonPrefix, opId.slice(0, pos), indexed);
        }
        for (let pos = opId.indexOf("-"); pos !== -1; pos = opId.indexOf("-", pos + 1)) {
          if (pos > 0) appendToMapList(routingCallsByDashPrefix, opId.slice(0, pos), indexed);
        }
        if (!hasColon && opId.length > 36 && opId[36] === "-") {
          const prefix = opId.slice(0, 36);
          if (UUID_REQUEST_ID_PATTERN.test(prefix)) {
            appendToMapList(routingCallsByUuidDashPrefix, prefix, indexed);
          }
        }
      }
    } else if (item.runId !== null) {
      if (
        parsed.resolvedTool === "t3_thread_handoff" ||
        parsed.resolvedTool === "delegate_task" ||
        parsed.resolvedTool === "create_threads"
      ) {
        preflightDisqualifiedRunIds.add(item.runId);
      } else if (parsed.resolvedTool === "t3_thread_read") {
        appendToMapList(threadReadCallsByRunId, item.runId, item);
      }
    }
  }

  const deferredWorkByRunId = new Map<RunId, TurnItemId[]>();
  if (projection.visibleTurnItems) {
    for (const { item, sourceItemId, sourceThreadId } of projection.visibleTurnItems) {
      if (sourceThreadId === threadId && item.runId !== null && item.deferredWork?.cursor) {
        appendToMapList(deferredWorkByRunId, item.runId, sourceItemId);
      }
    }
  }

  const pendingRuntimeRequestRunIds = new Set<RunId>();
  if (projection.runtimeRequests && projection.runtimeRequests.length > 0 && projection.nodes) {
    const pendingNodeIds = new Set<NodeId>();
    for (const entry of projection.runtimeRequests) {
      if (entry.status === "pending" && entry.kind !== "auth_refresh") {
        pendingNodeIds.add(entry.nodeId);
      }
    }
    if (pendingNodeIds.size > 0) {
      for (const node of projection.nodes) {
        if (pendingNodeIds.has(node.id) && node.runId !== null) {
          pendingRuntimeRequestRunIds.add(node.runId);
        }
      }
    }
  }

  return {
    threadId,
    firstMobileRequestByMessageId,
    latestMobileRequestByMessageId,
    latestMobileRequestByRequestId,
    latestMobileRequest,
    runsById,
    runsByUserMessageId,
    rootFailureByRunId,
    anyThreadRootFailureByRunId: anyThreadRootFailureMap ?? rootFailureByRunId,
    routingCallsByRunId,
    routingCallsByColonPrefix,
    routingCallsByDashPrefix,
    routingCallsByUuidDashPrefix,
    preflightDisqualifiedRunIds,
    threadReadCallsByRunId,
    deferredWorkByRunId,
    pendingRuntimeRequestRunIds,
    hasOtherUserMessageInRun(runId: RunId, messageId: MessageId, anyThread = false) {
      const occupancy = (anyThread ? anyThreadUserMessagesByRunId : threadUserMessagesByRunId).get(
        runId,
      );
      return occupancy !== undefined && (occupancy.multiple || occupancy.firstId !== messageId);
    },
  };
}

/**
 * Returns an O(1)-lookup index computed once per immutable thread projection object.
 */
export function getProjectionDispatcherIndex(
  projection: IndexedDispatcherProjection,
): ProjectionDispatcherIndex {
  let index = projectionIndices.get(projection);
  if (index === undefined) {
    index = buildProjectionDispatcherIndex(projection);
    projectionIndices.set(projection, index);
  }
  return index;
}

export function mergeIndexedRoutingCalls(
  lists: ReadonlyArray<readonly IndexedRoutingCall[] | undefined>,
): readonly DynamicToolItem[] {
  let nonEmptyCount = 0;
  let single: readonly IndexedRoutingCall[] | undefined;
  for (const list of lists) {
    if (list && list.length > 0) {
      nonEmptyCount += 1;
      single = list;
    }
  }
  if (nonEmptyCount === 0) return EMPTY_ROUTING_CALLS;
  if (nonEmptyCount === 1 && single) {
    return single.map((entry) => entry.item);
  }
  const merged: IndexedRoutingCall[] = [];
  const seen = new Set<number>();
  for (const list of lists) {
    if (!list) continue;
    for (const entry of list) {
      if (seen.has(entry.order)) continue;
      seen.add(entry.order);
      merged.push(entry);
    }
  }
  merged.sort((left, right) => left.order - right.order);
  return merged.map((entry) => entry.item);
}
