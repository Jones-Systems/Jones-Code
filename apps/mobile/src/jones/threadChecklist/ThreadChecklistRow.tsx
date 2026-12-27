import { useAtomValue } from "@effect/atom-react";
import {
  latestLiveSubscriptionValue,
  type LiveSubscriptionState,
} from "@t3tools/client-runtime/jones/live-subscription";
import {
  applyOptimisticThreadChecklistStatuses,
  createChecklistRowPresses,
  createThreadChecklistAtoms,
  groupThreadChecklistItems,
  nextToggledChecklistStatus,
  supportsEnhancedThreadChecklists,
  supportsMultipleThreadChecklists,
  supportsThreadChecklists,
} from "@t3tools/client-runtime/jones/thread-checklist";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  summarizeThreadChecklist,
  type ThreadChecklist,
  type ThreadChecklistItem,
  type ThreadChecklistItemStatus,
} from "@t3tools/contracts/jones/threadChecklist";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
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
const INACTIVE_ATOM = Atom.make<LiveSubscriptionState<
  ReadonlyArray<ThreadChecklist>,
  unknown
> | null>(null);
const NO_CHECKLISTS: ReadonlyArray<ThreadChecklist> = [];

const TOUCH_HIT_SLOP = 12;

interface OptimisticStatusEntry {
  readonly status: ThreadChecklistItemStatus;
  readonly baseUpdatedAt: string;
}

function ThreadChecklistSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Sent with writes when the server keeps several checklists per thread. */
  readonly targetChecklistId: string | null;
  readonly checklist: ThreadChecklist | null;
  readonly reconnecting: boolean;
  readonly canEdit: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const updateItem = useAtomCommand(threadChecklistAtoms.updateItem, { reportFailure: false });
  const addItem = useAtomCommand(threadChecklistAtoms.addItem, { reportFailure: false });
  const removeItem = useAtomCommand(threadChecklistAtoms.removeItem, { reportFailure: false });
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [optimisticStatuses, setOptimisticStatuses] = useState<
    Readonly<Record<string, OptimisticStatusEntry>>
  >({});
  const [rowPresses] = useState(() => createChecklistRowPresses());

  const rawItems = props.checklist?.items ?? [];
  const overrides = new Map<string, ThreadChecklistItemStatus>();
  for (const item of rawItems) {
    const pending = optimisticStatuses[item.id];
    if (pending !== undefined && pending.baseUpdatedAt === item.updatedAt) {
      overrides.set(item.id, pending.status);
    }
  }
  // Checked items drop to the bottom of their section right away, as the server will order them.
  const items = applyOptimisticThreadChecklistStatuses(rawItems, overrides);
  const target = props.targetChecklistId === null ? {} : { checklistId: props.targetChecklistId };
  const summary = summarizeThreadChecklist({ items });
  const groups = groupThreadChecklistItems(items);
  const title = props.checklist?.title ?? gt`Checklist`;

  const handleToggle = (item: ThreadChecklistItem) => {
    if (!props.canEdit || !rowPresses.accept()) return;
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
        ...target,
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
        ...target,
        text: trimmed,
      },
    }).then((result) => {
      setSubmitting(false);
      if (result._tag === "Success") {
        // Keep what was typed for the next item while this one was being added.
        setDraftText((current) => (current === draftText ? "" : current));
      } else {
        setErrorMessage(gt`Could not add checklist item.`);
      }
    });
  };

  const handleRemove = (itemId: string) => {
    if (!props.canEdit || !rowPresses.accept()) return;
    setErrorMessage(null);
    void removeItem({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        ...target,
        itemId,
      },
    }).then((result) => {
      rowPresses.rowsMoved();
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
        automaticallyAdjustKeyboardInsets
        // iOS reports each touch in a sheet twice. With "handled" the second one closes the keyboard
        // and takes the press from Add; see SheetFormScrollView.
        keyboardShouldPersistTaps={Platform.OS === "ios" ? "always" : "handled"}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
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
                              ? "accent-icon-muted"
                              : item.status === "blocked"
                                ? "accent-danger-foreground"
                                : item.status === "waiting"
                                  ? "accent-adaptive-blue-600-400"
                                  : item.status === "needs_you"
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
                        {item.status === "waiting" ||
                        item.status === "blocked" ||
                        item.status === "needs_you" ? (
                          <Text
                            className={cn(
                              "text-xs font-medium",
                              item.status === "blocked"
                                ? "text-danger-foreground"
                                : item.status === "waiting"
                                  ? "text-adaptive-blue-600-400"
                                  : "text-warning-foreground",
                            )}
                          >
                            {item.status === "blocked"
                              ? gt`Blocked`
                              : item.status === "needs_you"
                                ? gt`Needs you`
                                : gt`Waiting`}
                          </Text>
                        ) : null}
                        {item.note ? (
                          <Text className="text-xs text-foreground-muted">{item.note}</Text>
                        ) : null}
                        {item.details ? (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ expanded: expandedId === item.id }}
                              onPress={() => setExpandedId(expandedId === item.id ? null : item.id)}
                              className="self-start py-2"
                            >
                              <Text className="text-xs font-medium text-primary-text">
                                {expandedId === item.id ? gt`Hide` : gt`Details`}
                              </Text>
                            </Pressable>
                            {expandedId === item.id ? (
                              <Text className="text-xs text-foreground-muted">{item.details}</Text>
                            ) : null}
                          </>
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
  // Checklist whose sheet is open; "" opens the primary checklist.
  const [openChecklistId, setOpenChecklistId] = useState<string | null>(null);
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const supported = supportsThreadChecklists(environment?.serverConfig?.environment);
  const enhancedSupported = supportsEnhancedThreadChecklists(
    environment?.serverConfig?.environment,
  );
  const multipleSupported = supportsMultipleThreadChecklists(
    environment?.serverConfig?.environment,
  );
  const connected = environment?.connection.phase === "connected";
  const subscribed = canRead && supported;

  // Keep subscription mounted across transient disconnects so the pill and open sheet stay stable.
  const state = useAtomValue(
    subscribed
      ? threadChecklistAtoms.subscription({
          environmentId: props.environmentId,
          input: {
            threadId: props.threadId,
            ...(enhancedSupported ? { acceptsEnhancedChecklist: true } : {}),
          },
        })
      : INACTIVE_ATOM,
  );
  const loaded = state === null ? Option.none() : latestLiveSubscriptionValue(state);
  const checklists = Option.getOrElse(loaded, () => NO_CHECKLISTS);
  // Deleted elsewhere: an item added in its sheet would go to another checklist.
  if (
    openChecklistId &&
    Option.isSome(loaded) &&
    !checklists.some((entry) => entry.checklistId === openChecklistId)
  ) {
    setOpenChecklistId(null);
  }

  if (!subscribed) return null;

  const withItems = checklists.filter((entry) => entry.items.length > 0);
  const sheetOpen = openChecklistId !== null;
  if (withItems.length === 0 && !sheetOpen) return null;

  const openChecklist =
    openChecklistId === null
      ? null
      : (checklists.find((entry) => entry.checklistId === openChecklistId) ??
        (openChecklistId === "" ? (checklists[0] ?? null) : null));
  const reconnecting = !connected;

  return (
    <>
      {withItems.length > 0 ? (
        <View
          className={cn(
            "flex-row flex-wrap items-center gap-2 px-4 py-2",
            Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
          )}
        >
          {withItems.map((entry) => {
            const summary = summarizeThreadChecklist(entry);
            const allDone = summary.done === summary.total;
            const hasAttention = summary.needsYou > 0 || summary.blocked > 0 || summary.waiting > 0;
            return (
              <Pressable
                key={entry.checklistId}
                accessibilityRole="button"
                accessibilityLabel={gt`Open ${entry.title}, ${{ done: summary.done }} of ${{ total: summary.total }} completed`}
                onPress={() => setOpenChecklistId(entry.checklistId)}
                className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
              >
                <SymbolView
                  name={allDone ? "checkmark.circle.fill" : "checkmark.circle"}
                  size={12}
                  tintColorClassName={
                    allDone ? "accent-success-foreground" : "accent-foreground-muted"
                  }
                />
                <Text className="text-xs text-foreground">
                  {entry.title} · {summary.done}/{summary.total}
                </Text>
                {hasAttention ? (
                  <View
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      summary.needsYou > 0
                        ? "bg-warning-foreground"
                        : summary.blocked > 0
                          ? "bg-danger-foreground"
                          : "bg-adaptive-blue-600-400",
                    )}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {sheetOpen ? (
        <ThreadChecklistSheet
          environmentId={props.environmentId}
          threadId={props.threadId}
          targetChecklistId={
            multipleSupported && openChecklist !== null ? openChecklist.checklistId : null
          }
          checklist={openChecklist}
          reconnecting={reconnecting}
          canEdit={connected && canOperate}
          onClose={() => setOpenChecklistId(null)}
        />
      ) : null}
    </>
  );
}
