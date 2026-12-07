import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Keyboard, Platform, Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { IconButton } from "../../components/ui/IconButton";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreads } from "../../state/threads";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { dispatcherReceiptMarkdown } from "./DispatcherRequestNotice";
import { OrchestratorMessageSheet } from "./OrchestratorMessageSheet";
import { latestDispatcherRecoveries } from "./dispatcherNoticePresentation";
import {
  dispatcherSentNotifications,
  dismissDispatcherSentNotification,
  pendingDispatcherSentNotifications,
  resolvePendingDispatcherSend,
} from "./dispatcherSentNotifications";

function ObserveDispatcher({ environmentId, threadId }: ScopedThreadRef) {
  useAtomMount(environmentThreads.stateAtom(environmentId, threadId));
  return null;
}

function VerifyDispatcherSend({
  candidate,
}: {
  readonly candidate: Atom.Type<typeof pendingDispatcherSentNotifications>[number];
}) {
  const { item } = candidate.entry;
  const detail = useAtomValue(
    orchestrationEnvironment.turnItem({
      environmentId: candidate.request.environmentId,
      input: {
        threadId: candidate.request.threadId,
        itemId: item.id,
        revision: turnItemDetailRevision(item),
      },
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolves a compact live tool result against its exact work-log detail.
  useEffect(() => {
    if (detail.waiting || detail._tag === "Initial") return;
    resolvePendingDispatcherSend(candidate, detail._tag === "Success" ? detail.value.item : null);
  }, [candidate, detail]);
  return null;
}

function DispatcherSentBanner({
  notification,
}: {
  readonly notification: Atom.Type<typeof dispatcherSentNotifications>[number];
}) {
  const gt = useGT();
  const title = gt`Dispatcher sent`;
  const [detailsOpen, setDetailsOpen] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Announces each new foreground banner to VoiceOver.
  useEffect(() => {
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(title);
  }, [title]);
  return (
    <>
      <GlassSurface className="p-3" style={{ borderRadius: MOBILE_SHAPE.toast }}>
        <View className="flex-row items-center gap-3">
          <SymbolView name="checkmark.circle" size={20} tintColorClassName="accent-icon" />
          <Pressable
            className="min-h-11 min-w-0 flex-1 justify-center active:opacity-70"
            accessibilityRole="button"
            accessibilityLabel={title}
            accessibilityHint={gt`Open routing receipt`}
            onPress={() => {
              Keyboard.dismiss();
              setDetailsOpen(true);
            }}
          >
            <AppText
              textRole="footnote"
              className="font-t3-semibold"
              accessibilityLiveRegion="polite"
            >
              {title}
            </AppText>
            <AppText textRole="caption" className="text-foreground-muted" numberOfLines={1}>
              {notification.dispatcherTitle}
            </AppText>
          </Pressable>
          <IconButton
            accessibilityLabel={gt`Dismiss Dispatcher sent notification`}
            icon="xmark"
            onPress={() => dismissDispatcherSentNotification(notification.key)}
          />
        </View>
      </GlassSurface>
      {detailsOpen ? (
        <OrchestratorMessageSheet
          title={gt`Routing receipt`}
          subtitle={notification.dispatcherTitle}
          environmentId={notification.request.environmentId}
          originalMessage={notification.originalMessage}
          markdown={dispatcherReceiptMarkdown(
            {
              requestId: notification.request.requestId,
              attachments: notification.attachments,
              destinations: [notification.destination],
              reply: notification.reply,
            },
            gt,
          )}
          visible
          fullScreen
          onClose={() => setDetailsOpen(false)}
        />
      ) : null}
    </>
  );
}

export function DispatcherSentNotificationOverlay() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const outbox = useThreadOutboxMessages();
  const pending = useAtomValue(pendingDispatcherSentNotifications);
  const [notification] = useAtomValue(dispatcherSentNotifications);
  const threads = new Map<string, ScopedThreadRef>();
  function observe(ref: ScopedThreadRef) {
    threads.set(scopedThreadKey(ref.environmentId, ref.threadId), ref);
  }
  if (AsyncResult.isSuccess(preferences)) {
    const selected = preferences.value.mobileOrchestratorTarget;
    if (selected) {
      observe({
        environmentId: EnvironmentId.make(selected.environmentId),
        threadId: ThreadId.make(selected.threadId),
      });
    }
    latestDispatcherRecoveries(preferences.value.mobileDispatcherRecoveries ?? []).forEach(
      (record) => {
        if (record.dismissed) return;
        if (record.retry) observe(record.retry);
        if (!record.terminalStatus && !record.failure && !record.destinations?.length)
          observe(record);
      },
    );
  }
  Object.values(outbox).forEach((queue) => {
    const request = queue.find((message) => message.fromOrchestrator);
    if (request) observe(request);
  });
  return (
    <>
      {[...threads].map(([key, ref]) => (
        <ObserveDispatcher key={key} {...ref} />
      ))}
      {pending.map((candidate) => (
        <VerifyDispatcherSend key={candidate.key} candidate={candidate} />
      ))}
      {notification ? (
        <DispatcherSentBanner key={notification.key} notification={notification} />
      ) : null}
    </>
  );
}
