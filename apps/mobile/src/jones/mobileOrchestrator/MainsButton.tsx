import { useNavigation } from "@react-navigation/native";
import { mainsBadge, mainsSummary } from "@t3tools/client-runtime/jones/mains";
import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { useMains } from "./useMains";

const iconColors = {
  red: "accent-danger-foreground",
  unknown: "accent-icon-muted",
  green: "accent-adaptive-emerald-600-400",
};

/** One icon for every watched repository's main; it opens the list. */
export function MainsButton(props: { readonly onBeforeOpen: () => void }) {
  const messages = useMessages();
  const navigation = useNavigation();
  const nowMs = useNowMinuteMs();
  const mains = useMains(nowMs);
  if (mains === null) return null;
  const badge = mainsBadge(mains);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={mainsSummary(mains, messages, nowMs)}
      className="size-11 items-center justify-center rounded-xl bg-grouped-card active:opacity-70"
      onPress={() => {
        props.onBeforeOpen();
        navigation.navigate("OrchestratorMains");
      }}
    >
      <SymbolView
        name="arrow.triangle.branch"
        size={20}
        tintColorClassName={iconColors[mains.tone]}
      />
      {badge ? (
        <View
          className={cn(
            "absolute right-1 bottom-1 h-4 min-w-4 items-center justify-center rounded-full px-0.5",
            mains.tone === "red" ? "bg-danger-foreground" : "bg-foreground-muted",
          )}
        >
          <Text allowFontScaling={false} className="text-3xs font-t3-bold text-screen">
            {badge}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}
