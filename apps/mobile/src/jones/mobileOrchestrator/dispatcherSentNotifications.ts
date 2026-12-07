import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { AppState } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { dispatcherNoticeKey } from "./dispatcherNoticePresentation";
import {
  dispatcherSendCandidates,
  resolveDispatcherReply,
  verifiedSentDestination,
} from "./receipts";

interface DispatcherSentDetails {
  readonly request: ScopedThreadRef & { readonly requestId: string };
  readonly dispatcherTitle: string;
  readonly originalMessage: string;
  readonly attachments: readonly string[];
  readonly reply: string | undefined;
}

interface Candidate extends DispatcherSentDetails {
  readonly key: string;
  readonly entry: ReturnType<typeof dispatcherSendCandidates>[number]["entry"];
}

interface DispatcherSentNotification extends DispatcherSentDetails {
  readonly key: string;
  readonly destination: ScopedThreadRef;
}

const shown = new Set<string>();
export const dispatcherSentNotifications = Atom.make<readonly DispatcherSentNotification[]>(
  [],
).pipe(Atom.keepAlive);
export const pendingDispatcherSentNotifications = Atom.make<readonly Candidate[]>([]).pipe(
  Atom.keepAlive,
);

function publish(candidate: Candidate, item?: OrchestrationV2TurnItem | null) {
  if (AppState.currentState !== "active") return;
  const { request, entry, dispatcherTitle, originalMessage, attachments, reply } = candidate;
  const key = dispatcherNoticeKey(request);
  if (shown.has(key)) return;
  const destination = verifiedSentDestination(
    request.environmentId,
    request.requestId,
    entry,
    item,
  );
  if (!destination) return;
  shown.add(key);
  appAtomRegistry.update(dispatcherSentNotifications, (visible) => [
    ...visible,
    { key, request, dispatcherTitle, originalMessage, attachments, reply, destination },
  ]);
}

export function resolvePendingDispatcherSend(
  candidate: Candidate,
  item: OrchestrationV2TurnItem | null,
) {
  const pending = appAtomRegistry.get(pendingDispatcherSentNotifications);
  if (!pending.includes(candidate)) return;
  appAtomRegistry.set(
    pendingDispatcherSentNotifications,
    pending.filter((entry) => entry !== candidate),
  );
  publish(candidate, item);
}

export function dismissDispatcherSentNotification(key: string) {
  appAtomRegistry.update(dispatcherSentNotifications, (visible) =>
    visible.filter((entry) => entry.key !== key),
  );
}

/** Observes committed live changes, after the thread stream's catch-up marker. */
export function observeLiveDispatcherSends(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
  updates: readonly OrchestrationV2TurnItem[],
) {
  if (AppState.currentState !== "active") return;
  for (const item of updates) {
    const candidates = dispatcherSendCandidates(environmentId, projection, item);
    for (const { receipt, entry } of candidates) {
      const request = {
        environmentId,
        threadId: projection.thread.id,
        requestId: receipt.requestId,
      };
      const requestKey = dispatcherNoticeKey(request);
      if (shown.has(requestKey)) continue;
      const candidate = {
        request,
        key: JSON.stringify([requestKey, item.id]),
        dispatcherTitle: projection.thread.title,
        originalMessage: receipt.text,
        attachments: receipt.attachments,
        reply: resolveDispatcherReply(
          projection,
          { ...request, messageId: receipt.messageId },
          receipt.run,
        ),
        entry,
      };
      if (entry.fetch) {
        appAtomRegistry.update(pendingDispatcherSentNotifications, (pending) => [
          ...pending.filter((existing) => existing.key !== candidate.key),
          candidate,
        ]);
      } else {
        publish(candidate);
      }
    }
  }
}
