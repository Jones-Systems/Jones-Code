import { LegendList } from "@legendapp/list/react-native";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Modal, TextInput, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { DispatcherFailoverHosts, type FailoverHostRow } from "./DispatcherFailoverHosts";
import { ManualThreadButton, PhoneOnlySection } from "./DispatcherRoutingIdentity";
import {
  NewDispatcherProjectPicker,
  type NewDispatcherSettings,
} from "./NewDispatcherProjectPicker";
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
  readonly onCreate: (project: EnvironmentProject, settings: NewDispatcherSettings) => void;
  readonly onRetrySelection: () => void;
  readonly failoverHosts: readonly FailoverHostRow[];
  readonly onConnectHost: (id: EnvironmentId) => void;
  readonly onOrderChange: (ids: readonly EnvironmentId[]) => void;
  readonly saving: boolean;
  readonly error: string | null;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const [query, setQuery] = useState("");
  const [orderOpen, setOrderOpen] = useState(false);
  const manual = isManualPicker(props.page);
  const creating = props.page === "dispatcher-project" || props.page === "manual-project";
  const showOrder = !manual && !creating && orderOpen;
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
                    disabled={props.saving || props.pendingStage !== null}
                  />
                  {!manual ? (
                    <Button
                      label={showOrder ? gt`Bind thread to Primary slot` : gt`Failover order`}
                      size="compact"
                      onPress={() => setOrderOpen(!showOrder)}
                      disabled={props.saving || props.pendingStage !== null}
                    />
                  ) : null}
                </View>
              )}
              {!manual ? (
                <PhoneOnlySection>
                  <ManualThreadButton
                    onPress={() => {
                      setQuery("");
                      setOrderOpen(false);
                      props.onManual();
                    }}
                  />
                </PhoneOnlySection>
              ) : null}
              {!creating && !showOrder && !props.pendingStage ? (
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
              <View className="px-4">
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
            ) : creating ? (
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
                saving={props.saving}
                onConnect={props.onConnectHost}
                onOrderChange={props.onOrderChange}
              />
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
