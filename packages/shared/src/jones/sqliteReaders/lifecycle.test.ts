import { assert, it } from "@effect/vitest";
import type * as NodeWorkerThreads from "node:worker_threads";
import { beginReaderWorkerRetirement, retireReaderWorker } from "./lifecycle.ts";

it("accepts only completed termination as retirement proof", async () => {
  let finish: (code: number) => void = () => {};
  const pending = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let proved = false;
  const retiring = retireReaderWorker({
    terminate: () => pending,
  } as NodeWorkerThreads.Worker).then((value) => {
    proved = value;
  });
  await Promise.resolve();
  assert.isFalse(proved);
  finish(1);
  await retiring;
  assert.isTrue(proved);
  assert.isFalse(
    await retireReaderWorker({
      terminate: () => Promise.reject(new Error("unknown")),
    } as NodeWorkerThreads.Worker),
  );
});

it("bounds unknown termination without treating its timeout as exit", async () => {
  const proof = await retireReaderWorker(
    { terminate: () => new Promise<number>(() => {}) } as NodeWorkerThreads.Worker,
    1,
  );
  assert.isFalse(proof);
});

it("reports late termination as completion proof after the bounded window", async () => {
  let finish: (code: number) => void = () => {};
  const retirement = beginReaderWorkerRetirement(
    {
      terminate: () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    } as NodeWorkerThreads.Worker,
    1,
  );
  assert.isFalse(await retirement.bounded);
  finish(1);
  assert.isTrue(await retirement.completion);
});

it("never treats a rejected or throwing termination as proof", async () => {
  const rejected = beginReaderWorkerRetirement(
    { terminate: () => Promise.reject(new Error("unknown")) } as NodeWorkerThreads.Worker,
    50,
  );
  assert.isFalse(await rejected.bounded);
  assert.isFalse(await rejected.completion);
  const thrown = beginReaderWorkerRetirement(
    {
      terminate: () => {
        throw new Error("synchronous");
      },
    } as unknown as NodeWorkerThreads.Worker,
    50,
  );
  assert.isFalse(await thrown.bounded);
  assert.isFalse(await thrown.completion);
});
