import { useQuietThreadShell } from "../../state/entities";
import { usePendingPreviewRelease } from "./previews";
import { useEffect } from "react";
import { useGT } from "gt-react";
import * as Option from "effect/Option";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { usePendingSends } from "./hooks";
import { adoptSavedSends, preparedMessage, savedChatMessage, saveSend } from "./savedSends";
import { pendingSends, type PendingSend } from "./store";
import type { PreparedThreadTurn } from "@t3tools/client-runtime/operations";
import { useEnvironmentConnected } from "../../state/environments";
import {
  DraftId,
  finalizePromotedDraftThreadByRef,
  restoreFailedDraftThread,
  settleAutoDraftLaunch,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readSavedAutoLaunch } from "../accountRouting/autoLaunchRecovery";
import { acknowledgeAccountRouting } from "../accountRouting/composerAccountRouting";
import { bindRecoveredPendingTurn, bindRecoveredRejectedTurn } from "./send";
import { presentLaunchedThreadShell } from "./launchedThreadShell";
import { pendingNewThread } from "./newThread";

/** Repeats an exact request from an earlier window and shows the thread it launches. */
function useDispatchRecovered() {
  const dispatch = useOrchestrationCommand(threadEnvironment.dispatchPreparedTurn, {
    reportFailure: false,
  });
  return useStableCallback(
    async (environmentId: EnvironmentId, prepared: PreparedThreadTurn, onIssuing?: () => void) => {
      const { threadId, messageId } = preparedMessage(prepared);
      const result = await dispatch({
        environmentId,
        input: onIssuing ? { ...prepared, onIssuing } : prepared,
      });
      if (
        result._tag === "Success" &&
        "projection" in result.value &&
        result.value.threadId === threadId
      ) {
        const { projection } = result.value;
        pendingSends.attachThread(
          environmentId,
          threadId,
          presentLaunchedThreadShell(environmentId, projection),
        );
        pendingSends.confirmThreadCreation(environmentId, threadId, messageId);
      }
      return result;
    },
  );
}

const draftsPromotedTo = (threadRef: ScopedThreadRef) =>
  Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey).filter(
    ([, { promotedTo }]) =>
      promotedTo != null && scopedThreadKey(promotedTo) === scopedThreadKey(threadRef),
  );

function useRecoverSavedSends() {
  const dispatch = useDispatchRecovered();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- adopt messages an earlier window saved, once per window
  useEffect(
    () =>
      adoptSavedSends((savedKey, saved, provenUnissued) => {
        const { environmentId, prepared } = saved;
        const { threadId, messageId } = preparedMessage(prepared);
        if (pendingSends.get(environmentId, threadId, messageId)) return;
        const threadRef = scopeThreadRef(environmentId, threadId);
        const key = pendingSends.admit(environmentId, threadId, savedChatMessage(saved));
        pendingSends.savedAs(key, savedKey, true);
        // A launch from a draft returns to that draft. One sent to several models has no draft, and
        // its thread may not exist, so it gets a row of its own.
        if (
          prepared.method === ORCHESTRATION_V2_WS_METHODS.launchThread &&
          !draftsPromotedTo(threadRef).length
        ) {
          const { payload } = prepared;
          pendingSends.attachThread(
            environmentId,
            threadId,
            pendingNewThread(
              { ...payload, environmentId, branch: null },
              threadId,
              payload.title,
              payload.modelSelection,
              saved.createdAt,
            ),
          );
        }
        pendingSends.whenAccepted(environmentId, threadId, messageId, () =>
          finalizePromotedDraftThreadByRef(threadRef),
        );
        pendingSends.whenRejected(environmentId, threadId, messageId, ({ deliveryEvidence }) => {
          if (
            deliveryEvidence?.kind === "launch" &&
            deliveryEvidence.creation.status === "accepted"
          ) {
            finalizePromotedDraftThreadByRef(threadRef);
            return;
          }
          for (const [draftKey, session] of draftsPromotedTo(threadRef))
            restoreFailedDraftThread(DraftId.make(draftKey), session, threadId);
        });
        const save = (nextPrepared: PreparedThreadTurn, createdAt: string) =>
          saveSend(environmentId, createdAt, nextPrepared);
        if (saved.phase === "rejected") {
          bindRecoveredRejectedTurn({
            environmentId,
            threadId,
            messageId,
            key,
            prepared,
            dispatch: (input, onIssuing) => dispatch(environmentId, input, onIssuing),
            save,
          });
          return;
        }
        const send = bindRecoveredPendingTurn({
          environmentId,
          threadId,
          messageId,
          key,
          prepared,
          dispatch: (input, onIssuing) => dispatch(environmentId, input, onIssuing),
          save,
        });
        if (provenUnissued) pendingSends.resumeWith(key, () => send(true));
        else pendingSends.restoreUncertain(key);
      }),
    [dispatch],
  );
}

