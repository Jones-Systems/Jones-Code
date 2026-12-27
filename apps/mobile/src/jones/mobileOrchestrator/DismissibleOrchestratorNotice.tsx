import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View, type ViewStyle } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useControlTheme } from "../../components/ui/useControlTheme";
import {
  ThreadSwipeable,
  type ThreadSwipeAccessibility,
} from "../../features/home/thread-swipe-actions";
import { DISMISS_SWIPE_FRACTION } from "./dismissSwipe";

const noop = () => {};

export function DismissibleOrchestratorNotice(props: {
  readonly noticeKey: string;
  readonly title: string;
  readonly dismissLabel: string;
  readonly onDismiss: () => void;
  readonly card?: boolean;
  readonly accentRail?: ViewStyle | undefined;
  readonly children: (
    closeSwipe: () => void,
    swipeAccessibility?: ThreadSwipeAccessibility,
  ) => ReactNode;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const [width, setWidth] = useState(0);
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <ThreadSwipeable
        threadKey={props.noticeKey}
        threadTitle={props.title}
        backgroundColor={colors[props.card ? "--color-grouped-card" : "--color-screen"]}
        fullSwipeWidth={width}
        fullSwipeFraction={DISMISS_SWIPE_FRACTION}
        fullSwipeAction="primary"
        onDelete={noop}
        secondaryAction={null}
        primaryAction={{
          label: gt`Dismiss`,
          accessibilityLabel: props.dismissLabel,
          icon: "xmark",
          onPress: props.onDismiss,
        }}
      >
        {(closeSwipe, swipeAccessibility) => (
          <View
            {...swipeAccessibility}
            style={props.accentRail}
            className={
              props.card
                ? "flex-row items-start gap-2 rounded-2xl bg-grouped-card py-3 pl-3"
                : "flex-row items-center pl-3"
            }
          >
            {props.children(closeSwipe, swipeAccessibility)}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={props.dismissLabel}
              className="min-h-11 min-w-11 items-center justify-center active:opacity-60"
              onPress={() => {
                closeSwipe();
                props.onDismiss();
              }}
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </View>
        )}
      </ThreadSwipeable>
    </View>
  );
}
