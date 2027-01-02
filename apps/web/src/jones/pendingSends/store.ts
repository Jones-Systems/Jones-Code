import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CommandDeliveryStatus,
  DispatchDeliveryEvidence,
  LaunchDeliveryEvidence,
} from "@t3tools/contracts/jones/deliveryEvidence";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PreparedThreadTurn } from "@t3tools/client-runtime/operations";
import { threadTurnDeliveryStatus } from "@t3tools/client-runtime/jones/deliveryEvidence";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ChatMessage } from "../../types";
import { forgetSavedSend, markSavedSend } from "./savedSends";

export type Delivery = "sending" | "uncertain" | "failed" | "accepted";
export type DeliveryEvidence = DispatchDeliveryEvidence | LaunchDeliveryEvidence;
export interface PendingSend {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: ChatMessage;
  readonly delivery: Delivery;
  readonly issued: boolean;
  readonly working: boolean;
  readonly prepared?: PreparedThreadTurn;
  readonly retry?: (() => Promise<unknown>) | undefined;
  /** Sends a fresh attempt after confirmed rejection when the draft was not restored. */
  readonly resend?: (() => Promise<unknown>) | undefined;
  /** Copies a kept failed message using its in-memory draft attachments. */
  readonly copy?: (() => void) | undefined;
  /** The rejected message was restored back into its composer draft. */
  readonly restored?: boolean;
  readonly inFlight: boolean;
  readonly visible: boolean;
  readonly sidebarThread?: EnvironmentThreadShell;
  readonly onAccepted?: (() => void) | undefined;
  readonly onRejected?: ((entry: PendingSend) => void) | undefined;
  readonly deliveryEvidence?: DeliveryEvidence | undefined;
  readonly creationAccepted?: boolean;
  readonly durable?: boolean;
  /** Where the whole message is saved until its server confirms it. */
  readonly savedKey?: string | undefined;
  /** An earlier window sent this message. */
  readonly recovered?: boolean;
  /** Sends a recovered message that was never issued. */
  readonly resume?: (() => Promise<unknown>) | undefined;
}

