import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import type { EnvironmentRpcStreamValue, EnvironmentSubscriptionRpcTag } from "../rpc/client.ts";
import {
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "../state/runtime.ts";

/**
 * What an open subscription has delivered. An open stream never completes, so every value it
 * emits arrives as an `AsyncResult` success that is still `waiting`; this state has no such
 * field, so a reader cannot mistake a delivered value for one still loading.
 */
export type LiveSubscriptionState<A, E> =
  | { readonly status: "connecting" }
  | { readonly status: "live"; readonly value: A }
  | {
      readonly status: "failed";
      readonly cause: Cause.Cause<E>;
      /** The last value delivered before the failure, if any. */
      readonly previous: Option.Option<A>;
      /** A restart has been requested and has not delivered a value yet. */
      readonly retrying: boolean;
    };

const CONNECTING = { status: "connecting" } as const;

export function toLiveSubscriptionState<A, E>(
  result: AsyncResult.AsyncResult<A, E>,
): LiveSubscriptionState<A, E> {
  switch (result._tag) {
    case "Initial":
      return CONNECTING;
    case "Success":
      return { status: "live", value: result.value };
    case "Failure":
      return {
        status: "failed",
        cause: result.cause,
        previous: Option.map(result.previousSuccess, (success) => success.value),
        retrying: result.waiting,
      };
  }
}

/** The current value, or the last one delivered before a failure. */
export function latestLiveSubscriptionValue<A, E>(
  state: LiveSubscriptionState<A, E>,
): Option.Option<A> {
  switch (state.status) {
    case "connecting":
      return Option.none();
    case "live":
      return Option.some(state.value);
    case "failed":
      return state.previous;
  }
}

/** Finite `completeWhen` streams settle, so they keep `AsyncResult` semantics on the raw factory. */
type OpenOnly<Options> = Omit<Options, "completeWhen" | "completedTtlMs"> & {
  readonly completeWhen?: never;
  readonly completedTtlMs?: never;
};

type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };

function liveFamily<Input, A, E>(
  label: string,
  raw: (target: Target<Input>) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): (target: Target<Input>) => Atom.Atom<LiveSubscriptionState<A, E>> {
  // Keyed like the raw family, so each target maps one shared subscription. Refreshing the mapped
  // atom restarts that subscription, and its idle lifetime stays with the raw atom.
  const family = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, Input];
    return Atom.map(raw({ environmentId, input }), toLiveSubscriptionState<A, E>).pipe(
      Atom.withLabel(`${label}:live`),
    );
  });
  return (target) => family(JSON.stringify([target.environmentId, target.input]));
}

export function createLiveEnvironmentSubscriptionAtomFamily<R, ER, Input, A, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: OpenOnly<
    Parameters<typeof createEnvironmentSubscriptionAtomFamily<R, ER, Input, A, E>>[1]
  >,
) {
  return liveFamily(options.label, createEnvironmentSubscriptionAtomFamily(runtime, options));
}

export function createLiveEnvironmentRpcSubscriptionAtomFamily<
  R,
  ER,
  TTag extends EnvironmentSubscriptionRpcTag,
  B = EnvironmentRpcStreamValue<TTag>,
>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: OpenOnly<
    Parameters<typeof createEnvironmentRpcSubscriptionAtomFamily<R, ER, TTag, B>>[1]
  >,
) {
  return liveFamily(options.label, createEnvironmentRpcSubscriptionAtomFamily(runtime, options));
}
