// oxlint-disable effecttsgo/node-builtin-import -- The forwarded wire ID is deterministic and shared with local launch receipt guards.
import * as NodeCrypto from "node:crypto";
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

/** Reserve the historical suffix spelling for subagents. */
export const legacyLinkedLaunchKeyNamespace = (scope: KeyScope): string =>
  issuedThread(scope)?.subagent === true
    ? `${callerKeyNamespace(scope)}:subagent`
    : launchCallerKeyNamespace(scope);

export const forwardedRequestId = (namespace: string, clientRequestId: string): string =>
  `fwd:${NodeCrypto.createHash("sha256").update(`${namespace}\n${clientRequestId}`).digest("hex")}`;

/** Primary first, followed by historical aliases that require stored caller evidence. */
export const launchForwardedRequestIds = (scope: KeyScope, clientRequestId: string) =>
  [launchCallerKeyNamespace(scope), ...legacyLaunchKeyNamespaces(scope)].map((namespace) =>
    forwardedRequestId(namespace, clientRequestId),
  );

/** The scope with its request namespace replaced by the caller's key namespace. */
export const callerKeyScope = <S extends KeyScope>(scope: S): S => ({
  ...scope,
  requestNamespace: callerKeyNamespace(scope),
});
