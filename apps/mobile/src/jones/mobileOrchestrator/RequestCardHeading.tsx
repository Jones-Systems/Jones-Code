import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import type { OrchestratorMatchingVariant, RequestIdentity } from "./requestIdentity";

export function RequestIdentityCue({
  identity,
  variant,
}: {
  readonly identity: RequestIdentity;
  readonly variant: OrchestratorMatchingVariant;
}) {
  const tabs = variant === "tabs";
  const label = `${identity.token} · ${identity.shortTitle}`;
  return (
    <View
      className={
        tabs
          ? "max-w-full flex-row items-center gap-2 self-start rounded-full bg-screen px-2.5 py-1"
          : "min-w-0"
      }
    >
      {tabs ? (
        <View className="size-2 rounded-full" style={{ backgroundColor: identity.accent }} />
      ) : null}
      <Text
        className={tabs ? "shrink text-sm text-foreground" : "font-t3-semibold text-foreground"}
        numberOfLines={1}
      >
        {label}
      </Text>
    </View>
  );
}

export function RequestCardHeading({
  identity,
  variant = "inline",
  status,
  failed,
}: {
  readonly identity?: RequestIdentity | undefined;
  readonly variant?: OrchestratorMatchingVariant | undefined;
  readonly status: ReactNode;
  readonly failed?: boolean;
}) {
  const subjectFirst = identity !== undefined && variant === "inline";
  const statusStyle = failed
    ? "font-t3-medium text-danger-foreground"
    : subjectFirst
      ? "text-sm text-foreground-muted"
      : "font-t3-medium text-foreground";
  const cue = identity ? <RequestIdentityCue identity={identity} variant={variant} /> : null;
  return (
    <>
      {subjectFirst ? cue : null}
      <Text accessibilityLiveRegion="polite" className={statusStyle} numberOfLines={1}>
        {status}
      </Text>
      {variant === "tabs" ? cue : null}
    </>
  );
}

export function requestAccentRail(identity: RequestIdentity, variant: OrchestratorMatchingVariant) {
  if (variant === "inline") return { borderLeftWidth: 3, borderLeftColor: identity.accent };
}
