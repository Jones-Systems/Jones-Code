import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export function OrchestratorHiddenShelf(props: {
  readonly count: number;
  readonly renderRows: () => ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const label = gt("Hidden ({count})", { count: props.count });
  return (
    <View className="mt-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={label}
        onPress={() => setExpanded((expanded) => !expanded)}
        className="min-h-[44px] flex-row items-center gap-2.5 px-4 active:opacity-60"
      >
        <Text className="text-xs font-t3-medium text-foreground-tertiary">{label}</Text>
        <View className="h-px flex-1 bg-border" />
        <SymbolView
          name="chevron.down"
          size={10}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
          style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
        />
      </Pressable>
      {expanded ? (
        <View className="overflow-hidden rounded-2xl bg-grouped-card">{props.renderRows()}</View>
      ) : null}
    </View>
  );
}
