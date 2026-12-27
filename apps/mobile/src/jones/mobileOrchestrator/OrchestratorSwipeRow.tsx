import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";

import { useControlTheme } from "../../components/ui/useControlTheme";
import {
  ThreadSwipeable,
  type ThreadSwipeAccessibility,
} from "../../features/home/thread-swipe-actions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { DISMISS_SWIPE_FRACTION } from "./dismissSwipe";
import { orchestratorHideFor } from "./hiddenItems";
import type { OrchestratorQueue } from "./queues";

const noop = () => {};

export function OrchestratorSwipeRow(props: {
  readonly queue: OrchestratorQueue;
  readonly thread: EnvironmentThreadShell;
  readonly hidden: boolean;
  readonly width: number;
  readonly onToggleHidden: () => void;
  readonly children: (
    close: () => void,
    swipeAccessibility?: ThreadSwipeAccessibility,
  ) => ReactNode;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const { thread, queue, hidden } = props;
  const hide = orchestratorHideFor(queue, thread);
  if (!hide) return props.children(noop);
  return (
    <ThreadSwipeable
      threadKey={`orchestrator:${scopedThreadKey(thread.environmentId, thread.id)}`}
      threadTitle={thread.title}
      resetKey={`${hide.kind}:${hide.token}`}
      backgroundColor={colors[hidden ? "--color-grouped-card" : "--color-screen"]}
      fullSwipeWidth={props.width}
      fullSwipeFraction={DISMISS_SWIPE_FRACTION}
      fullSwipeAction="primary"
      onDelete={noop}
      secondaryAction={null}
      primaryAction={{
        label: hidden ? gt`Restore` : gt`Hide`,
        accessibilityLabel: hidden
          ? gt`Restore ${{ title: thread.title }}`
          : gt`Hide ${{ title: thread.title }}`,
        icon: hidden ? "arrow.uturn.backward" : "eye.slash",
        onPress: props.onToggleHidden,
      }}
    >
      {props.children}
    </ThreadSwipeable>
  );
}
