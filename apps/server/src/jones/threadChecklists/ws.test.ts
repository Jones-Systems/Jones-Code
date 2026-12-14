import { assert, describe, it } from "@effect/vitest";
import { THREAD_CHECKLIST_RPC_METHODS, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { threadChecklistRpcHandlers } from "./ws.ts";

describe("threadChecklistRpcHandlers", () => {
  it.effect("returns storage_unavailable when ThreadChecklistService is absent", () =>
    Effect.gen(function* () {
      const handlers = yield* threadChecklistRpcHandlers();
      const threadId = ThreadId.make("thread-1");

      const getExit = yield* Effect.exit(handlers[THREAD_CHECKLIST_RPC_METHODS.get]({ threadId }));
      assert.isTrue(Exit.isFailure(getExit));

      const subExit = yield* Effect.exit(
        Stream.runCollect(handlers[THREAD_CHECKLIST_RPC_METHODS.subscribe]({ threadId })),
      );
      assert.isTrue(Exit.isFailure(subExit));
    }),
  );
});
