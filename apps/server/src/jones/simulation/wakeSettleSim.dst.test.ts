/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Gate receipts read the harness source and print JSON for the invoking run.
import * as NodeConsole from "node:console";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChangedThreads } from "../threadResultDependencies/ChangeTracking.ts";

import { makeHistoryWorkers, seedBatches } from "./historyWorkers.testkit.ts";
import { makeDatabase, runHistory, type Invariant } from "./wakeSettleSim.testkit.ts";

type StoreModule = typeof import("../threadResultDependencies/DependencyStore.ts");
type Store = ReturnType<StoreModule["makeDependencyStore"]>;
type Notification = (typeof import("../threadResultDependencies/Wake.ts"))["notification"];
type Blocker = Effect.Success<
  ReturnType<(typeof import("../threadMonitor/guardedSettle.ts"))["readMonitorSettlementBlocker"]>
>;
type MakeCommit = (typeof import("../threadResultDependencies/Transactions.ts"))["makeCommit"];
type AcceptEvents =
  (typeof import("../threadResultDependencies/TransactionHooks.ts"))["acceptEvents"];

/** A small break in one real module. Each hook is read when that module is used. */
interface Fault {
  readonly store?: (store: Store, sql: SqlClient.SqlClient) => Partial<Store>;
  readonly notification?: (actual: Notification) => Notification;
  readonly blocker?: (blocker: Blocker) => Blocker;
  readonly commit?: (actual: MakeCommit) => MakeCommit;
  readonly acceptEvents?: (actual: AcceptEvents) => AcceptEvents;
  readonly wakeEligible?: () => boolean;
}
const planted = vi.hoisted(() => ({ fault: undefined as Fault | undefined }));

vi.mock("../threadResultDependencies/DependencyStore.ts", async (importOriginal) => {
  const actual = await importOriginal<StoreModule>();
  const makeDependencyStore: StoreModule["makeDependencyStore"] = (sql, tables, establish) => {
    const store = actual.makeDependencyStore(sql, tables, establish);
    const fault = planted.fault?.store;
    return fault === undefined ? store : { ...store, ...fault(store, sql) };
  };
  return { ...actual, makeDependencyStore };
});
vi.mock("../threadResultDependencies/Wake.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../threadResultDependencies/Wake.ts")>();
  const notification: Notification = (dependency) =>
    (planted.fault?.notification?.(actual.notification) ?? actual.notification)(dependency);
  return { ...actual, notification };
});
vi.mock("../threadMonitor/guardedSettle.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../threadMonitor/guardedSettle.ts")>();
  // A fault may turn a blocker into null, so absence of a fault is tested explicitly.
  const read: typeof actual.readMonitorSettlementBlocker = (...args) =>
    Effect.map(actual.readMonitorSettlementBlocker(...args), (blocker) =>
      planted.fault?.blocker === undefined ? blocker : planted.fault.blocker(blocker),
    );
  return { ...actual, readMonitorSettlementBlocker: read };
});
vi.mock("../threadResultDependencies/Transactions.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../threadResultDependencies/Transactions.ts")>();
  const makeCommit: MakeCommit = (...args) =>
    (planted.fault?.commit?.(actual.makeCommit) ?? actual.makeCommit)(...args);
  return { ...actual, makeCommit };
});
vi.mock("../threadResultDependencies/TransactionHooks.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../threadResultDependencies/TransactionHooks.ts")>();
  const acceptEvents: AcceptEvents = (...args) =>
    (planted.fault?.acceptEvents?.(actual.acceptEvents) ?? actual.acceptEvents)(...args);
  return { ...actual, acceptEvents };
});
vi.mock("../threadResultDependencies/WakeObligations.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../threadResultDependencies/WakeObligations.ts")>();
  const wakeEligible: typeof actual.wakeEligible = (dependency) =>
    planted.fault?.wakeEligible?.() ?? actual.wakeEligible(dependency);
  return { ...actual, wakeEligible };
});

/**
 * Planted protocol faults: each is a small break in the real code, and the simulation must fail
 * with the invariant the fault is filed under.
 */
