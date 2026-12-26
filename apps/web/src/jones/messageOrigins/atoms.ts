import { useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  createMessageOriginsAtoms,
  resolveMessageOriginBadge,
  supportsMessageIngressProvenance,
  type MessageOriginBadge,
} from "@t3tools/client-runtime/jones/message-origins";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageOrigin } from "@t3tools/contracts/jones/ingressProvenance";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";

const messageOriginsAtoms = createMessageOriginsAtoms(connectionAtomRuntime);

const INACTIVE_SUBSCRIPTION_ATOM = Atom.make<LiveSubscriptionState<
  ReadonlyMap<MessageId, MessageOrigin>,
  unknown
> | null>(null);

function useThreadMessageOrigins(
  threadRef: ScopedThreadRef | null,
): ReadonlyMap<MessageId, MessageOrigin> | null {
  const environment = useEnvironment(threadRef?.environmentId ?? null);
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
      : INACTIVE_SUBSCRIPTION_ATOM,
  );

  return state === null ? null : Option.getOrElse(latestLiveSubscriptionValue(state), () => null);
}

export function useMessageOriginBadge(
  threadRef: ScopedThreadRef | null,
  message: Parameters<typeof resolveMessageOriginBadge>[0]["message"] & {
    readonly id: MessageId;
  },
): MessageOriginBadge | null {
  const origins = useThreadMessageOrigins(threadRef);
  return resolveMessageOriginBadge({
    origin: origins?.get(message.id),
    message,
  });
}
