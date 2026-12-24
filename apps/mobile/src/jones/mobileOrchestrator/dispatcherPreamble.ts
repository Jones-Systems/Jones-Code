import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { acknowledgedThreadMessagesAtom } from "../../state/acknowledged-thread-messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadDetails } from "../../state/threads";
import { getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { dispatchingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import { queuedThreadDeliveryStatus } from "../threadConfiguration/outboxDelivery";
import {
  classifyOrchestratorPreamble,
  orchestratorRequest,
  queuedOrchestratorDraft,
  readOrchestratorRequest,
  recoverOrchestratorAnswerReply,
  type OrchestratorPreamble,
} from "./draft";
import { FULL_PREAMBLE_REFRESH_INTERVAL, resolvePreambleCadence } from "./preambleCadence";
import { cadenceRequest, dispatcherPreambleHistory } from "./preambleHistory";

const decodeAnchor = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      anchorFullRequestId: Schema.NonEmptyString,
      subsequentRequestIds: Schema.Array(Schema.NonEmptyString).check(
        Schema.isMaxLength(FULL_PREAMBLE_REFRESH_INTERVAL),
      ),
    }),
  ),
);
const pendingReads = new Map<string, Promise<OrchestratorPreamble>>();

export function nextDispatcherPreamble(
  target: ScopedThreadRef,
  options: { readonly beforeMessageId?: MessageId; readonly includeOutbox?: boolean } = {},
) {
  const key =
    "jones.mobileDispatcherCadence.v1." + JSON.stringify([target.environmentId, target.threadId]);
  const result: Promise<OrchestratorPreamble> = (pendingReads.get(key) ?? Promise.resolve())
    .then(async () => {
      const storage = await import("expo-sqlite/kv-store")
        .then((module) => module.default)
        .catch(() => null);
      const raw = (await storage?.getItem(key).catch(() => null)) ?? null;
      const state = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
      const projection = state.status === "live" ? Option.getOrUndefined(state.data) : undefined;
      const history = dispatcherPreambleHistory(target, projection);
      const threadKey = scopedThreadKey(target.environmentId, target.threadId);
      const queued =
        options.includeOutbox === false
          ? []
          : (appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[threadKey] ??
            []);
      const before = options.beforeMessageId
        ? queued.findIndex(({ messageId }) => messageId === options.beforeMessageId)
        : queued.length;
      const dispatching = appAtomRegistry.get(dispatchingQueuedMessageIdsAtom);
      const acknowledged = appAtomRegistry
        .get(acknowledgedThreadMessagesAtom)
        .filter(
          (row) =>
            scopedThreadKey(row.environmentId, row.threadId) === threadKey &&
            (row.sequence === undefined || !projection || state.sequence < row.sequence),
        );
      const active = queued.slice(0, Math.max(0, before)).filter((row) => {
        const status = queuedThreadDeliveryStatus(row);
        return (
          status !== "rejected" &&
          (row.issuance?.state === "unissued" ||
            status === "accepted" ||
            dispatching[row.messageId])
        );
      });
      for (const row of [...acknowledged, ...active]) {
        if (
          !row.fromOrchestrator ||
          history.invalidMessageIds.has(row.messageId) ||
          getComposerDraftSnapshot(queuedOrchestratorDraft(row).key).lastOrchestratorRecoveryId ===
            row.messageId
        )
          continue;
        const request = cadenceRequest(row.messageId, row.text, false);
        if (request) history.requests.push(request);
      }
      const decision = resolvePreambleCadence({
        requests: history.requests,
        history: projection ? (state.history.hasMoreHistory ? "paged" : "complete") : "unavailable",
        anchor: raw === null ? null : Option.getOrNull(decodeAnchor(raw)),
        invalidRequestIds: history.invalidRequestIds,
      });
      const encoded = decision.anchor ? JSON.stringify(decision.anchor) : null;
      // Storage loss can shave off continuity evidence, so the next decision can refresh in full.
      if (storage && encoded !== raw) {
        await (encoded === null ? storage.removeItem(key) : storage.setItem(key, encoded)).catch(
          () => {},
        );
      }
      return decision.preamble;
    })
    .finally(() => {
      if (pendingReads.get(key) === result) pendingReads.delete(key);
    });
  pendingReads.set(key, result);
  return result;
}

/** Recheck an unissued short before it becomes an immutable prepared request. */
export async function revalidateDispatcherPreamble(
  target: ScopedThreadRef & {
    readonly messageId: MessageId;
    readonly text: string;
  },
): Promise<string> {
  if (classifyOrchestratorPreamble(target.text) !== "short") return target.text;
  if ((await nextDispatcherPreamble(target, { beforeMessageId: target.messageId })) === "short") {
    return target.text;
  }
  const request = readOrchestratorRequest(target.text);
  return request
    ? orchestratorRequest(
        request.text,
        request.id,
        undefined,
        recoverOrchestratorAnswerReply(target.text),
      )
    : target.text;
}
