import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";

/**
 * A session-issued thread credential changes on every restart or re-issue, so a
 * caller's retry key belongs to the thread instead. Synthetic, replayed and
 * client scopes already have a stable namespace and keep it.
 */
export const callerKeyNamespace = (
  scope: Pick<McpInvocationScope, "issuedAt" | "requestNamespace" | "thread">,
): string => {
  const thread = scope.thread;
  if (thread === undefined || scope.issuedAt <= 0) return scope.requestNamespace;
  if (scope.requestNamespace !== thread.providerSessionId) return scope.requestNamespace;
  return thread.subagent === true
    ? `thread:${thread.threadId}:subagent`
    : `thread:${thread.threadId}`;
};
