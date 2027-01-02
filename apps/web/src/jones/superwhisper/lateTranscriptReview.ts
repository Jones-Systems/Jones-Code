import {
  SuperwhisperDeliveryPayloadSchema,
  type SuperwhisperDeliveryPayload,
} from "@t3tools/contracts/jones/superwhisper";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import { markCaptureSentByHand } from "./captureRecords";
import { resolveSuperwhisperTargetKey, useSuperwhisperStore } from "./superwhisperStore";

/** A recording whose own message is gone, waiting for its owner to say where the words go. */
export interface LateTranscript {
  /** Its target is the composer that shows the review. */
  readonly delivery: SuperwhisperDeliveryPayload;
  /** Sends the server certainly refused. Each later try needs a message id of its own. */
  readonly refusedSends: number;
}

const STORAGE_KEY = "jones.superwhisper.lateTranscripts.v1";
const isDelivery = Schema.is(SuperwhisperDeliveryPayloadSchema);

function isLateTranscript(value: unknown): value is LateTranscript {
  if (typeof value !== "object" || value === null) return false;
  const { delivery, refusedSends } = value as Record<string, unknown>;
  return isDelivery(delivery) && typeof refusedSends === "number";
}

function readPersisted(): ReadonlyArray<LateTranscript> {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null");
    return Array.isArray(stored) ? stored.filter(isLateTranscript) : [];
  } catch {
    return [];
  }
}

export const useLateTranscripts = create<{ readonly entries: ReadonlyArray<LateTranscript> }>(
  () => ({ entries: readPersisted() }),
);

/** Reads storage again, as a reload or a change in another window does. */
export function rehydrateLateTranscripts() {
  useLateTranscripts.setState({ entries: readPersisted() });
}

globalThis.window?.addEventListener?.("storage", ({ key }) => {
  if (key === STORAGE_KEY) rehydrateLateTranscripts();
});

/** False when a reload would lose the change. */
function write(entries: ReadonlyArray<LateTranscript>): boolean {
  useLateTranscripts.setState({ entries });
  try {
    if (entries.length === 0) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(entries));
    return true;
  } catch {
    // Without storage the words last until this window reloads.
    return false;
  }
}

const without = (deliveryId: string) =>
  useLateTranscripts
    .getState()
    .entries.filter(({ delivery }) => delivery.deliveryId !== deliveryId);

export function holdLateTranscript(
  delivery: SuperwhisperDeliveryPayload,
  target: ComposerThreadTarget,
): boolean {
  // Word timings and the raw text only serve questions.
  const { timeline: _timeline, ...kept } = delivery;
  return write([
    ...without(delivery.deliveryId),
    {
      delivery: {
        ...kept,
        rawText: "",
        target:
          typeof target === "string"
            ? { kind: "draft", draftId: target }
            : { kind: "thread", ...target },
      },
      refusedSends: 0,
    },
  ]);
}

export function removeLateTranscript(deliveryId: string) {
  write(without(deliveryId));
}

export function countRefusedLateTranscript(deliveryId: string) {
  write(
    useLateTranscripts
      .getState()
      .entries.map((entry) =>
        entry.delivery.deliveryId === deliveryId
          ? { ...entry, refusedSends: entry.refusedSends + 1 }
          : entry,
      ),
  );
}

// A capture can outlive the message it was started for before the desktop has named it.
const startsSentByHand = new Set<symbol>();

/** The owner sent this composer's message, so a recording still under way no longer belongs here. */
export function noteComposerSentByHand(target: ComposerThreadTarget) {
  const key = resolveSuperwhisperTargetKey(
    typeof target === "string" ? { kind: "draft", draftId: target } : { kind: "thread", ...target },
  );
  const { armIdByTargetKey, pendingByTarget } = useSuperwhisperStore.getState();
  const armId = armIdByTargetKey[key];
  if (armId !== undefined) markCaptureSentByHand(armId);
  const pending = pendingByTarget[key];
  if (pending?.phase === "starting") startsSentByHand.add(pending.id);
}

/** Carries a send made while the capture was starting over to the capture itself. */
export function bindHandSendToCapture(start: symbol, armId: string) {
  if (startsSentByHand.delete(start)) markCaptureSentByHand(armId);
}

/** A start that ended without a capture to carry its send over to. */
export function forgetHandSendOfStart(start: symbol) {
  startsSentByHand.delete(start);
}

export function countHandSendsOfStartsForTests(): number {
  return startsSentByHand.size;
}
