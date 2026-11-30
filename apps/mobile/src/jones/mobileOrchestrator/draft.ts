import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";

export const UNASSIGNED_ORCHESTRATOR_DRAFT = "mobile-orchestrator:draft";
const SCOPED_DRAFT_PREFIX = "mobile-orchestrator:draft:";

type OrchestratorDraftTarget = { readonly environmentId: string; readonly threadId: string };

export function orchestratorDraftKey(target: OrchestratorDraftTarget): string {
  return SCOPED_DRAFT_PREFIX + JSON.stringify([target.environmentId, target.threadId]);
}

export function readOrchestratorDraftKey(key: string): ScopedThreadRef | null {
  if (!key.startsWith(SCOPED_DRAFT_PREFIX)) return null;
  try {
    const pair: unknown = JSON.parse(key.slice(SCOPED_DRAFT_PREFIX.length));
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      pair[0] === "" ||
      typeof pair[1] !== "string" ||
      pair[1] === ""
    )
      return null;
    return { environmentId: EnvironmentId.make(pair[0]), threadId: ThreadId.make(pair[1]) };
  } catch {
    return null;
  }
}

export function orchestratorOptionsKey(target: OrchestratorDraftTarget): string {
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
