import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ownedDirectory,
  readPrivateJson,
  replacePrivateJson,
} from "@t3tools/shared/jones/privateJournal";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const maxRuns = 8;
const maxSteps = 512;
const maxBytes = 2 * 1024 * 1024;
const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Step = Schema.Struct({
  owner: Schema.Literals(["upstream", "jones"]),
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  preview: Schema.Boolean,
  predictedMs: nonnegative,
  source: Schema.Literals(["local-id", "local-class", "large-laptop", "bootstrap", "unclassified"]),
  confidence: Schema.Literals(["unknown", "low", "medium"]),
  samples: nonnegative,
  outcome: Schema.Literals(["planned", "success", "failed", "rolled-back", "not-run"]),
  actualMs: Schema.NullOr(nonnegative),
  errorMs: Schema.NullOr(Schema.Int),
});
type Step = typeof Step.Type;
const Run = Schema.Struct({
  transactionId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  startedAtMs: nonnegative,
  databaseSize: Schema.Literals(["new", "small", "medium", "large", "unknown"]),
  outcome: Schema.Literals(["planned", "success", "failed"]),
  predictedMs: nonnegative,
  actualMs: Schema.NullOr(nonnegative),
  steps: Schema.Array(Step).check(Schema.isMaxLength(maxSteps)),
});
type Run = typeof Run.Type;
const History = Schema.Struct({
  schema: Schema.Literal(1),
  runs: Schema.Array(Run).check(Schema.isMaxLength(maxRuns)),
});
const decodeHistory = Schema.decodeUnknownOption(History, { onExcessProperty: "error" });

interface Plan {
  readonly pendingUpstream: readonly number[];
  readonly pendingJones: readonly number[];
  readonly previewRepairs: readonly number[];
}

// Only pool work with matching access patterns. In particular, the two run
// indexes use JSON predicates over the same table. Never pool arbitrary DDL.
function comparableClass(owner: Step["owner"], id: number) {
  if (owner === "upstream" && (id === 127 || id === 128)) return "run-json-index";
  if (owner === "jones" && (id === 193 || id === 194)) return "linked-send-table";
  return undefined;
}

export function predictMigrations(
  plan: Plan,
  databaseSize: Run["databaseSize"],
  runs: readonly Run[],
) {
  const prior = runs
    .filter((run) => databaseSize !== "unknown" && run.databaseSize === databaseSize)
    .flatMap((run) => run.steps)
    .filter((step) => step.outcome === "success" && step.actualMs !== null);
  function predict(owner: Step["owner"], id: number, preview: boolean): Step {
    const base = { owner, id, preview, outcome: "planned", actualMs: null, errorMs: null } as const;
    const candidates = prior.filter((row) => row.owner === owner && row.preview === preview);
    const exact = candidates.filter((row) => row.id === id);
    const group = comparableClass(owner, id);
    const times = (
      exact.length > 0
        ? exact
        : candidates.filter(
            (row) => group !== undefined && comparableClass(owner, row.id) === group,
          )
    )
      .map((row) => row.actualMs!)
      .sort((a, b) => a - b);
    if (times.length > 0) {
      const middle = Math.floor(times.length / 2);
      const predictedMs = Math.round(
        (times[middle]! + times[Math.floor((times.length - 1) / 2)]!) / 2,
      );
      return {
        ...base,
        predictedMs,
        samples: times.length,
        source: exact.length > 0 ? "local-id" : "local-class",
        confidence: exact.length >= 3 ? "medium" : "low",
      };
    }
    // Observed on a large Laptop database. These scans do not model a
    // bootstrap or a Jones migration with the same number.
    if (owner === "upstream" && databaseSize === "large" && (id === 133 || id === 134)) {
      return {
        ...base,
        predictedMs: id === 133 ? 149_000 : 49_000,
        source: "large-laptop",
        confidence: "low",
        samples: 0,
      };
    }
    // The migration template benchmark is ~0.5s for >200 fresh steps. An unclassified upgrade
    // has no forecast: 1_000 only fills the stored field, and forecastMs reports it as unknown.
    return {
      ...base,
      predictedMs: databaseSize === "new" ? 2 : 1_000,
      source: databaseSize === "new" ? "bootstrap" : "unclassified",
      confidence: "unknown",
      samples: 0,
    };
  }
  const steps = [
    ...plan.previewRepairs.map((id) => predict("upstream", id, true)),
    ...plan.pendingUpstream.map((id) => predict("upstream", id, false)),
    ...plan.pendingJones.map((id) => predict("jones", id, false)),
  ];
  return { steps };
}

