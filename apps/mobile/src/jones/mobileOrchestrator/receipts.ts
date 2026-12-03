import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import {
  type EnvironmentId,
  type MessageId,
  type RunId,
  type ThreadId,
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

import { readOrchestratorRequest } from "./draft";

export type RoutingEvidence =
  | { readonly kind: "routed"; readonly target: ScopedThreadRef }
  | { readonly kind: "held" | "declined" | "unknown" | "attach-required" };
type ObservedRoutingEvidence = RoutingEvidence & { readonly operationId: string };

type DynamicToolItem = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
type RoutingToolItem = Pick<DynamicToolItem, "input" | "output" | "status" | "toolName">;

function routingTool(toolName: string | null) {
  const tool = resolveT3McpToolId(toolName);
  return tool === "t3_thread_send" || tool === "t3_thread_launch" ? tool : null;
}

function matchesRequest(operationId: unknown, requestId: string): operationId is string {
  return (
    typeof operationId === "string" &&
    (operationId.startsWith(`${requestId}:`) || operationId.startsWith(`${requestId}-`))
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

/** Uses the existing on-demand work-log detail when the stream withholds a tool result. */
export function routingReceiptEntries(
  environmentId: EnvironmentId,
  requestId: string,
  items: ReadonlyArray<DynamicToolItem>,
) {
  const entries = [];
  for (const item of items) {
    if (!routingTool(item.toolName)) continue;
    const { args } = readT3ToolCall(item.input, undefined);
    const operationId = args?.clientRequestId;
    const matches = matchesRequest(operationId, requestId);
    if (!matches && args?.truncated !== true) continue;
    const key = item.id;
    const evidence = observedRoutingEvidence(environmentId, requestId, item);
    entries.push({
      key,
      item,
      evidence,
      fetch: !evidence && item.outputOmitted === true,
    });
  }
  return entries.sort((a, b) => b.item.ordinal - a.item.ordinal);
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

export function recentOrchestratorReceipt(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection | undefined,
  messageId: OrchestrationV2ThreadProjection["messages"][number]["id"] | null,
) {
  if (!projection) return null;
  for (let index = projection.messages.length - 1; index >= 0; index--) {
    const message = projection.messages[index];
    if (
      !message ||
      message.role !== "user" ||
      message.creationSource !== "mobile" ||
      (messageId !== null && message.id !== messageId)
    )
      continue;
    const request = readOrchestratorRequest(message.text);
    if (!request) continue;
    const { run, runId, superseded } = dispatcherRunBinding(
      projection.runs,
      message.threadId,
      message.id,
      message.runId,
    );
    const entries = routingReceiptEntries(
      environmentId,
      request.id,
      projection.turnItems.filter(
        (item): item is DynamicToolItem =>
          item.type === "dynamic_tool" &&
          item.threadId === message.threadId &&
          (item.runId === runId ||
            matchesRequest(
              readT3ToolCall(item.input, undefined).args?.clientRequestId,
              request.id,
            )),
      ),
    );
    return {
      messageId: message.id,
      text: request.text,
      status: run?.status ?? null,
      beforeStart: run?.startedAt === null,
      run,
      superseded,
      failure: dispatcherProviderFailure(run, projection.turnItems).reason,
      waitingForInput: projection.runtimeRequests.some(
        (entry) =>
          runId !== undefined &&
          entry.status === "pending" &&
          entry.kind !== "auth_refresh" &&
          projection.nodes.some((node) => node.id === entry.nodeId && node.runId === runId),
      ),
      requestId: request.id,
      entries,
    };
  }
  return null;
}
