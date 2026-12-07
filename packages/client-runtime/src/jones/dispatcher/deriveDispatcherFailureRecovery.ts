import {
  CommandId,
  MessageId,
  missingWorkspaceMessage,
  type DispatcherSlotState,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  latestRootProviderFailureItem,
  latestUnheldRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@t3tools/shared/threadLinks";

import type { StartThreadTurnInput } from "../../operations/commands.ts";
import { readT3ToolCall } from "../../t3ToolSummary.ts";

export type DispatcherFailureKind = "run_failed" | "needs_checkout" | "needs_reset";
type RoutingCall = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "messages" | "turnItems" | "visibleTurnItems"
> & { readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id"> } & Partial<
    Pick<OrchestrationV2ThreadProjection, "runtimeRequests">
  >;

export function dispatcherSlotFailure(
  slot: DispatcherSlotState | undefined,
): DispatcherFailureKind | null {
  if (slot?.status !== "needs_reset") return null;
  if (slot.issueReason === "checkout_unavailable") return "needs_checkout";
  if (slot.issueReason === "run_failed" || (!slot.issueReason && slot.modelSummary))
    return "run_failed";
  return "needs_reset";
}

export const mobileDispatcherRequestPrefix =
  "Handle the following owner request as the Jones Code Orchestrator. \nJones mobile routing request v1: ";

export function readMobileDispatcherEnvelope(text: string) {
  if (!text.startsWith(mobileDispatcherRequestPrefix)) return null;
  const end = text.indexOf("\n", mobileDispatcherRequestPrefix.length);
  if (end <= mobileDispatcherRequestPrefix.length) return null;
  const separator = text.indexOf("\n\n", end);
  if (separator <= end) return null;
  return {
    id: text.slice(mobileDispatcherRequestPrefix.length, end),
    preamble: text.slice(end + 1, separator),
    body: text.slice(separator + 2),
  };
}

const agentMessageHeader = /^\*\*T3M\*\* · From (.+) · Sent: [^\n]+\n\n/u;

function originalPrompt(message: OrchestrationV2ConversationMessage) {
  const header = message.creationSource === "mcp" ? agentMessageHeader.exec(message.text) : null;
  let text = header ? message.text.slice(header[0].length) : message.text;
  const sender = header?.[1];
  const source =
    message.creationSource === "mobile" || text.startsWith(mobileDispatcherRequestPrefix)
      ? "mobile"
      : message.creationSource === "mcp" &&
          ((!message.senderThreadId && !message.linkedSender) ||
            /^\[Jarvis(?:[ \]]|$)/iu.test(sender ?? ""))
        ? "voice"
        : "desktop";

  for (
    let envelope = readMobileDispatcherEnvelope(text);
    envelope;
    envelope = readMobileDispatcherEnvelope(text)
  ) {
    text = envelope.body;
  }
  return { source, preview: text } as const;
}

function routingTool(item: RoutingCall) {
  const kind = resolveT3McpToolId(item.toolName);
  return kind === "t3_thread_send" || kind === "t3_thread_launch" ? kind : null;
}

/** Only link destinations reported by the tool itself, never those merely named in its inputs. */
export function dispatcherRoutingDestinations(ref: ScopedThreadRef, calls: readonly RoutingCall[]) {
  const destinations = new Map<string, ScopedThreadRef>();
  for (const item of calls) {
    const tool = routingTool(item);
    const { args, result } = readT3ToolCall(item.input, item.output);
    const output = result.data;
    if (
      !tool ||
      result.failed ||
      item.status !== "completed" ||
      typeof output?.link !== "string" ||
      typeof output.threadId !== "string"
    )
      continue;
    const delivered =
      tool === "t3_thread_send"
        ? ["started", "queued", "steered", "restarted"].some((status) => status === output.delivery)
        : output.initialMessage === "accepted" ||
          (output.initialMessage === undefined && typeof output.runId === "string");
    if (!delivered) continue;
    const parsed = parseThreadLinkHref(output.link);
    const targets = parsed
      ? threadLinkCandidates(parsed, ref.environmentId)
      : threadLinkRefs(output.link, ref.environmentId);
    for (const target of targets) {
      if (
        target.threadId !== output.threadId ||
        (args?.environmentId !== undefined && args.environmentId !== target.environmentId) ||
        (tool === "t3_thread_send" &&
          typeof args?.threadId === "string" &&
          args.threadId !== target.threadId)
      )
        continue;
      destinations.set(JSON.stringify([target.environmentId, target.threadId]), target);
    }
  }
  return [...destinations.values()];
}

function runError(
  run: OrchestrationV2Run & { readonly error?: string | { readonly message?: string } },
) {
  return typeof run.error === "string" ? run.error : run.error?.message;
}

export function deriveDispatcherFailureRecovery(input: {
  readonly ref: ScopedThreadRef;
  readonly projection: Projection | undefined;
  readonly slotFailure: DispatcherFailureKind | null;
  readonly live: boolean;
  readonly threadError?:
    | { readonly lastError?: string | null; readonly lastErrorSource?: string | null }
    | null
    | undefined;
}) {
  const { ref, slotFailure, threadError } = input;
  const projection = input.projection?.thread.id === ref.threadId ? input.projection : undefined;
  const runs = projection?.runs.filter((run) => run.threadId === ref.threadId) ?? [];
  const run = latestUnheldRun(runs);
  const kind = slotFailure ?? (run?.status === "failed" ? "run_failed" : null);
  if (!kind) return null;

  // An active or completed newer turn cannot supply the failed run's prompt or error.
  const relevantRun =
    run && (kind === "needs_checkout" || (kind === "run_failed" && run.status === "failed"))
      ? run
      : null;
  const checkout =
    kind === "needs_checkout"
      ? projection?.runtimeRequests?.findLast(
          (request) =>
            request.status === "pending" &&
            request.kind === "user_input" &&
            request.responseCapability.type === "message" &&
            request.responseCapability.checkoutRecovery !== undefined,
        )
      : undefined;
  const checkoutOffer =
    checkout?.responseCapability.type === "message"
      ? checkout.responseCapability.checkoutRecovery
      : undefined;
  const messageId = checkoutOffer?.messageId ?? relevantRun?.userMessageId;
  const message =
    messageId &&
    projection?.messages.find(
      (entry) =>
        entry.threadId === ref.threadId &&
        entry.id === messageId &&
        entry.role === "user" &&
        (checkoutOffer || entry.runId === null || entry.runId === relevantRun?.id),
    );
  const requestId = message ? readMobileDispatcherEnvelope(message.text)?.id : undefined;
  const turnItems = projection?.turnItems.filter((item) => item.threadId === ref.threadId) ?? [];
  const calls = turnItems.filter((item): item is RoutingCall => {
    if (item.type !== "dynamic_tool" || !routingTool(item)) return false;
    if (relevantRun && item.runId === relevantRun.id) return true;
    if (!requestId) return false;
    const operation = readT3ToolCall(item.input, undefined).args?.clientRequestId;
    return (
      typeof operation === "string" &&
      (operation.startsWith(requestId + ":") || operation.startsWith(requestId + "-"))
    );
  });
  const failure = latestRootProviderFailureItem(relevantRun, turnItems)?.failure;
  const correlatedError =
    relevantRun && threadError?.lastErrorSource?.startsWith(relevantRun.id + "@")
      ? threadError.lastError
      : null;
  const retryId = relevantRun ? "dispatcher-retry:" + relevantRun.id : null;
  const canRetry =
    kind === "run_failed" &&
    input.live &&
    !!message &&
    relevantRun?.status === "failed" &&
    relevantRun.startedAt === null &&
    relevantRun.workStartedAt === undefined &&
    (failure?.code === "queued_start_failed" || failure?.code === "context_handoff_unsupported") &&
    !projection?.visibleTurnItems.some(
      ({ item, sourceThreadId }) =>
        sourceThreadId === ref.threadId &&
        item.runId === relevantRun.id &&
        item.deferredWork?.cursor,
    ) &&
    calls.length === 0 &&
    !projection?.messages.some((entry) => entry.id === retryId) &&
    !message.context?.checkoutRecovery &&
    !runs.some((entry) => entry.status === "queued");
  return {
    kind,
    runId: relevantRun?.id,
    message: message || undefined,
    ...(message ? originalPrompt(message) : { source: undefined, preview: undefined }),
    reason:
      kind === "needs_checkout"
        ? checkoutOffer
          ? missingWorkspaceMessage(checkoutOffer.worktreePath)
          : undefined
        : kind === "run_failed"
          ? (relevantRun && runError(relevantRun)?.trim()) ||
            failure?.message.trim() ||
            correlatedError?.trim() ||
            undefined
          : undefined,
    calls,
    destinations: dispatcherRoutingDestinations(ref, calls),
    retryId: canRetry ? retryId : null,
  };
}

export type DispatcherFailureRecovery = NonNullable<
  ReturnType<typeof deriveDispatcherFailureRecovery>
>;

export function dispatcherRetryInput(
  ref: ScopedThreadRef,
  recovery: DispatcherFailureRecovery,
  settings: Pick<
    StartThreadTurnInput,
    "modelSelection" | "modelSelectionExplicit" | "runtimeMode" | "interactionMode"
  >,
): StartThreadTurnInput | null {
  const { retryId, message } = recovery;
  if (!message || !retryId) return null;
  return {
    ...settings,
    threadId: ref.threadId,
    commandId: CommandId.make(retryId),
    creationSource: message.creationSource,
    message: {
      messageId: MessageId.make(retryId),
      role: "user",
      text: message.text,
      attachments: message.attachments,
      ...(message.context ? { context: message.context } : {}),
    },
    dispatchMode: "queue",
    allowQueuedToolBoundaryDelivery: false,
    resendAfterSocketLoss: false,
  };
}
