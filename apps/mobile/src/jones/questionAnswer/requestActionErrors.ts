import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { m } from "../i18n/currentMessages";
import { appAtomRegistry } from "../../state/atom-registry";

export function requestActionErrorMessage(error: unknown, fallback: string): string {
  return errorDisplayMessage(typeof error === "string" ? new Error(error) : error, m) ?? fallback;
}

type RequestActionState = { readonly attempt?: symbol; readonly error?: string };

export const requestActionStateAtom = Atom.make<Record<string, RequestActionState>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:request-actions"),
);

onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
  const current = appAtomRegistry.get(requestActionStateAtom);
  const next = pruneResolvedUserInputDrafts(current, environmentId, threadId, pendingRequestIds);
  if (current !== next) appAtomRegistry.set(requestActionStateAtom, next);
});

export async function runRequestAction<A, E>(
  target: ScopedThreadRef,
  requestId: RuntimeRequestId,
  fallback: string,
  respond: () => Promise<AtomCommandResult<A, E>>,
  onSuccess?: () => void,
): Promise<AtomCommandResult<A, E> | undefined> {
  const key = userInputDraftKey(target.environmentId, target.threadId, requestId);
  const current = appAtomRegistry.get(requestActionStateAtom);
  if (current[key]?.attempt) return;
  const attempt = Symbol();
  appAtomRegistry.set(requestActionStateAtom, { ...current, [key]: { attempt } });

  let error: string | undefined;
  try {
    const result = await respond();
    if (result._tag === "Success") onSuccess?.();
    else if (!isAtomCommandInterrupted(result)) {
      error = requestActionErrorMessage(squashAtomCommandFailure(result), fallback);
    }
    return result;
  } catch (cause) {
    error = requestActionErrorMessage(cause, fallback);
  } finally {
    const current = appAtomRegistry.get(requestActionStateAtom);
    // The authoritative projection may have resolved this request during the RPC.
    if (current[key]?.attempt === attempt) {
      const next = { ...current };
      if (error) next[key] = { error };
      else delete next[key];
      appAtomRegistry.set(requestActionStateAtom, next);
    }
  }
}
