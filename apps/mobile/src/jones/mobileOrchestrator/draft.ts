import type { OrchestratorThreadRef } from "./queues";

export const ORCHESTRATOR_TEXT_DRAFT_KEY = "mobile-orchestrator:draft";

export function orchestratorOptionsKey(target: OrchestratorThreadRef): string {
  return JSON.stringify(["mobile-orchestrator-options", target.environmentId, target.threadId]);
}

const ROUTING_HEADER = "Handle the following owner request as the Jones Code Orchestrator. ";
const REQUEST_MARKER = "Jones mobile routing request v1: ";

export function orchestratorRequest(text: string, requestId: string): string {
  return (
    ROUTING_HEADER +
    `\n${REQUEST_MARKER}${requestId}\n` +
    "Use the Jones Code thread and Workstream tools to resolve the destination from current evidence. " +
    "Treat this thread as the dispatcher. Reuse the intended conversation when possible. For new work, " +
    "look up its project, execution environment, and Workstream using the available tools. " +
    "Use t3_thread_send for existing conversations and t3_thread_launch for independent new ones. " +
    "Read and verify the destination's environment and thread or project IDs before acting. " +
    "Use expectedThreadCreatedAt on existing destinations when available. " +
    "Preserve its settings unless the owner requests a change. Observe existing authority and approvals. " +
    "If a material ambiguity remains after lookup, use t3_request_user_response (or the available native input tool) here. " +
    `Use a stable clientRequestId for each routing operation in the form ${requestId}:<action>. ` +
    "Report the destination and thread link when known, based on the dispatch receipt. Include held or unknown outcomes. " +
    "Reconcile a possibly accepted operation before repeating it.\n\n" +
    text
  );
}

/** Read only for an outbox record explicitly marked as an Orchestrator request. */
export function recoverOrchestratorDraft(text: string): string {
  const separator = text.indexOf("\n\n");
  return text.startsWith(ROUTING_HEADER) && separator !== -1 ? text.slice(separator + 2) : text;
}

export function readOrchestratorRequest(text: string): { id: string; text: string } | null {
  const prefix = `${ROUTING_HEADER}\n${REQUEST_MARKER}`;
  if (!text.startsWith(prefix)) return null;
  const end = text.indexOf("\n", prefix.length);
  const id = end < 0 ? "" : text.slice(prefix.length, end);
  return id ? { id, text: recoverOrchestratorDraft(text) } : null;
}
