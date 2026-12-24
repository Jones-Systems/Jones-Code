import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import { View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionEnvironmentRow } from "../connection/ConnectionEnvironmentRow";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { environmentDropIndex, moveEnvironment, sameEnvironmentOrder } from "./environmentOrder";

type EnvironmentRowProps = ComponentProps<typeof ConnectionEnvironmentRow>;
type RowActions = Pick<
  EnvironmentRowProps,
  "onReconnect" | "onRemove" | "onSetEnabled" | "onSetPinned" | "onUpdate"
>;

type Drag = {
  readonly id: EnvironmentId;
  readonly order: readonly EnvironmentId[];
};

export function SettingsEnvironmentOrderList(props: {
  readonly environments: ReadonlyArray<EnvironmentRowProps["environment"]>;
  readonly onOpen: (id: EnvironmentId) => void;
  readonly rowActions: RowActions;
  /** Saved ahead of this list. The saved order covers every environment, so a drag keeps them. */
  readonly orderBefore?: readonly EnvironmentId[];
  /** Saved after this list. */
  readonly orderAfter?: readonly EnvironmentId[];
}) {
  const gt = useGT();
  const reorder = useAtomCommand(environmentCatalog.reorderEnvironments, "environment reorder");
  const [heights, setHeights] = useState<ReadonlyMap<EnvironmentId, number>>(() => new Map());
  const [drag, setDrag] = useState<(Drag & { readonly translation: number }) | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const savingRef = useRef(false);
  const [pending, setPending] = useState<{
    readonly previous: readonly EnvironmentId[];
    readonly next: readonly EnvironmentId[];
  } | null>(null);
  const savedOrder = props.environments.map((environment) => environment.environmentId);
  const byId = new Map(
    props.environments.map((environment) => [environment.environmentId, environment]),
  );
  const visiblePending =
    pending !== null && sameEnvironmentOrder(pending.previous, savedOrder) ? pending : null;
  if (pending !== visiblePending) setPending(visiblePending);
  const order = visiblePending?.next ?? savedOrder;
  const activeDrag = drag !== null && sameEnvironmentOrder(drag.order, order) ? drag : null;
  const from = activeDrag === null ? -1 : order.indexOf(activeDrag.id);
  const to =
    activeDrag === null ? -1 : environmentDropIndex(order, heights, from, activeDrag.translation);
  const liftedHeight = activeDrag === null ? 0 : (heights.get(activeDrag.id) ?? 0);

  const save = async (next: readonly EnvironmentId[]) => {
    if (savingRef.current || visiblePending !== null || next === order) return;
    savingRef.current = true;
    setPending({ previous: savedOrder, next });
    const result = await reorder([
      ...(props.orderBefore ?? []),
      ...next,
      ...(props.orderAfter ?? []),
    ]);
    savingRef.current = false;
    if (result._tag === "Failure") {
      setPending(null);
      Dialog.alert(gt`Could not reorder environments`, gt`Your previous order was kept.`);
    }
  };

  return (
    <View className="overflow-hidden rounded-[24px] bg-grouped-card">
      {order.map((id, index) => {
        const environment = byId.get(id);
        if (environment === undefined) return null;
        const lifted = activeDrag?.id === id;
        const offset = lifted
          ? activeDrag.translation
          : from < index && index <= to
            ? -liftedHeight
            : to <= index && index < from
              ? liftedHeight
              : 0;
        return (
          <ReorderingEnvironmentRow
            key={id}
            moving={activeDrag !== null}
            lifted={lifted}
            offset={offset}
            onHeight={(height) =>
              setHeights((current) =>
                current.get(id) === height ? current : new Map(current).set(id, height),
              )
            }
          >
            <ConnectionEnvironmentRow
              {...props.rowActions}
              environment={environment}
              expanded={false}
              opensDetails
              onToggle={() => props.onOpen(id)}
              trailing={
                order.length > 1 ? (
                  <SettingsDragHandle
                    title={environment.environmentLabel}
                    longPressDuration={300}
                    canMoveUp={visiblePending === null && index > 0}
                    canMoveDown={visiblePending === null && index < order.length - 1}
                    onStart={() => {
                      const current = dragRef.current;
                      if (
                        savingRef.current ||
                        visiblePending !== null ||
                        (current !== null && sameEnvironmentOrder(current.order, order))
                      )
                        return;
                      const started = { id, order };
                      dragRef.current = started;
                      setDrag({ ...started, translation: 0 });
                    }}
                    onMove={(translation) => {
                      const started = dragRef.current;
                      if (started?.id === id) setDrag({ ...started, translation });
                    }}
                    onEnd={(translation, cancelled) => {
                      const started = dragRef.current;
                      if (started?.id !== id) return;
                      dragRef.current = null;
                      setDrag(null);
                      if (cancelled || !sameEnvironmentOrder(started.order, order)) return;
                      void save(
                        moveEnvironment(
                          order,
                          index,
                          environmentDropIndex(order, heights, index, translation),
                        ),
                      );
                    }}
                    onStep={(direction) => {
                      if (dragRef.current === null) {
                        void save(
                          moveEnvironment(order, index, index + (direction === "up" ? -1 : 1)),
                        );
                      }
                    }}
                  />
                ) : undefined
              }
            />
          </ReorderingEnvironmentRow>
        );
      })}
    </View>
  );
}

function ReorderingEnvironmentRow(props: {
  readonly children: ReactNode;
  readonly lifted: boolean;
  readonly moving: boolean;
  readonly offset: number;
  readonly onHeight: (height: number) => void;
}) {
  const { lifted, moving, offset } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: !moving
          ? 0
          : lifted
            ? offset
            : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
    >
      {props.children}
    </Reanimated.View>
  );
}
