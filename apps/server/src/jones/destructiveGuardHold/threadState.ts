import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { GuardHoldService } from "./GuardHoldService.ts";

/** Capture the serving layer once. Reduced runtimes without the feature have no hold state. */
export const pendingGuardHolds = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(GuardHoldService);
  return Effect.fn("GuardHoldService.threadState")(function* (threadId: ThreadId) {
    if (Option.isNone(service)) return {};
    const ids = yield* service.value.pendingIds(threadId);
    return ids.length === 0 ? {} : { pendingGuardHoldCount: ids.length, pendingGuardHoldIds: ids };
  });
});
