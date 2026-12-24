import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import type { ComponentProps } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  dismissDispatcherNotice,
  dismissalKey,
  isDispatcherNoticeDismissed,
  type DispatcherNoticeDismissal,
} from "./dispatcherNoticePresentation";
import { OrchestratorRecoveryNotice } from "./OrchestratorRecoveryNotice";

export function OrchestratorNotification({
  notice,
  ...card
}: ComponentProps<typeof OrchestratorRecoveryNotice> & {
  readonly notice: DispatcherNoticeDismissal | null;
}) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  if (!notice) return <OrchestratorRecoveryNotice {...card} />;
  if (
    !AsyncResult.isSuccess(preferences) ||
    isDispatcherNoticeDismissed(preferences.value.mobileOrchestratorNoticeDismissals ?? [], notice)
  ) {
    return null;
  }

  return (
    <OrchestratorRecoveryNotice
      {...card}
      dismissal={{
        noticeKey: dismissalKey(notice),
        dismissLabel: gt`Dismiss failure notification`,
        onDismiss: () => {
          void save({
            transform: (current) => {
              const existing = current.mobileOrchestratorNoticeDismissals ?? [];
              const next = dismissDispatcherNotice(existing, notice);
              return next === existing ? {} : { mobileOrchestratorNoticeDismissals: next };
            },
          });
        },
      }}
    />
  );
}