const FAULTS: ReadonlyArray<{ invariant: Invariant; name: string; fault: Fault }> = [
  {
    invariant: "durability",
    name: "startup pruning ignores the retention window",
    fault: {
      store: (_store, sql) => ({
        prune: Effect.orDie(
          sql`DELETE FROM jones_thread_result_dependencies WHERE state IN ('released', 'delivered')`,
        ),
      }),
    },
  },
  {
    invariant: "at-most-once",
    name: "a second wake for a delivered dependency is accepted",
    fault: {
      store: (store) => ({
        admitWake: (input) =>
          Effect.flatMap(store.get(input.dependencyId), (current) =>
            current?.state === "delivered" ? Effect.undefined : store.admitWake(input),
          ),
      }),
    },
  },
  {
    invariant: "wake-binding",
    name: "a wake loses its result",
    fault: { notification: (actual) => (dependency) => actual({ ...dependency, result: null }) },
  },
  {
    invariant: "settle-safety",
    name: "the monitor guard ignores result duties",
    fault: { blocker: (blocker) => (blocker === "dependency" ? null : blocker) },
  },
  {
    invariant: "settle-safety",
    name: "the settle commit does not recheck result duties",
    fault: {
      blocker: (blocker) => blocker,
      acceptEvents: (actual) => (store, events, command, lifecycle) =>
        actual(
          { ...store, duties: () => Effect.succeed({ outgoing: 0, owed: 0 }) },
          events,
          command,
          lifecycle,
        ),
    },
  },
  {
    invariant: "outbox",
    name: "a change is published inside its transaction",
    fault: {
      commit: () => (sql, store, changes) => (effect) =>
        Effect.suspend(() => {
          const threads = new Set<ThreadId>();
          return sql.withTransaction(
            Effect.gen(function* () {
              const result = yield* Effect.provideService(effect, ChangedThreads, threads);
              yield* changes.publish({ sequence: yield* store.sequence, threadIds: [...threads] });
              return result;
            }),
          );
        }),
    },
  },
  {
    invariant: "convergence",
    name: "a resolved result never becomes eligible to wake",
    fault: { wakeEligible: () => false },
  },
];

const HISTORIES = 1_000;
/** Sweeps run on this thread and worker threads; planted faults only here, under the mocks. */
const workers = makeHistoryWorkers(
  "wakeSettle",
  { makeDatabase, runHistory },
  Math.max(1, Math.min(12, NodeOS.availableParallelism())),
);
let faultDatabase: Effect.Success<typeof makeDatabase>;
beforeAll(() =>
  Effect.gen(function* () {
    faultDatabase = yield* makeDatabase;
  }),
);
afterAll(() => workers.close());
const inCi = (process.env.CI ?? "") !== "" && process.env.CI !== "false" && process.env.CI !== "0";
/**
 * G3's budget is 30 seconds on a developer machine. GitHub's Linux runners are several times
 * slower on this kind of run (DST-3 took 5.9 s on the Mac mini and 27.6 s in CI), so CI checks a
 * wider ceiling that still catches a runaway history.
 */
const BUDGET_MS = inCi ? 150_000 : 30_000;
const SWEEP_TIMEOUT_MS = 300_000;
const CORE_LINE_LIMIT = 700;
const SIMULATION = import.meta.dirname;

/** Gate measurements are printed as JSON lines; `--silent=false` shows them on a passing run. */
const receipt = (fields: Record<string, unknown>) =>
  // oxlint-disable-next-line effecttsgo/global-console -- Raw JSON receipts must reach the invoking run, not Effect's TestConsole.
  NodeConsole.log(JSON.stringify({ suite: "W12 DST-2", ...fields }));

/** Fault families every 1,000-seed run must exercise. */
const EXERCISED = [
  "sends",
  "resends",
  "answers",
  "repeatedAnswers",
  "releases",
  "runAcks",
  "lateRunAcks",
  "wakeDispatches",
  "refusedDispatches",
  "lateWakes",
  "secondSuccess",
  "secondFailure",
  "stoppedWakes",
  "lostAcks",
  "slowAcks",
  "latePublications",
  "repeatedPublications",
  "lostPublications",
  "restarts",
  "settlesBlocked",
  "settleGaps",
  "settlesRefusedAtCommit",
  "settles",
];

/**
 * W12 gates. G1: every history upholds the six invariants, and each invariant catches a planted
 * fault. G2: the harness stays within 700 lines. G3: 1,000 fixed seeds finish inside 30 seconds
 * (a wider ceiling on CI runners, above).
 * G4: one seed slice gives identical digests on 20 runs.
 */