export function createPendingSendStore(revoke = (url: string) => URL.revokeObjectURL(url)) {
  let entries: readonly PendingSend[] = [];
  const listeners = new Set<() => void>();
  const sidebarListeners = new Set<() => void>();
  const subscribeTo = (target: Set<() => void>) => (listener: () => void) => {
    target.add(listener);
    return () => {
      target.delete(listener);
    };
  };
  const publish = (next: readonly PendingSend[], sidebarChanged = true) => {
    if (next === entries) return;
    entries = next;
    for (const listener of listeners) listener();
    if (sidebarChanged) {
      for (const listener of sidebarListeners) listener();
    }
  };
  const key = (environmentId: EnvironmentId, threadId: ThreadId, messageId: MessageId) =>
    JSON.stringify([environmentId, threadId, messageId]);
  const get = (environmentId: EnvironmentId, threadId: ThreadId, messageId: MessageId) =>
    entries.find((entry) => entry.key === key(environmentId, threadId, messageId));
  const update = (entryKey: string, change: (entry: PendingSend) => PendingSend) => {
    let changed = false;
    let sidebarChanged = false;
    const next = entries.map((entry) => {
      if (entry.key !== entryKey) return entry;
      const value = change(entry);
      changed ||= value !== entry;
      // Adds and removals always notify. For in-place updates, only wake the
      // sidebar list and its rows when an input to their projections changes.
      sidebarChanged ||=
        value.environmentId !== entry.environmentId ||
        value.threadId !== entry.threadId ||
        value.working !== entry.working ||
        value.message.createdAt !== entry.message.createdAt ||
        value.sidebarThread !== entry.sidebarThread;
      return value;
    });
    if (changed) publish(next, sidebarChanged);
  };
  const release = (entry: PendingSend) => {
    for (const attachment of entry.message.attachments ?? []) {
      if ("previewUrl" in attachment && attachment.previewUrl?.startsWith("blob:"))
        revoke(attachment.previewUrl);
    }
  };
  const dismiss = (entryKey: string) => {
    const entry = entries.find((entry) => entry.key === entryKey);
    if (!entry) return;
    release(entry);
    if (entry.savedKey) forgetSavedSend(entry.savedKey);
    publish(entries.filter((entry) => entry.key !== entryKey));
  };
  const accept = (entryKey: string) => {
    const entry = entries.find((entry) => entry.key === entryKey);
    if (
      !entry ||
      (entry.delivery === "accepted" &&
        !entry.onAccepted &&
        !entry.retry &&
        !entry.resend &&
        !entry.copy &&
        !entry.onRejected &&
        !entry.savedKey)
    )
      return;
    const callback = entry.onAccepted;
    if (entry.savedKey) forgetSavedSend(entry.savedKey);
    update(entryKey, (entry) => ({
      ...entry,
      delivery: "accepted",
      retry: undefined,
      resend: undefined,
      copy: undefined,
      onAccepted: undefined,
      onRejected: undefined,
      savedKey: undefined,
    }));
    callback?.();
  };
  const finish = (
    entryKey: string,
    outcome: boolean | CommandDeliveryStatus | DeliveryEvidence,
  ) => {
    const evidence = typeof outcome === "object" ? outcome : undefined;
    update(entryKey, (entry) => {
      // Creation is durable independently of its first message and of later lost replies.
      const deliveryEvidence =
        evidence?.kind === "launch" &&
        evidence.creation.status !== "accepted" &&
        entry.deliveryEvidence?.kind === "launch" &&
        entry.deliveryEvidence.creation.status === "accepted"
          ? { ...evidence, creation: entry.deliveryEvidence.creation }
          : (evidence ?? entry.deliveryEvidence);
      const status: CommandDeliveryStatus =
        typeof outcome === "object"
          ? threadTurnDeliveryStatus(deliveryEvidence ?? outcome)
          : typeof outcome === "boolean"
            ? outcome
              ? "accepted"
              : "unknown"
            : outcome;
      const accepted = entry.delivery === "accepted" || status === "accepted";
      const rejected =
        !accepted && (status === "rejected" || entry.delivery === "failed" || !entry.issued);
      return {
        ...entry,
        deliveryEvidence,
        inFlight: false,
        delivery: accepted ? "accepted" : rejected ? "failed" : "uncertain",
        working: entry.working && !rejected,
        ...(rejected ? { retry: undefined } : {}),
      };
    });
    const entry = entries.find((entry) => entry.key === entryKey);
    if (entry?.delivery === "failed" && entry.savedKey) markSavedSend(entry.savedKey, "rejected");
    if (entry?.delivery === "accepted") accept(entryKey);
    else if (entry?.delivery === "failed" && entry.onRejected) {
      const callback = entry.onRejected;
      update(entryKey, (entry) => ({ ...entry, onRejected: undefined }));
      callback(entry);
    }
  };
  return {
    subscribe: subscribeTo(listeners),
    subscribeSidebar: subscribeTo(sidebarListeners),
    getSnapshot: () => entries,
    get,
    attachThread(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      sidebarThread: EnvironmentThreadShell,
    ) {
      for (const entry of entries)
        if (
          entry.environmentId === environmentId &&
          entry.threadId === threadId &&
          !entry.sidebarThread
        )
          update(entry.key, (entry) => ({ ...entry, sidebarThread }));
    },
    admit(environmentId: EnvironmentId, threadId: ThreadId, message: ChatMessage) {
      const existing = get(environmentId, threadId, message.id);
      if (existing) return existing.key;
      const entryKey = key(environmentId, threadId, message.id);
      publish([
        ...entries,
        {
          key: entryKey,
          environmentId,
          threadId,
          message,
          delivery: "sending",
          issued: false,
          working: true,
          inFlight: false,
          visible: false,
        },
      ]);
      return entryKey;
    },
    prepared(entryKey: string, prepared: PreparedThreadTurn, retry: () => Promise<unknown>) {
      update(entryKey, (entry) => ({ ...entry, prepared, retry }));
    },
    awaitingCreation(entryKey: string, retry: () => Promise<unknown>, inFlight: boolean) {
      update(entryKey, (entry) => ({
        ...entry,
        durable: true,
        retry,
        inFlight,
        delivery: inFlight ? "sending" : "uncertain",
      }));
    },
    retainDurably(entryKey: string) {
      update(entryKey, (entry) => (entry.durable ? entry : { ...entry, durable: true }));
    },
    savedAs(entryKey: string, savedKey: string, recovered = false) {
      update(entryKey, (entry) => ({ ...entry, durable: true, savedKey, recovered }));
    },
    /** The composer has the message again, so a reload must not bring back a second copy. */
    forgetSaved(entryKey: string) {
      const savedKey = entries.find((entry) => entry.key === entryKey)?.savedKey;
      if (!savedKey) return;
      forgetSavedSend(savedKey);
      update(entryKey, (entry) => ({ ...entry, durable: false, savedKey: undefined }));
    },
    /** The rejected message is back in its composer draft, so the kept row needs no Retry or Copy. */
    markRestored(entryKey: string) {
      const savedKey = entries.find((entry) => entry.key === entryKey)?.savedKey;
      if (savedKey) forgetSavedSend(savedKey);
      update(entryKey, (entry) => ({
        ...entry,
        durable: false,
        savedKey: undefined,
        restored: true,
        resend: undefined,
        copy: undefined,
      }));
    },
    resendWith(entryKey: string, resend: (() => Promise<unknown>) | undefined) {
      update(entryKey, (entry) =>
        resend === undefined || (entry.delivery === "failed" && !entry.restored)
          ? { ...entry, resend }
          : entry,
      );
    },
    copyWith(entryKey: string, copy: (() => void) | undefined) {
      update(entryKey, (entry) =>
        copy === undefined || (entry.delivery === "failed" && !entry.restored)
          ? { ...entry, copy }
          : entry,
      );
    },
    resumeWith(entryKey: string, resume: () => Promise<unknown>) {
      update(entryKey, (entry) => ({ ...entry, resume }));
    },
    restoreUncertain(entryKey: string) {
      update(entryKey, (entry) => ({
        ...entry,
        durable: true,
        issued: true,
        delivery: "uncertain",
      }));
    },
    restoreRejected(entryKey: string) {
      update(entryKey, (entry) =>
        entry.delivery === "accepted"
          ? entry
          : {
              ...entry,
              issued: true,
              delivery: "failed",
              working: false,
              inFlight: false,
              retry: undefined,
            },
      );
      const entry = entries.find((entry) => entry.key === entryKey);
      if (entry?.delivery === "failed" && entry.onRejected) {
        const callback = entry.onRejected;
        update(entryKey, (entry) => ({ ...entry, onRejected: undefined }));
        callback(entry);
      }
    },
    confirmThreadCreation(environmentId: EnvironmentId, threadId: ThreadId, messageId: MessageId) {
      const entry = get(environmentId, threadId, messageId);
      if (entry) update(entry.key, (entry) => ({ ...entry, creationAccepted: true }));
    },
    issuing(entryKey: string) {
      update(entryKey, (entry) => ({
        ...entry,
        issued: true,
        inFlight: true,
        resume: undefined,
        delivery: entry.delivery === "accepted" ? "accepted" : "sending",
      }));
    },
    finish,
    failBeforeDispatch(environmentId: EnvironmentId, threadId: ThreadId, messageId: MessageId) {
      const entry = get(environmentId, threadId, messageId);
      if (entry && !entry.issued && entry.delivery !== "accepted") finish(entry.key, "rejected");
    },
    whenAccepted(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      messageId: MessageId,
      callback: () => void,
    ) {
      const entry = get(environmentId, threadId, messageId);
      if (!entry) return;
      if (entry.delivery === "accepted") callback();
      else
        update(entry.key, (entry) => ({
          ...entry,
          onAccepted: entry.onAccepted
            ? () => {
                entry.onAccepted?.();
                callback();
              }
            : callback,
        }));
    },
    whenRejected(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      messageId: MessageId,
      callback: (entry: PendingSend) => void,
    ) {
      const entry = get(environmentId, threadId, messageId);
      if (!entry || entry.delivery === "accepted") return;
      if (entry.delivery === "failed") callback(entry);
      else update(entry.key, (entry) => ({ ...entry, onRejected: callback }));
    },
    dismiss,
    reconcile(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      projection: OrchestrationV2ThreadProjection,
      shell?: Pick<OrchestrationV2ThreadShell, "latestRunId" | "activeRunId"> | null,
    ) {
      for (const entry of entries) {
        if (entry.environmentId !== environmentId || entry.threadId !== threadId) continue;
        const run = projection.runs.find((run) => run.userMessageId === entry.message.id);
        // Transcript and shell subscriptions advance independently. Acceptance
        // of a live run cannot hand sidebar activity back to an older completion.
        const awaitingShell =
          entry.message.inputIntent !== "queued_turn" &&
          run !== undefined &&
          ["preparing", "queued", "starting", "running", "waiting"].includes(run.status) &&
          shell?.latestRunId !== run.id &&
          shell?.activeRunId !== run.id;
        const visible = projection.visibleTurnItems.some(
          (row) =>
            row.sourceThreadId === threadId &&
            row.item.type === "user_message" &&
            row.item.messageId === entry.message.id,
        );
        const message = projection.messages.some((message) => message.id === entry.message.id);
        // The server may queue a requested steer. Follow authoritative queue
        // state, including cancelled placeholders that never get a turn item.
        const queueHandoff =
          run !== undefined &&
          (run.status === "cancelled" ||
            (message && (run.status === "queued" || entry.message.inputIntent === "queued_turn")));
        if (visible || queueHandoff) {
          accept(entry.key);
          const hasPreview = entry.message.attachments?.some(
            (attachment) =>
              "previewUrl" in attachment && attachment.previewUrl?.startsWith("blob:"),
          );
          if (visible && (hasPreview || awaitingShell)) {
            if (!entry.visible || entry.working !== awaitingShell)
              update(entry.key, (entry) => ({ ...entry, visible: true, working: awaitingShell }));
          } else dismiss(entry.key);
          continue;
        }
        const working = run ? awaitingShell : entry.working;
        if ((run || message) && (entry.delivery !== "accepted" || entry.working !== working)) {
          accept(entry.key);
          update(entry.key, (entry) => ({ ...entry, working }));
        }
      }
    },
  };
}
export const pendingSends = createPendingSendStore();

/** An earlier window launched this thread and its first message is still unresolved. */
export function awaitsRecoveredLaunch(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  entries: readonly PendingSend[] = pendingSends.getSnapshot(),
): boolean {
  return entries.some(
    (entry) =>
      entry.recovered === true &&
      entry.delivery !== "failed" &&
      entry.environmentId === thread.environmentId &&
      entry.threadId === thread.threadId,
  );
}
