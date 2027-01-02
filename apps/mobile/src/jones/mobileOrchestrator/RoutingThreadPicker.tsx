import { LegendList } from "@legendapp/list/react-native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Modal, TextInput, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { DispatcherFailoverHosts, type FailoverHostRow } from "./DispatcherFailoverHosts";
import { DispatcherHistoryList } from "./DispatcherHistoryList";
import { ManualThreadButton, PhoneOnlySection } from "./DispatcherRoutingIdentity";
import { NewDispatcherProjectPicker, type CreateDispatcher } from "./NewDispatcherProjectPicker";
import { isOrchestratorConversation } from "./queues";

export type RoutingPickerPage = "dispatcher" | "dispatcher-project" | "manual" | "manual-project";

export function isManualPicker(page: RoutingPickerPage | null) {
  return page === "manual" || page === "manual-project";
}

export function RoutingThreadPicker(props: {
  readonly page: RoutingPickerPage;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly environmentLabel: (thread: EnvironmentThreadShell) => string | undefined;
  readonly renderThread: (thread: EnvironmentThreadShell, index: number) => ReactNode;
  readonly onClose: () => void;
  readonly pendingStage: "create" | "save" | null;
  readonly createEnvironments: ReadonlySet<EnvironmentId>;
  readonly preferredEnvironment: EnvironmentId | null;
  readonly onNew: () => void;
  readonly onManual: () => void;
  readonly onBack: () => void;
  readonly onCreate: CreateDispatcher;
  readonly onRetrySelection: () => void;
  readonly failoverHosts: readonly FailoverHostRow[];
  readonly onConnectHost: (id: EnvironmentId) => void;
  readonly onOrderChange: (ids: readonly EnvironmentId[]) => void;
  readonly onOpenHistoryThread?: ((ref: ScopedThreadRef) => void) | undefined;
  readonly saving: boolean;
  readonly error: string | null;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const [query, setQuery] = useState("");
  const [subPage, setSubPage] = useState<"bind" | "order" | "history">("bind");
  const [chosenHistoryHostId, setChosenHistoryHostId] = useState<EnvironmentId | null>(null);
  const manual = isManualPicker(props.page);
  const creating = props.page === "dispatcher-project" || props.page === "manual-project";
  const showOrder = !manual && !creating && subPage === "order";
  const showHistory = !manual && !creating && subPage === "history";
  const hasAnyHistory = props.failoverHosts.some((host) => (host.history?.length ?? 0) > 0);
  const selectedHistoryHost =
    props.failoverHosts.find((host) => host.id === chosenHistoryHostId) ??
    props.failoverHosts.find((host) => host.id === props.preferredEnvironment) ??
    props.failoverHosts[0];
  const search = query.trim().toLocaleLowerCase();
  const candidates = props.threads
    .filter(
      (thread) =>
        isOrchestratorConversation(thread) &&
        thread.source.threadMessagesBlocked !== true &&
        (search === "" ||
          [thread.title, props.environmentLabel(thread)].some((value) =>
            value?.toLocaleLowerCase().includes(search),
          )),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title));

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      backdropColor={colors["--color-screen"]}
      onRequestClose={props.onClose}
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1 bg-screen">
          <SafeAreaView style={{ flex: 1 }}>
            <View className="gap-3 px-4 py-3">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text
                  accessibilityRole="header"
                  className="text-xl font-t3-semibold text-foreground"
                >
                  {creating
                    ? gt`Choose project`
                    : manual
                      ? gt`Use a thread on this phone`
                      : gt`First-Party Dispatcher`}
                </Text>
                <Button
                  label={gt`Close`}
                  size="compact"
                  onPress={props.onClose}
                  disabled={props.saving}
                />
              </View>
              {creating ? (
                <Button
                  label={gt`Back`}
                  size="compact"
                  onPress={props.onBack}
                  disabled={props.saving}
                />
              ) : (
                <View className="flex-row flex-wrap gap-2">
                  <Button
                    label={manual ? gt`Start new thread` : gt`Start new Dispatcher thread`}
                    size="compact"
                    onPress={props.onNew}
                    disabled={props.saving}
                  />
                  {!manual ? (
                    <Button
                      label={showOrder ? gt`Bind thread to Primary slot` : gt`Failover order`}
                      size="compact"
                      onPress={() => setSubPage(showOrder ? "bind" : "order")}
                      disabled={props.saving}
                    />
                  ) : null}
                  {!manual && props.onOpenHistoryThread && hasAnyHistory ? (
                    <Button
                      label={showHistory ? gt`Bind thread to Primary slot` : gt`Previous sessions`}
                      size="compact"
                      onPress={() => setSubPage(showHistory ? "bind" : "history")}
                      disabled={props.saving}
                    />
                  ) : null}
                </View>
              )}
              {!manual ? (
                <PhoneOnlySection>
                  <ManualThreadButton
                    onPress={() => {
                      setQuery("");
                      setSubPage("bind");
                      props.onManual();
                    }}
                  />
                </PhoneOnlySection>
              ) : null}
              {!creating && !showOrder && !showHistory ? (
                <>
                  {!manual ? (
                    <Text className="font-t3-semibold text-foreground">{gt`Bind thread to Primary slot`}</Text>
                  ) : null}
                  <TextInput
                    accessibilityLabel={gt`Search threads`}
                    placeholder={gt`Search threads`}
                    placeholderTextColor={colors["--color-foreground-muted"]}
                    value={query}
                    onChangeText={setQuery}
                    className="min-h-[44px] rounded-xl bg-grouped-card px-3 text-foreground"
                  />
                </>
              ) : null}
              {props.error ? <Notice message={props.error} tone="danger" /> : null}
            </View>
            {props.pendingStage ? (
              <View className="px-4 pb-3">
                <Button
                  label={
                    manual
                      ? gt`Retry thread creation`
                      : props.pendingStage === "save"
                        ? gt`Retry dispatcher selection`
                        : gt`Retry dispatcher creation`
                  }
                  size="compact"
                  onPress={props.onRetrySelection}
                  disabled={props.saving}
                />
              </View>
            ) : null}
            {creating ? (
              <NewDispatcherProjectPicker
                permitted={props.createEnvironments}
                preferredEnvironment={props.preferredEnvironment}
                saving={props.saving}
                manual={manual}
                onCreate={props.onCreate}
              />
            ) : showOrder ? (
              <DispatcherFailoverHosts
                hosts={props.failoverHosts}
                selectedHostId={props.preferredEnvironment}
                saving={props.saving}
                onConnect={props.onConnectHost}
                onOrderChange={props.onOrderChange}
                onOpenHistoryThread={props.onOpenHistoryThread}
              />
            ) : showHistory && props.onOpenHistoryThread && selectedHistoryHost ? (
              <ScreenScrollView className="flex-1 px-4 py-2">
                <DispatcherHistoryList
                  hostLabel={selectedHistoryHost.label}
                  hostOptions={props.failoverHosts.map((host) => ({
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
              </ScreenScrollView>
            ) : (
              // oxlint-disable-next-line t3code/require-registered-list-scroll -- The picker is a standalone page sheet.
              <LegendList
                style={{ flex: 1 }}
                contentContainerStyle={{ paddingHorizontal: 16 }}
                data={candidates}
                estimatedItemSize={60}
                extraData={props.saving}
                keyExtractor={(thread) => scopedThreadKey(thread.environmentId, thread.id)}
                keyboardShouldPersistTaps="handled"
                renderItem={({ item, index }) => props.renderThread(item, index)}
                ListEmptyComponent={
                  <Text className="px-6 py-4 text-foreground-muted">
                    {search
                      ? gt`No matching threads.`
                      : gt`Choose an environment with send access and create a chat.`}
                  </Text>
                }
              />
            )}
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}