/** Null when any step is unclassified: one such step can outlast every known one together. */
export function forecastMs(steps: readonly Step[]): number | null {
  return steps.some((step) => step.source === "unclassified")
    ? null
    : steps.reduce((total, step) => total + step.predictedMs, 0);
}

/**
 * A run as shown to the owner. The file keeps numeric placeholders because released builds
 * reject a null there, and would then neither show nor extend this history after a rollback.
 */
export function reportRun(run: Run) {
  return {
    ...run,
    predictedMs: forecastMs(run.steps),
    steps: run.steps.map((step) =>
      step.source === "unclassified" ? { ...step, predictedMs: null, errorMs: null } : step,
    ),
  };
}

interface Observer {
  readonly measure: <A, E, R>(
    owner: Step["owner"],
    id: number,
    work: Effect.Effect<A, E, R>,
    executed?: (result: A) => boolean,
  ) => Effect.Effect<A, E, R>;
  readonly batch: <A, E, R>(
    owner: Step["owner"],
    work: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly finish: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;
}

// Scoped to a single run so the guarded Jones manifest stays a direct,
// single-argument loader call, including during nested transaction admission.
export const CurrentObserver = Context.Reference<Observer | undefined>(
  "t3/jones/updates/MigrationTiming/CurrentObserver",
  { defaultValue: () => undefined },
);

export class MigrationTiming extends Context.Service<
  MigrationTiming,
  {
    readonly read: Effect.Effect<typeof History.Type | null>;
    readonly begin: (plan: Plan) => Effect.Effect<Observer | undefined>;
  }
>()("t3/jones/updates/migrationTiming") {}

export const layer = (home: string, dbPath?: string) =>
  Layer.effect(
    MigrationTiming,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(home, "runtime");
      const file = path.join(directory, "jones-migration-timing.json");
      const read = Effect.tryPromise({
        try: async () => {
          const data = await readPrivateJson(file, maxBytes);
          if (data === null) return { schema: 1, runs: [] } as const;
          return Option.getOrNull(decodeHistory(data));
        },
        catch: () => "unavailable" as const,
      }).pipe(Effect.orElseSucceed(() => null));

      const begin = Effect.fn("MigrationTiming.begin")(function* (plan: Plan) {
        const count =
          plan.pendingUpstream.length + plan.pendingJones.length + plan.previewRepairs.length;
        if (!dbPath || count === 0 || count > maxSteps) return undefined;
        const history = yield* read;
        // Leave unreadable or newer history untouched. Collection must never block startup.
        if (history === null) return undefined;
        const previous = history.runs.slice(0, maxRuns - 1);
        const bytes = yield* fs.stat(dbPath).pipe(
          Effect.map((stat) => Number(stat.size)),
          Effect.orElseSucceed(() => null),
        );
        const databaseSize: Run["databaseSize"] =
          bytes === null
            ? "unknown"
            : plan.pendingUpstream[0] === 1 && bytes < 1024 * 1024
              ? "new"
              : bytes < 16 * 1024 ** 2
                ? "small"
                : bytes < 1024 ** 3
                  ? "medium"
                  : "large";
        const startedAtMs = yield* Clock.currentTimeMillis;
        // Associate an advisory only with the exact native attempt. No descriptor
        // contents or paths are retained, and this hint grants no startup authority.
        const descriptor = (yield* HostProcess.Environment).T3CODE_JONES_TRIAL_DESCRIPTOR;
        const transactionId = descriptor ? path.basename(path.dirname(descriptor)) : "";
        const nativeTrial =
          /^[a-f0-9]{64}$/.test(transactionId) &&
          descriptor ===
            path.join(
              directory,
              "jones-updates",
              "transactions",
              transactionId,
              "trial-descriptor.json",
            );
        const { steps } = predictMigrations(plan, databaseSize, history.runs);
        const predictedMs = steps.reduce((total, step) => total + step.predictedMs, 0);
        const save = (outcome: Run["outcome"], actualMs: number | null) =>
          Effect.tryPromise({
            try: async () => {
              const current: Run = {
                ...(nativeTrial ? { transactionId } : {}),
                startedAtMs,
                databaseSize,
                predictedMs,
                actualMs,
                outcome,
                steps,
              };
              await ownedDirectory(directory, false);
              await replacePrivateJson(file, { schema: 1, runs: [current, ...previous] }, maxBytes);
            },
            catch: () => "unavailable" as const,
          }).pipe(Effect.ignore);

        // Publish the entire forecast before the first write. A killed process
        // leaves a plan with no assumed successes or invented elapsed times.
        yield* save("planned", null);
        const start = yield* Clock.currentTimeNanos;
        // The loader executes serially. Observe its exits on the owning fiber,
        // without an extra transaction, fork, or filesystem I/O inside the batch.
        const measure: Observer["measure"] = Effect.fnUntraced(function* <A, E, R>(
          owner: Step["owner"],
          id: number,
          work: Effect.Effect<A, E, R>,
          executed?: (result: A) => boolean,
        ) {
          const before = yield* Clock.currentTimeNanos;
          return yield* work.pipe(
            Effect.onExit((exit) =>
              Clock.currentTimeNanos.pipe(
                Effect.flatMap((after) => {
                  if (Exit.isSuccess(exit) && executed && !executed(exit.value)) return Effect.void;
                  const index = steps.findIndex((row) => row.owner === owner && row.id === id);
                  const row = steps[index];
                  if (!row) return Effect.void;
                  const actualMs = Math.max(0, Math.round(Number(after - before) / 1e6));
                  steps[index] = {
                    ...row,
                    actualMs,
                    errorMs: actualMs - row.predictedMs,
                    outcome: Exit.isSuccess(exit) ? "success" : "failed",
                  };
                  // Keep independently committed, expensive work visible if a later
                  // step is killed. Never flush provisional preview or Jones results.
                  return owner === "upstream" &&
                    !row.preview &&
                    actualMs >= 1_000 &&
                    Exit.isSuccess(exit)
                    ? save("planned", null)
                    : Effect.void;
                }),
              ),
            ),
          );
        });
        const batch: Observer["batch"] = (owner, work) =>
          work.pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                for (const [index, row] of steps.entries()) {
                  if (row.owner === owner && row.outcome === "success")
                    steps[index] = { ...row, outcome: "rolled-back" };
                }
              }),
            ),
          );
        const finish: Observer["finish"] = (exit) =>
          Clock.currentTimeNanos.pipe(
            Effect.flatMap((end) => {
              for (const [index, row] of steps.entries()) {
                if (row.outcome === "planned") steps[index] = { ...row, outcome: "not-run" };
              }
              return save(
                Exit.isSuccess(exit) ? "success" : "failed",
                Math.max(0, Math.round(Number(end - start) / 1e6)),
              );
            }),
          );
        return { measure, batch, finish };
      });
      return MigrationTiming.of({ read, begin });
    }),
  );

export const observe = Effect.fn("MigrationTiming.observe")(function* <A, E, R>(
  plan: Plan,
  work: Effect.Effect<A, E, R>,
) {
  const service = yield* Effect.serviceOption(MigrationTiming);
  if (Option.isNone(service)) return yield* work;
  const observer = yield* service.value.begin(plan);
  if (!observer) return yield* work;
  return yield* work.pipe(
    Effect.provideService(CurrentObserver, observer),
    Effect.onExit((exit) => observer.finish(exit)),
  );
});
