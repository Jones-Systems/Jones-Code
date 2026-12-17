import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";

export function ManualThreadButton(props: { readonly onPress: () => void }) {
  const gt = useGT();
  return <Button label={gt`Use a thread on this phone`} size="compact" onPress={props.onPress} />;
}

export function PhoneOnlySection(props: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <View className="gap-2 rounded-xl border border-warning-border bg-warning p-3">
      <Text className="text-sm font-t3-semibold text-warning-foreground">{gt`This phone only`}</Text>
      {props.children}
    </View>
  );
}

export function ManualThreadBanner(props: {
  readonly threadTitle: string;
  readonly hostLabel: string;
  readonly disabled: boolean;
  readonly onReturn: () => void;
}) {
  const gt = useGT();
  return (
    <View className="gap-1.5 rounded-xl border border-warning-border bg-warning p-3">
      <Text accessibilityRole="header" className="font-t3-semibold text-warning-foreground">
        {gt`Manual thread override`}
      </Text>
      <Text className="text-sm text-warning-foreground">
        {props.hostLabel} · {props.threadTitle}
      </Text>
      <Button
        label={gt`Return to First-Party Dispatcher`}
        size="compact"
        disabled={props.disabled}
        onPress={props.onReturn}
      />
    </View>
  );
}

export function FirstPartyDispatcherHeader(props: {
  readonly title: string | undefined;
  readonly hostLabel: string | undefined;
  readonly fallbacks: { readonly ready: number; readonly total: number } | undefined;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.title
          ? gt`Change First-Party Dispatcher, currently ${{ thread: props.title }}`
          : gt`Choose First-Party Dispatcher`
      }
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-[44px] flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 active:opacity-70"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-semibold text-foreground">{gt`First-Party Dispatcher`}</Text>
        {props.hostLabel || props.title ? (
          <Text numberOfLines={2} className="text-sm text-foreground-muted">
            {[props.hostLabel, props.title].filter(Boolean).join(" · ")}
          </Text>
        ) : null}
        {props.fallbacks ? (
          <Text className="text-sm text-foreground-muted">
            {props.fallbacks.total > 0
              ? gt`${{ ready: props.fallbacks.ready }} of ${{ total: props.fallbacks.total }} fallbacks ready`
              : gt`No fallback hosts`}
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}
