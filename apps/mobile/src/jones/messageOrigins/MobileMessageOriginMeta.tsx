import {
  resolveMessageOriginBadge,
  type MessageOriginBadge,
} from "@t3tools/client-runtime/jones/message-origins";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { MessageOrigin } from "@t3tools/contracts/jones/ingressProvenance";
import { type ColorValue, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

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
  readonly origin?: MessageOrigin | undefined;
  readonly message: Parameters<typeof resolveMessageOriginBadge>[0]["message"] & {
    readonly id: MessageId;
  };
  readonly iconColor: ColorValue;
}) {
  const badge = resolveMessageOriginBadge({
    origin: props.origin,
    message: props.message,
  });
  if (badge === null) return null;

  return (
    <>
      <View accessible accessibilityLabel={badge.tooltip} className="flex-row items-center gap-1">
        <SymbolView name={originSymbolName(badge.kind)} size={11} tintColor={props.iconColor} />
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