/** A recovered message that never left waits for its server, then goes out once. */
function ResumeRecovered({ entry }: { entry: PendingSend }) {
  const connected = useEnvironmentConnected(entry.environmentId);
  const { resume } = entry;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a connection, not a user action, lets the message leave
  useEffect(() => {
    if (connected) void resume?.();
  }, [connected, resume]);
  return null;
}

function useRecoverAutoLaunches() {
  const gt = useGT();
  const drafts = useComposerDraftStore((state) => state.draftThreadsByThreadKey);
  const dispatch = useDispatchRecovered();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore issued launch rows from durable drafts without dispatching any request
  useEffect(() => {
    let cancelled = false;
    for (const [key, session] of Object.entries(drafts)) {
      const record = session.pendingAutoLaunch;
      if (!record || record === "unavailable") continue;
      const { environmentId, threadId, messageId, createdAt } = record;
      if (pendingSends.get(environmentId, threadId, messageId)) continue;

      const draftId = DraftId.make(key);
      const threadRef = scopeThreadRef(environmentId, threadId);
      void readSavedAutoLaunch(draftId, record).then((saved) => {
        if (
          cancelled ||
          useComposerDraftStore.getState().getDraftSession(draftId)?.pendingAutoLaunch !== record ||
          pendingSends.get(environmentId, threadId, messageId)
        )
          return;
        const entryKey = pendingSends.admit(environmentId, threadId, {
          id: messageId,
          role: "user",
          text: saved?.message.text ?? gt`Auto launch`,
          ...(saved?.message.context ? { context: saved.message.context } : {}),
          createdAt,
          updatedAt: createdAt,
          runId: null,
          streaming: false,
        });
        pendingSends.whenAccepted(environmentId, threadId, messageId, () => {
          acknowledgeAccountRouting(
            draftId,
            useComposerDraftStore.getState().getComposerDraft(draftId),
          );
          settleAutoDraftLaunch(draftId, record, true);
          finalizePromotedDraftThreadByRef(threadRef);
        });
        if (saved) {
          pendingSends.whenRejected(environmentId, threadId, messageId, (entry) => {
            const creationAccepted =
              entry.deliveryEvidence?.kind === "launch" &&
              entry.deliveryEvidence.creation.status === "accepted";
            settleAutoDraftLaunch(draftId, record, creationAccepted, saved);
            if (creationAccepted) {
              acknowledgeAccountRouting(
                draftId,
                useComposerDraftStore.getState().getComposerDraft(draftId),
              );
              finalizePromotedDraftThreadByRef(threadRef);
            }
          });
          bindRecoveredPendingTurn({
            environmentId,
            threadId,
            messageId,
            key: entryKey,
            prepared: saved.prepared,
            dispatch: (input) => dispatch(environmentId, input),
          });
        }
        pendingSends.restoreUncertain(entryKey);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [dispatch, drafts, gt]);
}

function ReconcileThread(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const shell = useQuietThreadShell({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const state = useEnvironmentThread(
    shell ? props.environmentId : null,
    shell ? props.threadId : null,
  );
  const entries = usePendingSends();
  const projection = Option.getOrNull(state.data);
  usePendingPreviewRelease(props.environmentId, props.threadId, projection);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile delivery lifetime with authoritative subscriptions, including inactive routes.
  useEffect(() => {
    if (
      projection &&
      state.status === "live" &&
      entries.some(
        (entry) => entry.environmentId === props.environmentId && entry.threadId === props.threadId,
      )
    )
      pendingSends.reconcile(props.environmentId, props.threadId, projection, shell?.source);
  }, [props.environmentId, props.threadId, projection, state.status, shell, entries]);
  return null;
}
export function PendingSendsCoordinator() {
  useRecoverAutoLaunches();
  useRecoverSavedSends();
  const entries = usePendingSends();
  const threads = new Map(
    entries.map((entry) => [JSON.stringify([entry.environmentId, entry.threadId]), entry]),
  );
  return (
    <>
      {entries.map((entry) =>
        entry.resume ? <ResumeRecovered key={entry.key} entry={entry} /> : null,
      )}
      {[...threads].map(([key, entry]) => (
        <ReconcileThread key={key} environmentId={entry.environmentId} threadId={entry.threadId} />
      ))}
    </>
  );
}
