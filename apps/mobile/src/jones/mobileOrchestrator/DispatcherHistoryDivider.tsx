import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  dispatcherHistorySessionDateIso,
  formatDispatcherHistoryDate,
  type DispatcherHistorySession,
} from "./dispatcherHistory";

export { useActiveDispatcherHistory } from "./dispatcherSync";

export interface DispatcherHistoryDividerProps {
  readonly sessions: readonly DispatcherHistorySession[];
  readonly onOpenSession: (ref: ScopedThreadRef) => void;
  readonly variant?: "banner" | "empty";
}

export function DispatcherHistoryDivider(props: DispatcherHistoryDividerProps) {
  const gt = useGT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);

  if (props.sessions.length === 0) return null;

  const latest = props.sessions[0]!;
  const latestTitle = latest.title;
  const latestDate = formatDispatcherHistoryDate(dispatcherHistorySessionDateIso(latest), locale);
  const isEmpty = props.variant === "empty";
  const hasMultiple = props.sessions.length > 1;

  const content = (
    <View className={isEmpty ? "w-full max-w-[440px] gap-2.5 self-center" : "mb-3 gap-2"}>
      <View className="flex-row items-center gap-3 px-1 py-1">
        <View className="h-px min-w-4 flex-1 bg-separator" />
        <View className="shrink flex-row items-center gap-1.5">
          <SymbolView name="arrow.clockwise" size={12} tintColorClassName="accent-icon-subtle" />
          <Text className="shrink font-t3-medium text-xs text-foreground-muted">
            {isEmpty ? gt`New Dispatcher session` : gt`Context reset`}
          </Text>
        </View>
        <View className="h-px min-w-4 flex-1 bg-separator" />
      </View>
      <View className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-3">
        <Text className="text-sm leading-normal text-foreground">
          {latestTitle
            ? gt`Earlier messages are from “${{ title: latestTitle }}” and are not in active context.`
            : gt`Earlier messages are from the previous Dispatcher session and are not in active context.`}
        </Text>
        {isEmpty ? (
          <Text className="text-xs leading-normal text-foreground-muted">
            {gt`Send a message below to start fresh, or open an earlier session.`}
          </Text>
        ) : null}
        {latestDate ? <Text className="text-xs text-foreground-muted">{latestDate}</Text> : null}
        <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
          <Button
            label={gt`Open previous session`}
            accessibilityLabel={
              latestTitle
                ? gt`Open previous session: ${{ title: latestTitle }}`
                : gt`Open previous session`
            }
            tone="secondary"
            size="compact"
            icon="clock"
            onPress={() =>
              props.onOpenSession({
                environmentId: latest.environmentId,
                threadId: latest.threadId,
              })
            }
          />
          {hasMultiple ? (
            <Button
              label={
                expanded
                  ? gt`Hide earlier sessions`
                  : gt`Earlier sessions (${{ count: props.sessions.length }})`
              }
              tone="text"
              size="compact"
              icon={expanded ? "chevron.up" : "chevron.down"}
              onPress={() => setExpanded((current) => !current)}
            />
          ) : null}
        </View>
        {expanded && hasMultiple ? (
          <View className="mt-1 overflow-hidden rounded-xl bg-grouped-card">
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
                  onPress={() =>
                    props.onOpenSession({
                      environmentId: session.environmentId,
                      threadId: session.threadId,
                    })
                  }
                  className="min-h-[44px] flex-row items-center gap-2.5 border-separator px-3 py-2 active:bg-subtle"
                  style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                >
                  <SymbolView name="clock" size={14} tintColorClassName="accent-icon-muted" />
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
                  <SymbolView
                    name="chevron.right"
                    size={12}
                    tintColorClassName="accent-icon-muted"
                  />
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
  );

  if (isEmpty) {
    return (
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }}
      >
        {content}
      </ScrollView>
    );
  }

  return content;
}
