import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";

type KeyScope = Pick<McpInvocationScope, "registryIssued" | "requestNamespace" | "thread">;

const issuedThread = (scope: KeyScope) => (scope.registryIssued ? scope.thread : undefined);

/**
 * A session-issued thread credential changes on every restart or re-issue, so a
 * caller's retry key belongs to the thread instead. Synthetic, replayed and
 * client scopes already have a stable namespace and keep it.
 */
export const callerKeyNamespace = (scope: KeyScope): string => {
  const thread = issuedThread(scope);
  return thread === undefined ? scope.requestNamespace : `thread:${thread.threadId}`;
};

/**
 * Previously issued subagent keys can be read under this spelling. Check it
 * regardless of the current subagent flag to find keys from earlier runs.
 */
export const legacyCallerKeyNamespaces = (scope: KeyScope): ReadonlyArray<string> => {
  const thread = issuedThread(scope);
  return thread === undefined ? [] : [`thread:${thread.threadId}:subagent`];
};

/** The scope with its request namespace replaced by the caller's key namespace. */
export const callerKeyScope = <S extends KeyScope>(scope: S): S => ({
  ...scope,
  requestNamespace: callerKeyNamespace(scope),
});
