import { useGT, useMessages, msg, type Msg } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DispatcherHostReadiness } from "@t3tools/shared/dispatcherFailoverOrder";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import type { DispatcherHistorySession } from "./dispatcherHistory";
import { DispatcherHistoryList } from "./DispatcherHistoryList";
import { retryDispatcherSlot } from "./dispatcherSync";

const readinessText = {
  ready: msg`Ready`,
  routing: msg`Routing`,
  not_connected: msg`Not connected on this device`,
  disabled: msg`Disabled`,
  offline: msg`Offline`,
  missing_permissions: msg`Missing permissions`,
  needs_setup: msg`Needs setup`,
  needs_checkout: msg`Needs checkout`,
  needs_reset: msg`Needs reset`,
  loading: msg`Checking dispatcher`,
  failed: msg`Subscription failed`,
  unsupported: msg`Dispatcher slots unavailable`,
} satisfies Record<DispatcherHostReadiness, string | Msg>;

export interface FailoverHostRow {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly readiness: DispatcherHostReadiness;
  readonly threadTitle?: string | undefined;
  readonly history?: readonly DispatcherHistorySession[] | undefined;
}

export function DispatcherFailoverHosts(props: {
  readonly hosts: readonly FailoverHostRow[];
  readonly selectedHostId?: EnvironmentId | null | undefined;
  readonly saving: boolean;
  readonly onConnect: (id: EnvironmentId) => void;
  readonly onOrderChange: (ids: readonly EnvironmentId[]) => void;
  readonly onOpenHistoryThread?: ((ref: ScopedThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [chosenHistoryHostId, setChosenHistoryHostId] = useState<EnvironmentId | null>(null);
  const selectedHistoryHost =
    props.hosts.find((host) => host.id === chosenHistoryHostId) ??
    props.hosts.find((host) => host.id === props.selectedHostId) ??
    props.hosts[0];
  return (
    <ScreenScrollView className="flex-1 px-4">
      {props.hosts.map(({ id, label, readiness, threadTitle }, index) => (
        <View
          key={id}
          className="min-h-[44px] flex-row items-center justify-between gap-3 border-b border-divider py-1"
        >
          <View className="flex-1">
            <Text className="text-foreground">{label}</Text>
            <Text className="text-sm text-foreground-muted">
              {messages(readinessText[readiness])}
            </Text>
            {threadTitle ? (
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {threadTitle}
              </Text>
            ) : null}
            {readiness === "not_connected" && (
              <Button
                label={gt`Connect ${{ environment: label }}`}
                tone="text"
                size="compact"
                disabled={props.saving}
                onPress={() => props.onConnect(id)}
              />
            )}
            {readiness === "failed" && (
              <Button
                label={gt`Retry ${{ environment: label }}`}
                tone="text"
                size="compact"
                onPress={() => retryDispatcherSlot(id)}
              />
            )}
          </View>
          {index === 0 ? (
            <Text className="text-foreground-muted">{gt`Primary`}</Text>
          ) : (
            <Button
              label={gt`Move ${{ environment: label }} up`}
              size="compact"
              disabled={props.saving}
              onPress={() => {
                const next = props.hosts.map((host) => host.id);
                next.splice(index, 1);
                next.splice(index - 1, 0, id);
                props.onOrderChange(next);
              }}
            />
          )}
        </View>
      ))}
      {props.onOpenHistoryThread && selectedHistoryHost ? (
        <View className="py-4">
          <DispatcherHistoryList
            hostLabel={selectedHistoryHost.label}
            hostOptions={props.hosts.map((host) => ({
              id: host.id,
              label: host.label,
              count: host.history?.length ?? 0,
            }))}
            selectedHostId={selectedHistoryHost.id}
            onSelectHost={setChosenHistoryHostId}
            sessions={selectedHistoryHost.history ?? []}
            disabled={props.saving}
            onOpenSession={props.onOpenHistoryThread}
          />
        </View>
      ) : null}
    </ScreenScrollView>
  );
}
