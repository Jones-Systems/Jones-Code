import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import {
  type EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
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
  const entries = new Map<
    string,
    { key: string; item: DynamicToolItem; evidence: ObservedRoutingEvidence | null; fetch: boolean }
  >();
  for (const item of items) {
    if (!routingTool(item.toolName)) continue;
    const { args } = readT3ToolCall(item.input, undefined);
    const operationId = args?.clientRequestId;
    const matches = matchesRequest(operationId, requestId);
    // The stream may summarize large routing arguments as well as the result.
    const summarized = args?.truncated === true;
    if (!matches && !summarized) continue;
    const key = matches ? operationId : `item:${item.id}`;
    if ((entries.get(key)?.item.ordinal ?? -1) > item.ordinal) continue;
    const evidence = observedRoutingEvidence(environmentId, requestId, item);
    entries.set(key, {
      key,
      item,
      evidence,
      fetch: !evidence && item.outputOmitted === true,
    });
  }
  return [...entries.values()].sort((a, b) => b.item.ordinal - a.item.ordinal).slice(0, 3);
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
    const run = projection.runs.findLast((row) => row.userMessageId === message.id);
    const runId = run?.id ?? message.runId;
    const entries = routingReceiptEntries(
      environmentId,
      request.id,
      projection.turnItems.filter(
        (item): item is DynamicToolItem =>
          item.type === "dynamic_tool" &&
          item.threadId === message.threadId &&
          runId !== null &&
          item.runId === runId,
      ),
    );
    return {
      messageId: message.id,
      text: request.text,
      status: run?.status ?? null,
      waitingForInput: projection.runtimeRequests.some(
        (entry) =>
          runId !== null &&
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
