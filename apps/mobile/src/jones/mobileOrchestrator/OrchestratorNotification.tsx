import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { themeAccentWithContrast } from "../../lib/mobileTheme";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestIdentityCue, requestAccentRail } from "./RequestCardHeading";
import type { RequestIdentity } from "./requestIdentity";
import { DismissibleOrchestratorNotice } from "./DismissibleOrchestratorNotice";
import {
  dismissDispatcherNotice,
  dispatcherNoticeKey,
  isDispatcherNoticeDismissed,
  type DispatcherNoticeDismissal,
} from "./dispatcherNoticePresentation";

export function OrchestratorNotification({
  notice,
  onOpen,
  identity,
}: {
  readonly notice: DispatcherNoticeDismissal & { readonly kind: "sent" | "failure" };
  readonly onOpen: () => void;
  readonly identity?: RequestIdentity | undefined;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const stored = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileOrchestratorNoticeDismissals
    : undefined;
  if (!AsyncResult.isSuccess(preferences) || isDispatcherNoticeDismissed(stored ?? [], notice)) {
    return null;
  }

  const surface = colors["--color-screen"];
  const sent = notice.kind === "sent";
  const label = sent ? gt`Dispatcher sent` : gt`Dispatcher failure`;
  const dismissLabel = sent ? gt`Dismiss sent notification` : gt`Dismiss failure notification`;
  return (
    <DismissibleOrchestratorNotice
      noticeKey={`${notice.kind}:${dispatcherNoticeKey(notice)}`}
      title={label}
      accentRail={requestAccentRail(identity)}
      dismissLabel={dismissLabel}
      onDismiss={() => {
        void save({
          transform: (current) => {
            const existing = current.mobileOrchestratorNoticeDismissals ?? [];
            const next = dismissDispatcherNotice(existing, notice);
            return next === existing ? {} : { mobileOrchestratorNoticeDismissals: next };
          },
        });
      }}
    >
      {(closeSwipe) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={gt`Open details`}
          className="min-h-11 min-w-0 flex-1 justify-center active:opacity-70"
          onPress={() => {
            closeSwipe();
            onOpen();
          }}
        >
          {identity ? <RequestIdentityCue identity={identity} /> : null}
          <Text
            accessibilityLiveRegion="polite"
            className={
              sent ? "font-t3-medium text-foreground" : "font-t3-medium text-danger-foreground"
            }
            style={sent ? { color: themeAccentWithContrast("#168545", [surface]) } : undefined}
          >
            {label}
          </Text>
        </Pressable>
      )}
    </DismissibleOrchestratorNotice>
  );
}
