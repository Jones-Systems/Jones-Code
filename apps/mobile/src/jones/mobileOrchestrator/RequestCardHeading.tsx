import type { ReactNode } from "react";
import type { TextStyle } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import type { RequestIdentity } from "./requestIdentity";

export function RequestIdentityCue({
  identity,
  style,
}: {
  readonly identity: RequestIdentity;
  readonly style?: TextStyle;
}) {
  return (
    <Text className="font-t3-semibold text-foreground" numberOfLines={1} style={style}>
      {`${identity.token} · ${identity.shortTitle}`}
    </Text>
  );
}

export function RequestCardHeading({
  identity,
  status,
}: {
  readonly identity: RequestIdentity;
  readonly status: ReactNode;
}) {
  return (
    <>
      <RequestIdentityCue identity={identity} />
      <Text
        accessibilityLiveRegion="polite"
        className="text-sm text-foreground-muted"
        numberOfLines={1}
      >
        {status}
      </Text>
    </>
  );
}

export function requestAccentRail(identity: RequestIdentity | undefined) {
  return identity ? { borderLeftWidth: 3, borderLeftColor: identity.accent } : undefined;
}
