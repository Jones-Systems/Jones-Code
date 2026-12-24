import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { T } from "gt-react-native";
import { View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function RoutedThreadPill({ textClassName }: { readonly textClassName: string }) {
  return (
    <Text
      className={cn(
        "shrink-0 rounded-full bg-subtle-strong px-1.5 py-px text-[10px] font-t3-medium",
        textClassName,
      )}
      numberOfLines={1}
    >
      <T>Routed</T>
    </Text>
  );
}

export function ThreadRowEnvironmentMetadata(props: {
  readonly label: string | null;
  readonly machine?: EnvironmentMachineKind | undefined;
  readonly compact: boolean;
  readonly machineIconSize: number;
  readonly iconClassName: string;
  readonly textClassName: string;
  readonly routedUnseen?: boolean | undefined;
}) {
  return (
    <View className="min-w-0 flex-row items-center gap-1">
      {props.label && props.machine ? (
        <EnvironmentMachineSymbol
          kind={props.machine}
          size={props.machineIconSize}
          tintColorClassName={props.iconClassName}
        />
      ) : null}
      {props.label && !(props.compact && props.machine) ? (
        <Text className={cn("shrink text-xs", props.textClassName)} numberOfLines={1}>
          {props.label}
        </Text>
      ) : null}
      {props.routedUnseen ? <RoutedThreadPill textClassName={props.textClassName} /> : null}
    </View>
  );
}