describe("result wake and guarded settle deterministic simulation (W12 DST-2)", () => {
  it("G2: the simulation core stays within 700 lines", () => {
    const core = NodeFS.readdirSync(SIMULATION).filter((name) =>
      /^wakeSettleSim\.(?!.*\.test\.ts$).*\.ts$/.test(name),
    );
    const lines = core.map(
      (name) =>
        NodeFS.readFileSync(NodePath.join(SIMULATION, name), "utf8").trimEnd().split("\n").length,
    );
    const total = lines.reduce((sum, count) => sum + count, 0);
    receipt({ gate: "G2", core, lines: total, limit: CORE_LINE_LIMIT });
    assert.isAbove(total, 0);
    assert.isAtMost(total, CORE_LINE_LIMIT);
  });

  it.effect(
    "G1/G3: 1,000 fixed-seed histories uphold every invariant inside 30 seconds",
    () =>
      Effect.gen(function* () {
        const totals: Record<string, number> = {};
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Gate G3 is a wall-time budget for this exact run, so the run is timed for real.
        const started = performance.now();
        // A violation fails here with its seed, step, invariant and whole trace: the lowest
        // failing seed's, as one thread running the seeds in order would report.
        const histories = (yield* workers.run(seedBatches(HISTORIES, 20))).flat();
        for (const { counts } of histories)
          for (const [name, count] of Object.entries(counts))
            totals[name] = (totals[name] ?? 0) + count;
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Gate G3 is a wall-time budget for this exact run, so the run is timed for real.
        const elapsedMs = Math.round(performance.now() - started);
        const { threads } = workers;
        receipt({
          gate: "G1+G3",
          histories: HISTORIES,
          threads,
          elapsedMs,
          budgetMs: BUDGET_MS,
          ...totals,
        });
        assert.deepStrictEqual(
          histories.map(({ seed }) => seed),
          Array.from({ length: HISTORIES }, (_, seed) => seed),
        );
        assert.isBelow(elapsedMs, BUDGET_MS);
        assert.strictEqual(totals.invariantChecks, totals.steps! + HISTORIES);
        for (const family of EXERCISED) assert.isAbove(totals[family] ?? 0, 0, family);
      }),
    SWEEP_TIMEOUT_MS,
  );

  it.effect.each(FAULTS)("G1: a planted $invariant fault fails the simulation: $name", (planting) =>
    Effect.gen(function* () {
      const database = faultDatabase;
      planted.fault = planting.fault;
      yield* Effect.addFinalizer(() => Effect.sync(() => (planted.fault = undefined)));
      for (let seed = 0; seed < 40; seed++) {
        const result = yield* Effect.result(runHistory(database, seed));
        if (result._tag === "Success") continue;
        const { invariant: caught, step, detail } = result.failure;
        receipt({ gate: "G1", planted: planting.invariant, caught, seed, step, detail });
        return assert.strictEqual(caught, planting.invariant);
      }
      assert.fail(`The planted ${planting.invariant} fault survived 40 histories.`);
    }),
  );

  it.effect(
    "G4: twenty runs of one seed slice produce byte-identical digests",
    () =>
      Effect.gen(function* () {
        const seeds = Array.from({ length: 12 }, (_, seed) => seed);
        // Even runs reuse a thread's long-lived database, which earlier histories dirtied. Odd runs
        // use a new database and the reverse order. The runs spread over threads, so no history
        // can lean on another, on its database or on its thread.
        const order = (run: number) => (run % 2 === 0 ? seeds : seeds.toReversed());
        const batches = Array.from({ length: 20 }, (_, run) => ({
          seeds: order(run),
          fresh: run % 2 === 1,
        }));
        const runs = (yield* workers.run(batches)).map((histories, run) => {
          assert.deepStrictEqual(
            histories.map(({ seed }) => seed),
            order(run),
          );
          const digests = new Map(histories.map(({ seed, digest }) => [seed, digest]));
          return seeds.map((seed) => digests.get(seed)).join("\n");
        });
        const [first] = runs;
        const sliceDigest = NodeCrypto.createHash("sha256").update(first!).digest("hex");
        const distinctRuns = new Set(runs).size;
        const { threads } = workers;
        receipt({
          gate: "G4",
          runs: runs.length,
          threads,
          seeds: "0-11",
          distinctRuns,
          sliceDigest,
        });
        assert.strictEqual(distinctRuns, 1);
        assert.strictEqual(new Set(first!.split("\n")).size, seeds.length);
      }),
    SWEEP_TIMEOUT_MS,
  );
});
