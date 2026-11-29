import { readT3ToolCall } from "@t3tools/client-runtime/t3ToolSummary";
import {
  type EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";

import { readOrchestratorRequest } from "./draft";

export type RoutingEvidence =
  | { readonly kind: "routed"; readonly target: ScopedThreadRef }
  | { readonly kind: "held" | "declined" | "unknown" | "attach-required" };
type ObservedRoutingEvidence = RoutingEvidence & { readonly operationId: string };

type RoutingToolItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "input" | "output" | "status" | "toolName"
>;

export function observedRoutingEvidence(
  environmentId: EnvironmentId,
  requestId: string,
  item: RoutingToolItem,
): ObservedRoutingEvidence | null {
  const tool = resolveT3McpToolId(item.toolName);
  if (tool !== "t3_thread_send" && tool !== "t3_thread_launch") return null;
  const { args, result } = readT3ToolCall(item.input, item.output);
  if (
    typeof args?.clientRequestId !== "string" ||
    (!args.clientRequestId.startsWith(`${requestId}:`) &&
      !args.clientRequestId.startsWith(`${requestId}-`))
  )
    return null;

  const operationId = args.clientRequestId;
  const output = result.data;
  if (output?.code === "remote_admission_pending") return { operationId, kind: "held" };
  if (output?.code === "remote_admission_denied") return { operationId, kind: "declined" };
  if (output?.code === "attach_required") return { operationId, kind: "attach-required" };
  if (output?.initialMessage === "unknown" || output?.preparation === "unknown_effect")
    return { operationId, kind: "unknown" };
  if (result.failed || item.status !== "completed" || typeof output?.link !== "string") return null;

  const link = parseThreadLinkHref(output.link);
  if (!link || typeof output.runId !== "string") return null;
  const namedEnvironment = args.environmentId ?? environmentId;
  const target = threadLinkCandidates(link, environmentId).find(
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
    const operations = new Map<string, { ordinal: number; evidence: ObservedRoutingEvidence }>();
    for (const item of projection.turnItems) {
      if (
        item.threadId !== message.threadId ||
        runId === null ||
        item.runId !== runId ||
        item.type !== "dynamic_tool"
      )
        continue;
      const evidence = observedRoutingEvidence(environmentId, request.id, item);
      if (!evidence) continue;
      const previous = operations.get(evidence.operationId);
      if (!previous || item.ordinal > previous.ordinal) {
        operations.set(evidence.operationId, { ordinal: item.ordinal, evidence });
      }
    }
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
      evidence: Array.from(operations.values(), ({ evidence }) => evidence),
    };
  }
  return null;
}
