// oxlint-disable effecttsgo/node-builtin-import -- Synthetic qualification observer; cadence uses the same timer as the candidate sampler.
import * as NodeTimersPromises from "node:timers/promises";
import type { ProcessResourceSample } from "./resourceSamples.ts";

export interface ObserverRow {
  readonly at: number;
  readonly finishedAt: number;
  readonly phase: string;
}

/**
 * Sampler duty per measured phase. Equal duty in candidate and baseline is the
 * symmetry check: the candidate's periodic process sampler competes with the
 * serving thread, so a baseline without it is not a like-for-like comparison.
 */
export function observerDuty(rows: readonly ObserverRow[], include = /^steady-/) {
  const phases = new Map<
    string,
    { samples: number; busyMs: number; first: number; last: number }
  >();
  for (const row of rows) {
    if (!include.test(row.phase)) continue;
    const phase = phases.get(row.phase) ?? {
      samples: 0,
      busyMs: 0,
      first: row.at,
      last: row.finishedAt,
    };
    phase.samples++;
    phase.busyMs += row.finishedAt - row.at;
    phase.first = Math.min(phase.first, row.at);
    phase.last = Math.max(phase.last, row.finishedAt);
    phases.set(row.phase, phase);
  }
  return [...phases].map(([phase, value]) => {
    const spanMs = value.last - value.first;
    return {
      phase,
      samples: value.samples,
      busyMs: value.busyMs,
      spanMs,
      duty: spanMs > 0 ? value.busyMs / spanMs : null,
    };
  });
}

type Sample = (pids: readonly number[]) => Promise<ProcessResourceSample>;

/**
 * The baseline's copy of the candidate's periodic sampler: sample, then wait
 * the same gap, until stopped. The candidate parent reads N+1 processes per
 * tick; the baseline has only itself, so `reads` repeats that read per tick.
 */
export function startPeriodicObserver(options: {
  readonly sample: Sample;
  readonly pids: readonly number[];
  readonly reads?: number;
  readonly gapMs: number;
  readonly phase: () => string;
  readonly now?: () => number;
}) {
  const now = options.now ?? (() => performance.now());
  const rows: (ObserverRow & { readonly status: ProcessResourceSample["status"] | "threw" })[] = [];
  const controller = new AbortController();
  const loop = (async () => {
    while (!controller.signal.aborted) {
      const at = now(),
        phase = options.phase();
      let status: ProcessResourceSample["status"] | "threw" = "complete";
      for (let read = 0; read < (options.reads ?? 1); read++) {
        try {
          const sampled = (await options.sample(options.pids)).status;
          if (status === "complete") status = sampled;
        } catch {
          status = "threw";
        }
      }
      rows.push({ at, finishedAt: now(), phase, status });
      await NodeTimersPromises.setTimeout(options.gapMs, undefined, {
        signal: controller.signal,
      }).catch(() => {});
    }
  })();
  return {
    rows,
    stop: async () => {
      controller.abort();
      await loop;
      return {
        gapMs: options.gapMs,
        readsPerSample: options.reads ?? 1,
        samples: rows.length,
        incomplete: rows.filter((row) => row.status !== "complete").length,
        duty: observerDuty(rows),
      };
    },
  };
}
