import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/**
 * Threads for the simulations' fixed-seed sweeps. A history depends only on its seed (G4 checks
 * this), so a sweep's seeds can run on several threads, each with its own migrated database.
 * Planted faults run only on the test's thread, where Vitest's module mocks apply.
 */
export type Simulation = "wakeSettle" | "launchIntent";

/** A simulation's entry points, as its testkit exports them. */
export interface Kit {
  readonly makeDatabase: Effect.Effect<unknown, never, Scope.Scope>;
  readonly runHistory: (database: never, seed: number) => Effect.Effect<History, Error>;
}
/** Seeds run in order on one thread: on its long-lived database, or on a new one when `fresh`. */
export interface Batch {
  readonly seeds: ReadonlyArray<number>;
  readonly fresh?: boolean;
}
export interface History {
  readonly seed: number;
  readonly digest: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly trace: ReadonlyArray<string>;
}
type Reply = { readonly histories: ReadonlyArray<History> } | { readonly failure: string };

/** A history failed; the message is the violation's, with its seed, step and trace. */
export class HistoryFailure extends Schema.TaggedError<HistoryFailure>()("HistoryFailure", {
  message: Schema.String,
}) {}

/** Splits seeds `0..count-1` into contiguous batches, so the lowest failing seed is reported. */
export const seedBatches = (count: number, size: number): ReadonlyArray<Batch> =>
  Array.from({ length: Math.ceil(count / size) }, (_, index) => ({
    seeds: Array.from(
      { length: Math.min(size, count - index * size) },
      (_, at) => index * size + at,
    ),
  }));

/** Runs batches on the calling thread. A batch stops at its first failing history. */
const makeExecutor = (kit: Kit) => {
  // The long-lived database's scope holds the connection that keeps the in-memory database
  // alive. node:sqlite closes a connection it collects, so the executor holds the scope.
  const lifetime = Scope.makeUnsafe();
  let shared: Promise<unknown> | undefined;
  const longLived = Effect.promise(
    () =>
      (shared ??= Effect.runPromise(
        Effect.provideService(kit.makeDatabase, Scope.Scope, lifetime),
      )),
  );
  const runBatch = (batch: Batch) =>
    Effect.gen(function* () {
      const database = batch.fresh === true ? yield* kit.makeDatabase : yield* longLived;
      const histories: Array<History> = [];
      for (const seed of batch.seeds) {
        const { digest, counts, trace } = yield* kit.runHistory(database as never, seed);
        histories.push({ seed, digest, counts, trace });
        // Histories run on microtasks. This lets the thread's event loop turn between them.
        yield* Effect.yieldNow;
      }
      return histories;
    }).pipe(Effect.scoped);
  const execute = async (batch: Batch): Promise<Reply> => {
    const exit = await Effect.runPromiseExit(runBatch(batch));
    return Exit.isSuccess(exit) ? { histories: exit.value } : { failure: Cause.pretty(exit.cause) };
  };
  const close = () => Effect.runPromise(Scope.close(lifetime, Exit.void));
  return { execute, close };
};

/**
 * A pool of `threads` executors: the test's thread, running `local`, and worker threads that start
 * on first use. `run` hands batches to idle executors and returns each batch's histories in batch
 * order. When batches fail, the first failing batch's violation fails the run: the violation a
 * single thread running every seed in order would have met first.
 */
export const makeHistoryWorkers = (
  simulation: Simulation,
  local: Kit,
  threads = Math.max(1, Math.min(4, NodeOS.availableParallelism())),
) => {
  const here = makeExecutor(local);
  let workers: ReadonlyArray<NodeWorkerThreads.Worker> | undefined;
  /** Why a worker stopped; a stopped worker fails its current and every later batch. */
  const stopped = new WeakMap<NodeWorkerThreads.Worker, Error>();
  const start = () => {
    const worker = new NodeWorkerThreads.Worker(new URL(import.meta.url), {
      workerData: { simulation },
    });
    const stop = (error: Error) => stopped.has(worker) || stopped.set(worker, error);
    worker.on("error", stop);
    worker.on("exit", (code) => stop(new Error(`A history worker exited with code ${code}.`)));
    return worker;
  };
  const send = (worker: NodeWorkerThreads.Worker) => (batch: Batch) =>
    new Promise<Reply>((resolve, reject) => {
      const settle = (done: () => void) => {
        worker.off("message", onMessage).off("exit", onExit);
        done();
      };
      const onMessage = (reply: Reply) => settle(() => resolve(reply));
      const onExit = () => settle(() => reject(stopped.get(worker)));
      if (stopped.has(worker)) return reject(stopped.get(worker));
      worker.on("message", onMessage).on("exit", onExit);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A worker thread takes no origin.
      worker.postMessage(batch);
    });
  const sweep = async (batches: ReadonlyArray<Batch>) => {
    workers ??= Array.from({ length: threads - 1 }, start);
    const executors = [here.execute, ...workers.map(send)];
    const replies = Array.from<Reply>({ length: batches.length });
    let next = 0;
    await Promise.all(
      executors.map(async (execute) => {
        while (next < batches.length) {
          const index = next++;
          replies[index] = await execute(batches[index]!);
        }
      }),
    );
    return replies;
  };
  const run = (batches: ReadonlyArray<Batch>) =>
    Effect.flatMap(
      Effect.promise(() => sweep(batches)),
      (replies) => {
        const failed = replies.find((reply) => "failure" in reply);
        if (failed !== undefined)
          return Effect.fail(new HistoryFailure({ message: failed.failure }));
        return Effect.succeed(
          replies.map((reply) => ("histories" in reply ? reply.histories : [])),
        );
      },
    );
  const close = async () => {
    const started = workers ?? [];
    workers = undefined;
    await Promise.all([...started.map((worker) => worker.terminate()), here.close()]);
  };
  return { threads, run, close };
};

/** Loaded only on a worker thread, so the test's thread imports just its own simulation. */
const KITS: Record<Simulation, () => Promise<Kit>> = {
  wakeSettle: () => import("./wakeSettleSim.testkit.ts"),
  launchIntent: () => import("./launchIntentSim.testkit.ts"),
};

const boot = NodeWorkerThreads.workerData as { readonly simulation?: Simulation } | undefined;
if (!NodeWorkerThreads.isMainThread && boot?.simulation !== undefined) {
  const port = NodeWorkerThreads.parentPort!;
  // The server test setup that applies to a history: V8's compile cache, and later databases
  // restoring the thread's first migrated one, as on the test's thread.
  await import("../serverTestStartup/compileCache.setup.ts");
  await import("../serverTestStartup/migrationTemplate.setup.ts");
  const executor = makeExecutor(await KITS[boot.simulation]());
  port.on("message", (batch: Batch) => {
    void executor.execute(batch).then((reply) => port.postMessage(reply));
  });
}
