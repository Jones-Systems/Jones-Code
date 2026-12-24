import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useEffectEvent, useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  dismissAnswerNotice,
  EMPTY_ANSWER_RECORDS,
  reconcileAnswerRecords,
  type AnswerNotice,
  type AnswerRecord,
} from "./answerNotices";

export function useOrchestratorAnswers(dispatcher: ScopedThreadRef | null) {
  const environmentId = dispatcher?.environmentId ?? null;
  const threadId = dispatcher?.threadId ?? null;
  const { data } = useEnvironmentThread(environmentId, threadId);
  const projection = Option.getOrUndefined(data);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferences);
  const records =
    (loaded ? preferences.value.mobileOrchestratorAnswers : undefined) ?? EMPTY_ANSWER_RECORDS;
  const save = useAtomCommand(saveMobilePreferences);

  const saveRecords = (transform: (current: readonly AnswerRecord[]) => readonly AnswerRecord[]) =>
    save({
      transform: (current) => {
        const existing = current.mobileOrchestratorAnswers ?? EMPTY_ANSWER_RECORDS;
        const next = transform(existing);
        return existing === next ? {} : { mobileOrchestratorAnswers: next };
      },
    });

  const rememberReplies = useEffectEvent(
    (target: ScopedThreadRef, observed: NonNullable<typeof projection>) => {
      const reconcile = (current: readonly AnswerRecord[]) =>
        reconcileAnswerRecords(current, target, observed);
      if (reconcile(records) !== records) void saveRecords(reconcile);
    },
  );
  // Preferences changes are deliberately excluded so a failed write's rollback cannot retry itself.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes final server replies to serialized device preferences.
  useEffect(() => {
    if (loaded && environmentId !== null && threadId !== null && projection) {
      rememberReplies({ environmentId, threadId }, projection);
    }
  }, [environmentId, loaded, projection, threadId]);

  const notices = useMemo(
    () =>
      records
        .filter((record) => record.kind === "answer")
        .sort((a, b) => b.answeredAt - a.answeredAt),
    [records],
  );

  function dismiss(notice: AnswerNotice) {
    const dismissedAt = Date.now();
    void saveRecords((current) => dismissAnswerNotice(current, notice, dismissedAt));
  }

  return { notices, dismiss };
}
