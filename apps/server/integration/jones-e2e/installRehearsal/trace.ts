// oxlint-disable effecttsgo/global-date -- Wall-clock phase timing is the trace's measurement.
/**
 * Structured Rehearsal Trace: one normalized record per scenario. Phase names and statuses are
 * stable across runs, so a saved trace is a baseline; elapsed times are reported, never compared.
 */

export interface RehearsalPhase {
  readonly phase: string;
  readonly status: "pass" | "fail";
  readonly elapsedMs: number;
  /** The operation or directive this phase acted on, when there is one. */
  readonly operationId?: string;
  readonly detail?: string;
}

export interface RehearsalJournalSummary {
  readonly current: string | null;
  readonly last: string | null;
  readonly revision?: number;
  readonly devices: ReadonlyArray<{
    readonly environmentId: string;
    readonly operations: ReadonlyArray<string>;
  }>;
  readonly dispositions: ReadonlyArray<string>;
}

export interface RehearsalTrace {
  readonly schema: 1;
  readonly scenario: string;
  readonly issue: string;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly phases: ReadonlyArray<RehearsalPhase>;
  readonly journal?: RehearsalJournalSummary;
  readonly firstFailure?: {
    readonly phase: string;
    readonly operationId?: string;
    readonly detail: string;
  };
}

export interface RehearsalRun {
  readonly schema: 1;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly peakRssBytes: number;
  readonly peakScratchBytes: number;
  readonly scenarios: ReadonlyArray<RehearsalTrace>;
}

const message = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).split("\n")[0]!.slice(0, 400);

/** Records phases in order. A failed phase ends the scenario with its first sticking point. */
export class TraceRecorder {
  private readonly started = Date.now();
  private last = this.started;
  private readonly phases: RehearsalPhase[] = [];
  private journal: RehearsalJournalSummary | undefined;
  private failure: RehearsalTrace["firstFailure"];

  readonly scenario: string;
  readonly issue: string;

  constructor(scenario: string, issue: string) {
    this.scenario = scenario;
    this.issue = issue;
  }

  /** Runs one phase; its returned operation ID, when given, is recorded with the phase. */
  async phase<A>(
    name: string,
    work: () => Promise<A>,
    describe?: (value: A) => { readonly operationId?: string; readonly detail?: string },
  ): Promise<A> {
    try {
      const value = await work();
      const now = Date.now();
      this.phases.push({
        phase: name,
        status: "pass",
        elapsedMs: now - this.last,
        ...describe?.(value),
      });
      this.last = now;
      return value;
    } catch (cause) {
      const now = Date.now();
      const operationId = (cause as { operationId?: unknown } | undefined)?.operationId;
      const failed = {
        phase: name,
        detail: message(cause),
        ...(typeof operationId === "string" ? { operationId } : {}),
      };
      this.phases.push({ ...failed, status: "fail", elapsedMs: now - this.last });
      this.last = now;
      this.failure ??= failed;
      throw cause;
    }
  }

  summarize(journal: RehearsalJournalSummary) {
    this.journal = journal;
  }

  finish(error?: unknown): RehearsalTrace {
    if (error !== undefined && this.failure === undefined)
      this.failure = { phase: "setup", detail: message(error) };
    return {
      schema: 1,
      scenario: this.scenario,
      issue: this.issue,
      ok: this.failure === undefined,
      elapsedMs: Date.now() - this.started,
      phases: this.phases,
      ...(this.journal === undefined ? {} : { journal: this.journal }),
      ...(this.failure === undefined ? {} : { firstFailure: this.failure }),
    };
  }
}

/** An operation-scoped failure, so the trace names the exact sticking operation. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class RehearsalStepError extends Error {
  readonly operationId: string | undefined;

  constructor(message: string, operationId?: string) {
    super(message);
    this.operationId = operationId;
    this.name = "RehearsalStepError";
  }
}

/** Collects scenario traces and the run's resource peaks. */
export class RehearsalRunRecorder {
  private readonly started = Date.now();
  private readonly traces: RehearsalTrace[] = [];
  private peakRssBytes = process.resourceUsage().maxRSS * 1024;
  private peakScratchBytes = 0;

  /** Scratch bytes held at one point in a scenario; the run keeps the peak. */
  sample(bytes: number) {
    this.peakScratchBytes = Math.max(this.peakScratchBytes, bytes);
  }

