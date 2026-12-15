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
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type MessageId,
  type MessageOrigin,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";

const messageOriginsAtoms = createMessageOriginsAtoms(connectionAtomRuntime);
const INACTIVE_ATOM = Atom.make<LiveSubscriptionState<
  ReadonlyMap<MessageId, MessageOrigin>,
  unknown
> | null>(null);

function originSymbolName(kind: MessageOriginBadge["kind"]) {
  switch (kind) {
    case "mobile":
      return "iphone" as const;
    case "jarvis":
    case "voice":
      return "mic" as const;
    case "queue":
      return "terminal" as const;
  }
}

export function MobileMessageOriginMeta(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: Parameters<typeof resolveMessageOriginBadge>[0]["message"] & {
    readonly id: MessageId;
  };
  readonly iconColor: string;
}) {
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const supported = supportsMessageIngressProvenance(environment?.serverConfig?.environment);
  const active = environment?.connection.phase === "connected" && canRead && supported;

  const state = useAtomValue(
    active
      ? messageOriginsAtoms.subscription({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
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
    <>
      <View
        accessible
        accessibilityLabel={badge.tooltip}
        className="flex-row items-center gap-1"
      >
        <SymbolView
          name={originSymbolName(badge.kind)}
          size={11}
          tintColor={props.iconColor}
        />
        <Text className="font-t3-medium text-xs text-foreground-secondary">{badge.label}</Text>
      </View>
      <Text
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no"
        className="font-t3-medium text-xs text-foreground-secondary"
      >
        ·
      </Text>
    </>
  );
}
