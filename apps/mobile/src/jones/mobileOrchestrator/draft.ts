import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";

export const UNASSIGNED_ORCHESTRATOR_DRAFT = "mobile-orchestrator:draft";
const SCOPED_DRAFT_PREFIX = "mobile-orchestrator:draft:";

type OrchestratorDraftTarget = { readonly environmentId: string; readonly threadId: string };

export function orchestratorDraftKey(target: OrchestratorDraftTarget): string {
  return SCOPED_DRAFT_PREFIX + JSON.stringify([target.environmentId, target.threadId]);
}

export function orchestratorRecoveryDraftKey(target: OrchestratorDraftTarget): string {
  return SCOPED_DRAFT_PREFIX + JSON.stringify([target.environmentId, target.threadId, "recovery"]);
}

export function readOrchestratorDraftKey(key: string): ScopedThreadRef | null {
  if (!key.startsWith(SCOPED_DRAFT_PREFIX)) return null;
  try {
    const pair: unknown = JSON.parse(key.slice(SCOPED_DRAFT_PREFIX.length));
    if (
      !Array.isArray(pair) ||
      (pair.length !== 2 && !(pair.length === 3 && pair[2] === "recovery")) ||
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
    "Verify the destination and permissions with Jones Code thread and Workstream tools. " +
    "Reuse threads via t3_thread_send with their existing settings and expectedThreadCreatedAt when available. " +
    "For new work, use t3_thread_launch with Gemini Mode and a Gemini/Antigravity model verified in the destination catalog. " +
    "Hold dispatch and report any unresolved route or unavailable Gemini model. " +
    "Apply this mobile default here and pass it in each new thread's launch message: use a low-interruption posture between Standard and Goal Autonomy. Explicit Goal Autonomy or no responses mode takes full precedence. " +
    "Handle routine and reversible choices autonomously. Before asking about a nontrivial design or approach tradeoff, get independent recommendations from the Three-provider Council (Neon High, Astra Extra High, Fable 5.2 High). Have Neon High synthesize and proceed if a clear winner emerges. " +
    "Escalate via t3_request_user_response only when a genuinely incomplete or cut-off message leaves owner intent missing, the council remains split on a high-stakes arbitrary preference, or a real authority or safety boundary requires the owner. For missing intent, ask one free-text question (omit choices) and wait. " +
    "If a destination needs a pasted image, give it the dispatcher thread ID, the message ID, and a brief image description so it can inspect the original without copying it. " +
    "For an uncertain resend or continuation, reconcile routing under the original request ID before acting. If it was routed, report that receipt. If still unknown, hold and report the uncertain delivery. " +
    "Use clientRequestId <request-id>:<action> for each operation. Reconcile unknown delivery before retrying. " +
    "Reply with one sentence stating the outcome and linking the destination when known, then these exact bullets with live values:\n" +
    "- **Destination:** Thread and environment\n" +
    "- **What was sent:** Brief summary\n" +
    "- **Dispatch receipt:** Actual delivery, status, and run ID when returned. Say if held or unknown.\n" +
    "- **Client request ID:** The operation's key\n\n" +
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
