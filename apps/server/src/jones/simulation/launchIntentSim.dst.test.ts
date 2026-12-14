/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Gate receipts read the harness source and print JSON for the invoking run.
import * as NodeConsole from "node:console";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { makeHistoryWorkers, seedBatches } from "./historyWorkers.testkit.ts";
import { makeDatabase, runHistory, type Invariant } from "./launchIntentSim.testkit.ts";

type IntentStoreModule = typeof import("../remoteDelegation/IntentStore.ts");
type Store = Effect.Success<IntentStoreModule["make"]>;
type Fault = (store: Store, sql: SqlClient.SqlClient) => Partial<Store>;

const planted = vi.hoisted(() => ({ fault: undefined as Fault | undefined }));

// Every server the simulation boots builds its intent store here, so a test can plant a fault.
vi.mock("../remoteDelegation/IntentStore.ts", async (importOriginal) => {
  const actual = await importOriginal<IntentStoreModule>();
  const make = Effect.gen(function* () {
    const store = yield* actual.make;
    const sql = yield* SqlClient.SqlClient;
    return planted.fault === undefined ? store : { ...store, ...planted.fault(store, sql) };
  });
  return { ...actual, make };
});

/**
 * One planted protocol fault per invariant: a small break in the real intent store. The
 * simulation must fail with the invariant the fault is filed under.
 */
const FAULTS: Record<Invariant, Fault> = {
  // A retry under another credential no longer finds the intent its key created.
  "at-most-once": (store) => ({
    findByCallerKey: (parent, _key, request) => store.findByCallerKey(parent, "missed", request),
    prepare: (commandId, request, envelope) => store.prepare(commandId, request, envelope),
  }),
  // The launch claim is reported, but it is not durable when the request leaves.
  "honest-disposition": (store, sql) => ({
    claimLaunch: (intent, readTask) =>
      Effect.tap(store.claimLaunch(intent, readTask), () =>
        Effect.orDie(sql`UPDATE jones_remote_delegation_intents SET launch_started = 0
          WHERE command_id = ${intent.commandId}`),
      ),
  }),
  // A reused key accepts a different request.
  "payload-binding": (store) => ({ find: (commandId) => store.get(commandId) }),
  // Startup pruning ignores the retention window.
  "restart-durability": (_store, sql) => ({
    pruneFinished: () =>
      Effect.orDie(sql`DELETE FROM jones_remote_delegation_intents WHERE status != 'pending'`).pipe(
        Effect.as(0),
      ),
  }),
  // A bound launch is never recorded as settled.
  convergence: () => ({ recorded: () => Effect.void }),
};

const HISTORIES = 1_000;
/** Sweeps run on this thread and worker threads; planted faults only here, under the mocks. */
const workers = makeHistoryWorkers("launchIntent", { makeDatabase, runHistory });
afterAll(() => workers.close());
const BUDGET_MS = 30_000;
const CORE_LINE_LIMIT = 700;
const SIMULATION = import.meta.dirname;

/** Gate measurements are printed as JSON lines; `--silent=false` shows them on a passing run. */
const receipt = (fields: Record<string, unknown>) =>
  // oxlint-disable-next-line effecttsgo/global-console -- Raw JSON receipts must reach the invoking run, not Effect's TestConsole.
  NodeConsole.log(JSON.stringify({ suite: "W12 DST-3", ...fields }));

/** Fault families the harness does not count itself, read from a history's trace. */
const FAMILIES: Record<string, RegExp> = {
  sameRetries: / delegate \S+ v\d session-\d same$/,
  mismatchedRetries: / delegate \S+ v\d session-\d mismatch$/,
  refusedMismatches: / failed invalid_request$/,
  cancels: / cancel \S+ Success$/,
  racingCancels: / race-cancel \S+ Success$/,
  crashesAfterReservation: / crash after reservation$/,
  ownerDecisions: / owner (?:approved|denied) /,
  receiverFences: / receiver closed /,
};
const census = (trace: ReadonlyArray<string>) => {
  const counts: Record<string, number> = {};
  const bump = (family: string) => (counts[family] = (counts[family] ?? 0) + 1);
  const sentAt = new Map<string, number>();
  let newest = 0;
  for (const line of trace) {
    for (const [family, pattern] of Object.entries(FAMILIES)) if (pattern.test(line)) bump(family);
    // The one gap the harness allows: a launch refused outright whose lookup stays unknown.
    if (/ final \S+ \S+ unknown /.test(line)) bump("refusedOutrightUnknown");
    const sent = /^(\S+) net (\d+) \S+ ok$/.exec(line);
    if (sent !== null) sentAt.set(sent[2]!, Number(sent[1]));
    const replied = /^(\S+) net (\d+) replied$/.exec(line);
    if (replied === null) continue;
    const id = Number(replied[2]);
    if (Number(replied[1]) - sentAt.get(replied[2]!)! >= 1_000) bump("delayedReplies");
    // A reply is out of order when a request sent after it was answered first.
    if (id < newest) bump("outOfOrderReplies");
    newest = Math.max(newest, id);
  }
  return counts;
};
const COUNTED = ["preSendFailures", "lostReplies", "restarts", "expired", "remoteLaunches"];
const EXERCISED = [...COUNTED, "delayedReplies", "outOfOrderReplies", ...Object.keys(FAMILIES)];

