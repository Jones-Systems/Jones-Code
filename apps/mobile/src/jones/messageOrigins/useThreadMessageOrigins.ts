import { useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  createMessageOriginsAtoms,
  supportsMessageIngressProvenance,
} from "@t3tools/client-runtime/jones/message-origins";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageOrigin } from "@t3tools/contracts/jones/ingressProvenance";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";

const messageOriginsAtoms = createMessageOriginsAtoms(connectionAtomRuntime);
const INACTIVE_ATOM = Atom.make<LiveSubscriptionState<
  ReadonlyMap<MessageId, MessageOrigin>,
  unknown
> | null>(null);

export function useThreadMessageOrigins(
  threadRef: ScopedThreadRef | null,
): ReadonlyMap<MessageId, MessageOrigin> | null {
  const { environments } = useEnvironments();
  const environment =
    threadRef === null
      ? undefined
      : environments.find((entry) => entry.environmentId === threadRef.environmentId);
  const canRead = useEnvironmentScope(threadRef?.environmentId ?? null, AuthOrchestrationReadScope);
  const supported = supportsMessageIngressProvenance(environment?.serverConfig?.environment);
  const active =
    threadRef !== null && environment?.connection.phase === "connected" && canRead && supported;

  const state = useAtomValue(
    active
      ? messageOriginsAtoms.subscription({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : INACTIVE_ATOM,
  );

  return state === null ? null : Option.getOrElse(latestLiveSubscriptionValue(state), () => null);
}
