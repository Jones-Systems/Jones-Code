import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";

const EMPTY_ASYNC_RESULT_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("mobile-environment-query:empty"),
);

export interface EnvironmentQueryView<A> {
  readonly data: A | null;
  readonly successResult: AsyncResult.Success<A, unknown> | null;
  readonly error: string | null;
  readonly failure: unknown;
  readonly isPending: boolean;
  readonly isSuccess: boolean;
  readonly refresh: () => void;
}

/** What a request cut off by a dropped connection says; it carries no error of its own. */
export const ENVIRONMENT_REQUEST_INTERRUPTED = msg("The connection dropped before this finished.");

export function formatEnvironmentQueryError(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver,
): string {
  if (Cause.hasInterruptsOnly(cause)) return resolve(ENVIRONMENT_REQUEST_INTERRUPTED);
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : resolve(msg("The environment request failed."));
}

function environmentResultView<A, E>(
  result: AsyncResult.AsyncResult<A, E>,
  view: Pick<EnvironmentQueryView<A>, "successResult" | "isPending" | "refresh">,
  resolve: MessageResolver,
): EnvironmentQueryView<A> {
  return {
    data: AsyncResult.getOrElse(result, () => null),
    successResult: view.successResult,
    failure: result._tag === "Failure" ? Cause.squash(result.cause) : null,
    error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : null,
    isPending: view.isPending,
    isSuccess: result._tag === "Success",
    refresh: view.refresh,
  };
}

/**
 * For a request that settles: a unary query or a stream that completes (`completeWhen`).
 * `isPending` follows `waiting`, so it also covers a refetch. Read an open subscription with
 * `useEnvironmentSubscription` instead.
 */
export function useEnvironmentQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): EnvironmentQueryView<A> {
  const selectedAtom = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const result = useAtomValue(selectedAtom);
  const refresh = useAtomRefresh(selectedAtom);
  const resolve = useMessages();
  return environmentResultView(
    result,
    {
      // Data may be structurally shared; only a settled success proves a new response.
      successResult: result._tag === "Success" && !result.waiting ? result : null,
      isPending: atom !== null && result.waiting,
      refresh,
    },
    resolve,
  );
}

/**
 * For an open subscription stream that never completes. Each value it emits arrives as a
 * success that is still `waiting`, so `isPending` holds only until the first value or failure,
 * and every emitted success counts as a new response.
 */
export function useEnvironmentSubscription<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): EnvironmentQueryView<A> {
  const selectedAtom = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const result = useAtomValue(selectedAtom);
  const refresh = useAtomRefresh(selectedAtom);
  const resolve = useMessages();
  return environmentResultView(
    result,
    {
      successResult: result._tag === "Success" ? result : null,
      isPending: atom !== null && result._tag === "Initial",
      refresh,
    },
    resolve,
  );
}
