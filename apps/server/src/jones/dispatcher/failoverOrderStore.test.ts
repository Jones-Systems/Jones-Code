import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { readFailoverOrder, writeFailoverOrder } from "./failoverOrderStore.ts";

it.effect("converges two partitioned host stores after concurrent equal-revision writes", () =>
  Effect.gen(function* () {
    const laptop = {
      environmentIds: ["laptop", "mini"],
      revision: Number.MAX_SAFE_INTEGER,
      updatedAt: "2026-12-07T00:00:00.000Z",
    };
    const mini = { ...laptop, environmentIds: ["mini", "laptop"] };
    const reconnect = (local: typeof laptop, peer: typeof laptop) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* writeFailoverOrder(local), local);
        yield* Effect.all([writeFailoverOrder(peer), writeFailoverOrder(local)], {
          concurrency: "unbounded",
        });
        assert.deepEqual(yield* readFailoverOrder(), mini);
        assert.deepEqual(yield* writeFailoverOrder(laptop), mini);
      }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory)));

    yield* Effect.all([reconnect(laptop, mini), reconnect(mini, laptop)], {
      concurrency: "unbounded",
    });
  }),
);
