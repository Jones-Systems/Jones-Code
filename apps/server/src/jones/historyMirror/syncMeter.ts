import type { HistoryMirrorSyncReport } from "@t3tools/contracts/jones/historyMirror";

import { enterMainThread } from "../liveness/mainThreadActivity.ts";

/** Main-thread work of a sync, by what it does. `other` is what no step claims. */
const SYNC_STEPS = [
  "decode",
  "searchMap",
  "policy",
  "compare",
  "itemWrites",
  "searchDeletes",
  "searchInserts",
  "commit",
  "reconcile",
  "evict",
  "vacuum",
  "checkpoint",
  "other",
] as const;
export type SyncStep = (typeof SYNC_STEPS)[number];

export type RefetchReason =
  | "missing_thread"
  | "digest_mismatch"
  | "body_evicted"
  /** The source keeps more than this mirror may, so its window can never match. */
  | "over_limits";

const emptySteps = () =>
  Object.fromEntries(SYNC_STEPS.map((step) => [step, 0])) as Record<SyncStep, number>;
const rounded = (ms: number) => Math.round(ms * 10) / 10;

/**
 * Counts one sync. `block` wraps each stretch of synchronous work between two turns of the event
 * loop; `step` names what runs inside it. Time belongs to the innermost step, except that an
 * eviction keeps the deletes it makes.
 */
export class SyncMeter {
  mode = "delta";
  responses = 0;
  responseBytes = 0;
  waitMs = 0;
  delta = 0;
  full = 0;
  unchanged = 0;
  messagesReceived = 0;
  messagesWritten = 0;
  messagesDeleted = 0;
  #sourceSelectMs: number | undefined;
  #sourceExportMs: number | undefined;
  readonly #startedAt = performance.now();
  readonly #steps = emptySteps();
  readonly #reasons = new Map<RefetchReason, number>();
  #blockSteps = emptySteps();
  #current: SyncStep = "other";
  #chargedAt = 0;
  #inBlock = false;
  #longest: { readonly ms: number; readonly step: SyncStep } | undefined;

  #charge() {
    const now = performance.now();
    this.#blockSteps[this.#current] += now - this.#chargedAt;
    this.#chargedAt = now;
  }

  step<A>(step: SyncStep, run: () => A): A {
    const outer = this.#current;
    if (!this.#inBlock || outer === step || outer === "evict") return run();
    this.#charge();
    this.#current = step;
    try {
      return run();
    } finally {
      this.#charge();
      this.#current = outer;
    }
  }

  block<A>(run: () => A): A {
    if (this.#inBlock) return run();
    const leave = enterMainThread("history-mirror");
    const startedAt = performance.now();
    this.#blockSteps = emptySteps();
    this.#current = "other";
    this.#chargedAt = startedAt;
    this.#inBlock = true;
    try {
      return run();
    } finally {
      this.#charge();
      this.#inBlock = false;
      let top: SyncStep = "other";
      for (const step of SYNC_STEPS) {
        this.#steps[step] += this.#blockSteps[step];
        if (this.#blockSteps[step] > this.#blockSteps[top]) top = step;
      }
      const ms = this.#chargedAt - startedAt;
      if (this.#longest === undefined || ms > this.#longest.ms) this.#longest = { ms, step: top };
      leave(`history-mirror: ${top}`);
    }
  }

  /** Time a request took to get its answer, or to end without one. */
  waited(ms: number) {
    this.waitMs += ms;
  }

  /** One accepted answer. */
  answered(bytes: number) {
    this.responses++;
    this.responseBytes += bytes;
  }

  /** The source's own figures; an older source sends none. */
  sourceSpent(timings: { readonly selectMs: number; readonly exportMs: number } | undefined) {
    if (timings === undefined) return;
    this.#sourceSelectMs = (this.#sourceSelectMs ?? 0) + timings.selectMs;
    this.#sourceExportMs = (this.#sourceExportMs ?? 0) + timings.exportMs;
  }

  refetch(reason: RefetchReason) {
    this.#reasons.set(reason, (this.#reasons.get(reason) ?? 0) + 1);
  }

  report(startedAt: string, outcome: string): HistoryMirrorSyncReport {
    return {
      startedAt,
      outcome,
      mode: this.mode,
      durationMs: rounded(performance.now() - this.#startedAt),
      waitMs: rounded(this.waitMs),
      steps: Object.fromEntries(SYNC_STEPS.map((step) => [step, rounded(this.#steps[step])])),
      longestBlockMs: rounded(this.#longest?.ms ?? 0),
      longestBlockStep: this.#longest?.step ?? null,
      responses: this.responses,
      responseBytes: this.responseBytes,
      threads: {
        seen: this.delta + this.full,
        delta: this.delta,
        full: this.full,
        unchanged: this.unchanged,
        refetched: [...this.#reasons.values()].reduce((sum, count) => sum + count, 0),
      },
      refetchReasons: Object.fromEntries(this.#reasons),
      messagesReceived: this.messagesReceived,
      messagesWritten: this.messagesWritten,
      messagesDeleted: this.messagesDeleted,
      ...(this.#sourceSelectMs === undefined
        ? {}
        : { sourceSelectMs: rounded(this.#sourceSelectMs) }),
      ...(this.#sourceExportMs === undefined
        ? {}
        : { sourceExportMs: rounded(this.#sourceExportMs) }),
    };
  }
}