/**
 * W12 gates. G1: every history upholds the five invariants, and each invariant catches a
 * planted fault. G2: the harness stays within 700 lines. G3: 1,000 fixed seeds finish inside
 * 30 seconds. G4: one seed slice gives identical digests on 20 runs.
 */
describe("launch-intent deterministic simulation (W12 DST-3)", () => {
  it("G2: the simulation core stays within 700 lines", () => {
    // Other simulations share this directory and count their own cores.
    const core = NodeFS.readdirSync(SIMULATION).filter((name) =>
      /^launchIntentSim\.(?!.*\.test\.ts$).*\.ts$/.test(name),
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

  it.effect("G1/G3: 1,000 fixed-seed histories uphold every invariant inside 30 seconds", () =>
    Effect.gen(function* () {
      const totals: Record<string, number> = {};
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Gate G3 is a wall-time budget for this exact run, so the run is timed for real.
      const started = performance.now();
      // A violation fails here with its seed, step, invariant and whole trace: the lowest
      // failing seed's, as one thread running the seeds in order would report.
      const histories = (yield* workers.run(seedBatches(HISTORIES, 50))).flat();
      for (const { counts, trace } of histories)
        for (const [name, count] of Object.entries({ ...counts, ...census(trace) }))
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
      assert.strictEqual(totals.invariantChecks, totals.steps);
      assert.strictEqual(totals.refusedMismatches, totals.mismatchedRetries);
      for (const family of EXERCISED) assert.isAbove(totals[family] ?? 0, 0, family);
    }),
  );

  it.effect.each(Object.entries(FAULTS).map(([invariant, fault]) => ({ invariant, fault })))(
    "G1: a planted $invariant fault fails the simulation",
    ({ invariant, fault }) =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        planted.fault = fault;
        yield* Effect.addFinalizer(() => Effect.sync(() => (planted.fault = undefined)));
        for (let seed = 0; seed < 25; seed++) {
          const result = yield* Effect.result(runHistory(database, seed));
          if (result._tag === "Success") continue;
          const { invariant: caught, step, detail } = result.failure;
          receipt({ gate: "G1", planted: invariant, caught, seed, step, detail });
          return assert.strictEqual(caught, invariant);
        }
        assert.fail(`The planted ${invariant} fault survived 25 histories.`);
      }),
  );

  it.effect("G4: twenty runs of one seed slice produce byte-identical digests", () =>
    Effect.gen(function* () {
      const seeds = Array.from({ length: 25 }, (_, seed) => seed);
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
      receipt({ gate: "G4", runs: runs.length, threads, seeds: "0-24", distinctRuns, sliceDigest });
      assert.strictEqual(distinctRuns, 1);
      assert.strictEqual(new Set(first!.split("\n")).size, seeds.length);
    }),
  );

  it.effect("seed 344: a cancel racing the exact held denial settles as known_no_effect", () =>
    Effect.gen(function* () {
      const { trace } = yield* runHistory(yield* makeDatabase, 344);
      const at = (pattern: RegExp) => trace.findIndex((line) => pattern.test(line));
      const denied = at(/ owner denied admission:1:delegate:parent:key-2$/);
      const polled = trace.findIndex(
        (line, index) => index > denied && / t3_thread_launch ok$/.test(line),
      );
      // The cancel lands while the poll that will report the denial is on the wire.
      assert.isAbove(denied, -1);
      assert.strictEqual(at(/ race-cancel key-2 Success$/), polled + 1);
      assert.isAbove(at(/ final key-2 stopped known_no_effect - -$/), polled);
    }),
  );
});
