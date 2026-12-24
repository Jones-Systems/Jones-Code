import { useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  createMessageOriginsAtoms,
  resolveMessageOriginBadge,
  supportsMessageIngressProvenance,
} from "@t3tools/client-runtime/jones/message-origins";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageOrigin } from "@t3tools/contracts/jones/ingressProvenance";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { Text } from "nitro-ui-renderer";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentScope } from "../../state/server.ts";

const messageOriginsAtoms = createMessageOriginsAtoms(connectionAtomRuntime);
const INACTIVE_ATOM = Atom.make<LiveSubscriptionState<
  ReadonlyMap<MessageId, MessageOrigin>,
  unknown
> | null>(null);

export function NitroMessageOriginMeta(props: {
  readonly threadRef: ScopedThreadRef;
  readonly message: Parameters<typeof resolveMessageOriginBadge>[0]["message"] & {
    readonly id: MessageId;
  };
  readonly color: string;
}) {
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.threadRef.environmentId),
  );
  const canRead = useEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationReadScope);
  const supported = supportsMessageIngressProvenance(presentation?.serverConfig?.environment);
  const active = presentation?.connection.phase === "connected" && canRead && supported;

  const state = useAtomValue(
    active
      ? messageOriginsAtoms.subscription({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId },
        })
      : INACTIVE_ATOM,
  );
  const origins =
    state === null ? null : Option.getOrElse(latestLiveSubscriptionValue(state), () => null);
  const badge = resolveMessageOriginBadge({
    origin: origins?.get(props.message.id),
    message: props.message,
  });
  if (badge === null) return null;

  return (
    <Text fontSize={12} fontWeight="medium" color={props.color}>
      {`${badge.label} ·`}
    </Text>
  );
}
