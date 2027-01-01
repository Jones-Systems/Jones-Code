import {
  SuperwhisperTargetSchema,
  type SuperwhisperArmStatus,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import * as Schema from "effect/Schema";

/**
 * How far a capture got: no transcript yet, its text is in the draft, its text left the draft to be
 * sent, or nothing but the desktop's receipt is missing.
 */
export type CaptureStep = "waiting" | "drafted" | "sending" | "handled";

export interface CaptureInsertedRange {
  readonly start: number;
  readonly end: number;
}

export interface CaptureRecord {
  readonly target: SuperwhisperTarget;
  readonly deliveryId: string | null;
  readonly step: CaptureStep;
  readonly insertedRange?: CaptureInsertedRange;
  /** The message this was recorded for left the composer without it. */
  readonly sentByHand?: boolean;
}

type CaptureRecords = Readonly<Record<string, CaptureRecord>>;
type DeliveryRef = Pick<SuperwhisperDeliveryPayload, "armId" | "deliveryId" | "target">;

const STORAGE_KEY = "jones.superwhisper.captures.v1";
const MAX_RECORDS = 64;
const isTarget = Schema.is(SuperwhisperTargetSchema);
const steps: ReadonlySet<unknown> = new Set<CaptureStep>([
  "waiting",
  "drafted",
  "sending",
  "handled",
]);

function isInsertedRange(value: unknown): value is CaptureInsertedRange {
  if (typeof value !== "object" || value === null) return false;
  const { start, end } = value as Record<string, unknown>;
  return (
    typeof start === "number" &&
    Number.isInteger(start) &&
    start >= 0 &&
    typeof end === "number" &&
    Number.isInteger(end) &&
    end >= start
  );
}

function isRecord(value: unknown): value is CaptureRecord {
  if (typeof value !== "object" || value === null) return false;
  const { target, deliveryId, step, insertedRange, sentByHand } = value as Record<string, unknown>;
  return (
    isTarget(target) &&
    (deliveryId === null || typeof deliveryId === "string") &&
    steps.has(step) &&
    (insertedRange === undefined || isInsertedRange(insertedRange)) &&
    (sentByHand === undefined || typeof sentByHand === "boolean")
  );
}

/**
 * The captures this app has not finished, by arm id. The desktop forgets its captures when it quits
 * and repeats a delivery after a reload, so only storage can tell what happened before.
 */
export function readCaptureRecords(): CaptureRecords {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null");
    if (typeof stored !== "object" || stored === null) return {};
    return Object.fromEntries(Object.entries(stored).filter(([, record]) => isRecord(record)));
  } catch {
    return {};
  }
}

function write(records: CaptureRecords) {
  try {
    const entries = Object.entries(records).slice(-MAX_RECORDS);
    if (entries.length === 0) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Without storage a restart cannot report the capture, as before.
  }
}

function put(armId: string, { target, ...progress }: CaptureRecord) {
  // A thread's title can quote what was said in it, so no label is stored.
  const { label: _label, ...unlabelled } = target;
  write({ ...readCaptureRecords(), [armId]: { target: unlabelled, ...progress } });
}

export function startCaptureRecord({
  armId,
  target,
}: Pick<SuperwhisperArmStatus, "armId" | "target">) {
  if (!(armId in readCaptureRecords())) put(armId, { target, deliveryId: null, step: "waiting" });
}

export function recordDeliveryStep(
  { armId, deliveryId, target }: DeliveryRef,
  step: CaptureStep,
  options?: { readonly insertedRange?: CaptureInsertedRange },
) {
  const existing = readCaptureRecords()[armId];
  const insertedRange =
    options?.insertedRange ??
    (existing?.deliveryId === deliveryId ? existing.insertedRange : undefined);
  put(armId, {
    target,
    deliveryId,
    step,
    ...(insertedRange ? { insertedRange } : {}),
    ...(existing?.sentByHand ? { sentByHand: true } : {}),
  });
}

// Also covers a window whose storage cannot be written.
const sentByHandArmIds = new Set<string>();

export function markCaptureSentByHand(armId: string) {
  sentByHandArmIds.add(armId);
  const record = readCaptureRecords()[armId];
  if (record) put(armId, { ...record, sentByHand: true });
}

export function captureWasSentByHand(armId: string): boolean {
  return sentByHandArmIds.has(armId) || readCaptureRecords()[armId]?.sentByHand === true;
}

/** How far this same delivery got before, including where its text was placed in the draft. */
export function readDeliveryRecord({ armId, deliveryId }: DeliveryRef): {
  readonly step: CaptureStep;
  readonly insertedRange?: CaptureInsertedRange;
} {
  const record = readCaptureRecords()[armId];
  if (record?.deliveryId !== deliveryId) return { step: "waiting" };
  return record.insertedRange
    ? { step: record.step, insertedRange: record.insertedRange }
    : { step: record.step };
}

export function removeCaptureRecord(armId: string) {
  const { [armId]: removed, ...kept } = readCaptureRecords();
  if (removed) write(kept);
}

export function resetCaptureRecordsForTests() {
  sentByHandArmIds.clear();
  write({});
}