  record(trace: RehearsalTrace) {
    this.peakRssBytes = Math.max(this.peakRssBytes, process.resourceUsage().maxRSS * 1024);
    this.traces.push(trace);
  }

  finish(expected: number): RehearsalRun {
    return {
      schema: 1,
      ok: this.traces.length === expected && this.traces.every((t) => t.ok),
      elapsedMs: Date.now() - this.started,
      peakRssBytes: this.peakRssBytes,
      peakScratchBytes: this.peakScratchBytes,
      scenarios: this.traces,
    };
  }
}

export interface TraceDifference {
  readonly scenario: string;
  readonly kind:
    | "missing-scenario"
    | "new-scenario"
    | "status"
    | "phases"
    | "first-failure"
    | "journal";
  readonly baseline: unknown;
  readonly current: unknown;
}

const phaseShape = (trace: RehearsalTrace) => trace.phases.map((p) => `${p.phase}:${p.status}`);
const journalShape = (trace: RehearsalTrace) =>
  trace.journal === undefined
    ? undefined
    : {
        current: trace.journal.current !== null,
        last: trace.journal.last !== null,
        devices: trace.journal.devices.map((d) => `${d.environmentId}:${d.operations.join(",")}`),
        dispositions: trace.journal.dispositions,
      };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Compares phase transitions, statuses and sticking points against a baseline run. Timing and
 * generated identifiers are excluded; only behavior that should be identical on every run counts.
 */
export function compareRehearsal(
  baseline: RehearsalRun,
  current: RehearsalRun,
): ReadonlyArray<TraceDifference> {
  const differences: TraceDifference[] = [];
  const byName = new Map(current.scenarios.map((trace) => [trace.scenario, trace]));
  const selected = new Set(current.scenarios.map((trace) => trace.scenario));
  for (const before of baseline.scenarios) {
    const after = byName.get(before.scenario);
    if (after === undefined) {
      // A scenario filter is not a regression; a full run that lost a scenario is.
      if (selected.size >= baseline.scenarios.length)
        differences.push({
          scenario: before.scenario,
          kind: "missing-scenario",
          baseline: before.ok,
          current: null,
        });
      continue;
    }
    byName.delete(before.scenario);
    if (before.ok !== after.ok)
      differences.push({
        scenario: before.scenario,
        kind: "status",
        baseline: before.ok,
        current: after.ok,
      });
    if (!same(phaseShape(before), phaseShape(after)))
      differences.push({
        scenario: before.scenario,
        kind: "phases",
        baseline: phaseShape(before),
        current: phaseShape(after),
      });
    const sticking = (t: RehearsalTrace) => t.firstFailure?.phase ?? null;
    if (sticking(before) !== sticking(after))
      differences.push({
        scenario: before.scenario,
        kind: "first-failure",
        baseline: before.firstFailure ?? null,
        current: after.firstFailure ?? null,
      });
    if (!same(journalShape(before), journalShape(after)))
      differences.push({
        scenario: before.scenario,
        kind: "journal",
        baseline: journalShape(before) ?? null,
        current: journalShape(after) ?? null,
      });
  }
  for (const added of byName.values())
    differences.push({
      scenario: added.scenario,
      kind: "new-scenario",
      baseline: null,
      current: added.ok,
    });
  return differences;
}

export function formatRehearsalRun(run: RehearsalRun): string {
  const lines = run.scenarios.map((trace) => {
    const head = `${trace.ok ? "PASS" : "FAIL"} ${trace.scenario} (${trace.issue}) ${trace.elapsedMs} ms`;
    const failure =
      trace.firstFailure === undefined
        ? ""
        : `\n     first failure: ${trace.firstFailure.phase}${
            trace.firstFailure.operationId === undefined
              ? ""
              : ` [${trace.firstFailure.operationId}]`
          }: ${trace.firstFailure.detail}`;
    return `  ${head}${failure}`;
  });
  const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return [
    `Fleet rehearsal: ${run.ok ? "PASS" : "FAIL"} in ${run.elapsedMs} ms, peak RSS ${mib(run.peakRssBytes)}, peak scratch ${mib(run.peakScratchBytes)}`,
    ...lines,
  ].join("\n");
}
