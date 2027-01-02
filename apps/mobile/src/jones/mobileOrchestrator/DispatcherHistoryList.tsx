import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useLocale } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import {
  dispatcherHistorySessionDateIso,
  formatDispatcherHistoryDate,
  type DispatcherHistorySession,
} from "./dispatcherHistory";

export interface DispatcherHistoryHostOption {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly count: number;
}

export function DispatcherHistoryList(props: {
  readonly hostLabel?: string | undefined;
  readonly hostOptions?: readonly DispatcherHistoryHostOption[] | undefined;
  readonly selectedHostId?: EnvironmentId | null | undefined;
  readonly onSelectHost?: ((id: EnvironmentId) => void) | undefined;
  readonly sessions: readonly DispatcherHistorySession[];
  readonly disabled?: boolean | undefined;
  readonly onOpenSession: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const showHostSwitcher = (props.hostOptions?.length ?? 0) > 1 && props.onSelectHost !== undefined;

  return (
    <View className="gap-2">
      <View className="gap-0.5">
        <Text accessibilityRole="header" className="font-t3-semibold text-foreground">
          {props.hostLabel && !showHostSwitcher
            ? gt`Earlier Dispatcher sessions · ${{ host: props.hostLabel }}`
            : gt`Earlier Dispatcher sessions`}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt`Retired sessions stay out of active context and remain readable anytime.`}
        </Text>
      </View>
      {showHostSwitcher && props.hostOptions ? (
        <View className="flex-row flex-wrap gap-2">
          {props.hostOptions.map((option) => {
            const selected = option.id === props.selectedHostId;
            return (
              <Pressable
                key={option.id}
                accessibilityRole="button"
                accessibilityLabel={gt`Show earlier sessions on ${{ host: option.label }}`}
                accessibilityState={{ selected }}
                onPress={() => props.onSelectHost?.(option.id)}
                className={cn(
                  "min-h-9 flex-row items-center gap-1.5 rounded-full border px-3 py-1 active:opacity-70",
                  selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                )}
              >
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    selected ? "text-primary-foreground" : "text-foreground",
                  )}
                  numberOfLines={1}
                >
                  {option.count > 0 ? `${option.label} (${option.count})` : option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {props.sessions.length === 0 ? (
        <View className="rounded-xl bg-grouped-card px-3 py-3">
          <Text className="text-sm text-foreground-muted">
            {props.hostLabel
              ? gt`No earlier Dispatcher sessions on ${{ host: props.hostLabel }}.`
              : gt`No earlier Dispatcher sessions yet.`}
          </Text>
        </View>
      ) : (
        <View className="overflow-hidden rounded-xl bg-grouped-card">
          {props.sessions.map((session, index) => {
            const title = session.title ?? gt`Previous Dispatcher session`;
            const formattedDate = formatDispatcherHistoryDate(
              dispatcherHistorySessionDateIso(session),
              locale,
            );
            return (
              <Pressable
                key={`${session.environmentId}:${session.threadId}`}
                accessibilityRole="button"
                accessibilityLabel={gt`Open earlier Dispatcher session: ${{ title }}`}
                accessibilityState={{ disabled: props.disabled === true }}
                disabled={props.disabled === true}
                onPress={() =>
                  props.onOpenSession({
                    environmentId: session.environmentId,
                    threadId: session.threadId,
                  })
                }
                className="min-h-[48px] flex-row items-center gap-3 border-separator px-3 py-2.5 active:bg-subtle"
                style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
              >
                <SymbolView name="clock" size={16} tintColorClassName="accent-icon-muted" />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-sm font-t3-medium text-foreground" numberOfLines={2}>
                    {title}
                  </Text>
                  {formattedDate ? (
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {formattedDate}
                    </Text>
                  ) : null}
                </View>
                <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}
