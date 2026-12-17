import { useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  createThreadChecklistAtoms,
  groupThreadChecklistItems,
  nextToggledChecklistStatus,
  supportsThreadChecklists,
} from "@t3tools/client-runtime/jones/thread-checklist";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  summarizeThreadChecklist,
  type EnvironmentId,
  type ThreadChecklist,
  type ThreadChecklistItem,
  type ThreadChecklistItemStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, TextInput, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { connectionAtomRuntime } from "../../connection/runtime";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const threadChecklistAtoms = createThreadChecklistAtoms(connectionAtomRuntime);
const INACTIVE_ATOM = Atom.make<LiveSubscriptionState<ThreadChecklist | null, unknown> | null>(
  null,
);

const TOUCH_HIT_SLOP = 12;

interface OptimisticStatusEntry {
  readonly status: ThreadChecklistItemStatus;
  readonly baseUpdatedAt: string;
}

function ThreadChecklistSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly checklist: ThreadChecklist | null;
  readonly reconnecting: boolean;
  readonly canEdit: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const updateItem = useAtomCommand(threadChecklistAtoms.updateItem, { reportFailure: false });
  const addItem = useAtomCommand(threadChecklistAtoms.addItem, { reportFailure: false });
  const removeItem = useAtomCommand(threadChecklistAtoms.removeItem, { reportFailure: false });
  const [draftText, setDraftText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [optimisticStatuses, setOptimisticStatuses] = useState<
    Readonly<Record<string, OptimisticStatusEntry>>
  >({});

  const rawItems = props.checklist?.items ?? [];
  const items = rawItems.map((item) => {
    const pending = optimisticStatuses[item.id];
    if (pending !== undefined && pending.baseUpdatedAt === item.updatedAt) {
      return { ...item, status: pending.status };
    }
    return item;
  });
  const summary = summarizeThreadChecklist({ items });
  const groups = groupThreadChecklistItems(items);
  const title = props.checklist?.title ?? gt`Checklist`;

  const handleToggle = (item: ThreadChecklistItem) => {
    if (!props.canEdit) return;
    setErrorMessage(null);
    const nextStatus = nextToggledChecklistStatus(item.status);
    setOptimisticStatuses((previous) => ({
      ...previous,
      [item.id]: { status: nextStatus, baseUpdatedAt: item.updatedAt },
    }));
    void updateItem({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        itemId: item.id,
        status: nextStatus,
      },
    }).then((result) => {
      if (result._tag === "Failure") {
        setOptimisticStatuses((previous) => {
          const next = { ...previous };
          delete next[item.id];
          return next;
        });
        setErrorMessage(gt`Could not update checklist item.`);
      }
    });
  };

  const handleAdd = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !props.canEdit || submitting) return;
    setErrorMessage(null);
    setSubmitting(true);
    void addItem({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        text: trimmed,
      },
    }).then((result) => {
      setSubmitting(false);
      if (result._tag === "Success") {
        setDraftText("");
      } else {
        setErrorMessage(gt`Could not add checklist item.`);
      }
    });
  };

  const handleRemove = (itemId: string) => {
    if (!props.canEdit) return;
    setErrorMessage(null);
    void removeItem({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        itemId,
      },
    }).then((result) => {
      if (result._tag === "Failure") {
        setErrorMessage(gt`Could not remove checklist item.`);
      }
    });
  };

  return (
    <Sheet
      title={summary.total > 0 ? `${title} · ${summary.done}/${summary.total}` : title}
      onClose={props.onClose}
    >
      <SheetScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: 24,
          gap: 16,
        }}
      >
        {props.reconnecting ? (
          <View className="rounded-lg bg-subtle px-3 py-2">
            <Text className="text-xs text-foreground-muted">
              <T>Reconnecting… Showing last synced checklist.</T>
            </Text>
          </View>
        ) : null}

        {errorMessage ? (
          <View className="rounded-lg bg-danger-subtle px-3 py-2">
            <Text className="text-xs text-danger-foreground">{errorMessage}</Text>
          </View>
        ) : null}

        {groups.length === 0 ? (
          <View className="items-center py-6">
            <Text className="text-sm text-foreground-muted">
              <T>No checklist items yet.</T>
            </Text>
          </View>
        ) : (
          groups.map((group) => {
            const showHeader = group.section !== null || groups.length > 1;
            const sectionLabel = group.section ?? gt`General`;
            return (
              <ListSection
                key={group.key}
                title={
                  showHeader
                    ? `${sectionLabel} (${group.doneCount}/${group.items.length})`
                    : undefined
                }
              >
                {group.items.map((item) => {
                  const isDone = item.status === "done";
                  return (
                    <View key={item.id} className="flex-row items-start gap-3 px-4 py-3">
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: isDone, disabled: !props.canEdit }}
                        accessibilityLabel={item.text}
                        disabled={!props.canEdit}
                        hitSlop={TOUCH_HIT_SLOP}
                        onPress={() => handleToggle(item)}
                        className="mt-0.5"
                      >
                        <SymbolView
                          name={isDone ? "checkmark.circle.fill" : "circle"}
                          size={20}
                          tintColorClassName={
                            isDone
                              ? "accent-success-foreground"
                              : item.status === "blocked"
                                ? "accent-danger-foreground"
                                : item.status === "waiting"
                                  ? "accent-warning-foreground"
                                  : "accent-foreground-muted"
                          }
                        />
                      </Pressable>
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          textRole="body"
                          className={cn(
                            isDone ? "text-foreground-muted line-through" : "text-foreground",
                          )}
                        >
                          {item.text}
                        </Text>
                        {item.status === "waiting" || item.status === "blocked" ? (
                          <Text
                            className={cn(
                              "text-xs font-medium",
                              item.status === "blocked"
                                ? "text-danger-foreground"
                                : "text-warning-foreground",
                            )}
                          >
                            {item.status === "blocked" ? gt`Blocked` : gt`Waiting`}
                            {item.note ? ` · ${item.note}` : ""}
                          </Text>
                        ) : item.note ? (
                          <Text className="text-xs text-foreground-muted">{item.note}</Text>
                        ) : null}
                      </View>
                      {props.canEdit ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Remove item`}
                          hitSlop={TOUCH_HIT_SLOP}
                          onPress={() => handleRemove(item.id)}
                          className="p-1"
                        >
                          <SymbolView
                            name="trash"
                            size={14}
                            tintColorClassName="accent-foreground-muted"
                          />
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
              </ListSection>
            );
          })
        )}

        {props.canEdit ? (
          <ListSection title={gt`Add item`}>
            <View className="flex-row items-center gap-2 px-4 py-2.5">
              <TextInput
                value={draftText}
                onChangeText={setDraftText}
                placeholder={gt`Add checklist item…`}
                onSubmitEditing={handleAdd}
                returnKeyType="done"
                className="min-w-0 flex-1 text-sm text-foreground"
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Add`}
                disabled={submitting || draftText.trim().length === 0}
                onPress={handleAdd}
                className="rounded-full bg-subtle px-3 py-1.5"
              >
                <Text className="text-xs font-medium text-foreground">
                  <T>Add</T>
                </Text>
              </Pressable>
            </View>
          </ListSection>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}

export function ThreadChecklistRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const [sheetOpen, setSheetOpen] = useState(false);
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const supported = supportsThreadChecklists(environment?.serverConfig?.environment);
  const connected = environment?.connection.phase === "connected";
  const subscribed = canRead && supported;

  // Keep subscription mounted across transient disconnects so the pill and open sheet stay stable.
  const state = useAtomValue(
    subscribed
      ? threadChecklistAtoms.subscription({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : INACTIVE_ATOM,
  );
  const checklist =
    state === null ? null : Option.getOrElse(latestLiveSubscriptionValue(state), () => null);
  const summary = summarizeThreadChecklist(checklist);

  if (!subscribed) return null;

  const hasItems = checklist !== null && summary.total > 0;
  if (!hasItems && !sheetOpen) return null;

  const allDone = hasItems && summary.done === summary.total;
  const hasAttention = hasItems && (summary.blocked > 0 || summary.waiting > 0);
  const reconnecting = !connected;

  return (
    <>
      {hasItems ? (
        <View
          className={cn(
            "flex-row items-center gap-2 px-4 py-2",
            Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
          )}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open checklist, ${{ done: summary.done }} of ${{ total: summary.total }} completed`}
            onPress={() => setSheetOpen(true)}
            className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
          >
            <SymbolView
              name={allDone ? "checkmark.circle.fill" : "checkmark.circle"}
              size={12}
              tintColorClassName={allDone ? "accent-success-foreground" : "accent-foreground-muted"}
            />
            <Text className="text-xs text-foreground">
              {checklist.title} · {summary.done}/{summary.total}
            </Text>
            {hasAttention ? (
              <View
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  summary.blocked > 0 ? "bg-danger-foreground" : "bg-warning-foreground",
                )}
              />
            ) : null}
          </Pressable>
        </View>
      ) : null}
      {sheetOpen ? (
        <ThreadChecklistSheet
          environmentId={props.environmentId}
          threadId={props.threadId}
          checklist={checklist}
          reconnecting={reconnecting}
          canEdit={connected && canOperate}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
    </>
  );
}
