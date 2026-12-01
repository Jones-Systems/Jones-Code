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

/** Keep new launch keys clear of the old subagent spelling for a different thread. */
export const launchCallerKeyNamespace = (scope: KeyScope): string => {
  const threadId = issuedThread(scope)?.threadId;
  return threadId?.endsWith(":subagent") ? `thread-launch:${threadId}` : callerKeyNamespace(scope);
};

/**
 * These spellings require persisted caller evidence because a thread ID can
 * itself end in ":subagent".
 */
export const legacyLaunchKeyNamespaces = (scope: KeyScope): ReadonlyArray<string> => {
  const thread = issuedThread(scope);
  if (thread === undefined) return [];
  const primary = callerKeyNamespace(scope);
  return [...(launchCallerKeyNamespace(scope) === primary ? [] : [primary]), `${primary}:subagent`];
};

/** Keep the historical subagent wire key across receiver versions. */
export const legacyLinkedLaunchKeyNamespace = (scope: KeyScope): string => {
  const thread = issuedThread(scope);
  return thread?.subagent === true && !thread.threadId.endsWith(":subagent")
    ? `${callerKeyNamespace(scope)}:subagent`
    : launchCallerKeyNamespace(scope);
};

/** The scope with its request namespace replaced by the caller's key namespace. */
export const callerKeyScope = <S extends KeyScope>(scope: S): S => ({
  ...scope,
  requestNamespace: callerKeyNamespace(scope),
});
