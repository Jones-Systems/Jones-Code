import { useAtomValue } from "@effect/atom-react";
import {
  applyAttentionInboxEvent,
  type AttentionInboxState,
} from "@t3tools/client-runtime/jones/attention-notifications";
import {
  createLiveEnvironmentRpcSubscriptionAtomFamily,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import { requestGuarded } from "@t3tools/client-runtime/rpc";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import type { GuardHoldListInput } from "@t3tools/contracts/jones/attentionInbox";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { inboxIsAwaited } from "./attentionStack";

// Remount on a new session and keep checking for new holds during a prolonged inbox outage.
export const pendingHolds = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "web:thread-guard-holds",
  idleTtlMs: 0,
  refreshIntervalMs: 30_000,
  execute: (input: GuardHoldListInput) => requestGuarded("guardHold.list", input),
});

// The subscription opens with a snapshot and then sends deltas; folding them here keeps one
// current copy per environment. A resubscription opens with a fresh snapshot, which replaces it.
const subscribe = createLiveEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "web:attention-inbox",
  tag: "attentionInbox.subscribe",
  idleTtlMs: 0,
  transform: (events) =>
    events.pipe(
      Stream.scan((): AttentionInboxState | null => null, applyAttentionInboxEvent),
      Stream.filter((state): state is AttentionInboxState => state !== null),
    ),
});

// One timer per mounted inbox, shared by all readers. The supervisor still owns the socket.
export function recoveringInbox<A, E>(source: Atom.Atom<LiveSubscriptionState<A, E>>) {
  return Atom.make((get) => {
    const state = get(source);
    const previous = Option.getOrUndefined(get.self<{ delay: number }>());
    let delay = state.status === "live" ? 0 : (previous?.delay ?? 0);
    if (state.status === "failed" && !state.retrying) {
      delay = Math.min(30_000, delay === 0 ? 1000 : delay * 2);
      const timer = setTimeout(() => get.refresh(source), delay);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { state, delay };
  }).pipe(Atom.setIdleTTL(0));
}

const inboxFor = Atom.family((environmentId: EnvironmentId) =>
  recoveringInbox(subscribe({ environmentId, input: { accepts: ["start_failure"] } })),
);
const subscriptions = environmentAtomList("web-attention-inboxes", inboxFor);

export interface AttentionInboxes {
  /** The current inbox of each connected environment that has sent one. */
  readonly byEnvironment: ReadonlyMap<string, AttentionInboxState>;
  /** Environments that accept `guardHold.*`, so their holds can be shown and answered. */
  readonly guardHoldEnvironments: ReadonlySet<string>;
  /** Environments whose inbox is not here yet, so nothing missing from them counts as resolved. */
  readonly awaitedEnvironments: ReadonlySet<string>;
}

/**
 * The server-owned attention inbox of every connected environment that offers one. An
 * environment that does not (an older server), or whose inbox has not arrived yet or failed, is
 * left out, and the caller derives its requests from thread shells as before.
 */
export function useAttentionInboxes(): AttentionInboxes {
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const connected = environments.filter(
    ({ environmentId, connection }) =>
      connection.phase === "connected" && readable.has(environmentId),
  );
  const subscribed: EnvironmentId[] = connected
    .filter(
      ({ serverConfig }) => serverConfig?.environment.capabilities.supportsAttentionInbox === true,
    )
    .map(({ environmentId }) => environmentId);
  const guardHoldEnvironments = new Set<string>(
    connected
      .filter(
        ({ serverConfig }) =>
          serverConfig?.environment.capabilities.supportsDestructiveGuardHolds === true,
      )
      .map(({ environmentId }) => environmentId),
  );
  const results = useAtomValue(subscriptions(environmentIdsKey(subscribed)));
  const byEnvironment = new Map<string, AttentionInboxState>();
  subscribed.forEach((environmentId, index) => {
    const state = results[index]?.state;
    if (state?.status === "live") byEnvironment.set(environmentId, state.value);
  });
  const awaitedEnvironments = new Set<string>(
    environments
      .filter(({ environmentId, connection, serverConfig }) =>
        inboxIsAwaited({
          connected: connection.phase === "connected",
          offersInbox:
            serverConfig == null
              ? undefined
              : serverConfig.environment.capabilities.supportsAttentionInbox === true,
          hasInbox: byEnvironment.has(environmentId),
        }),
      )
      .map(({ environmentId }) => environmentId),
  );
  return { byEnvironment, guardHoldEnvironments, awaitedEnvironments };
}
