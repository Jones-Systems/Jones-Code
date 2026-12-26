import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkspaceRetirementKeptFor } from "@t3tools/contracts/jones/workspaceRetirement";
import * as Effect from "effect/Effect";
import type * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import { checkoutKeepReasons } from "./CheckoutOwed.ts";
import { dependsOnCheckout, physicalPath } from "./Filesystem.ts";
import { RetirementError } from "./Receipts.ts";

interface Binding {
  readonly threadId: ThreadId;
  readonly worktreePath: string;
}

/** Every thread's checkout path, archived threads included. */
export const readBindings = Effect.fn("WorkspaceRetirement.readBindings")(function* (
  projections: Projections.ProjectionStoreV2["Service"],
) {
  return yield* projections.getThreadWorktreePaths({ includeArchived: true });
});

/**
 * The threads that keep `worktree` from Settings' Retire. A thread bound to the checkout, or to a
 * folder inside it, counts under any spelling. One that cannot be read counts too.
 */
export const threadsNeedingCheckout = Effect.fn("WorkspaceRetirement.threadsNeedingCheckout")(
  function* <E>(
    projections: Projections.ProjectionStoreV2["Service"],
    worktree: string,
    bindings: Effect.Effect<ReadonlyArray<Binding>, E>,
  ) {
    const unavailable = (cause: unknown) =>
      new RetirementError({ target: worktree, reason: "checkout_need_unavailable", cause });
    const root = yield* Effect.tryPromise({
      try: () => physicalPath(worktree),
      catch: unavailable,
    });
    const roots = [worktree, root];
    const dependencies = new Map<string, boolean | null>();
    const needing: WorkspaceRetirementKeptFor[] = [];
    for (const { threadId, worktreePath } of yield* bindings.pipe(Effect.mapError(unavailable))) {
      let bound = dependencies.get(worktreePath);
      if (bound === undefined) {
        // A path can pass through the checkout and end elsewhere. Only a proven miss is safe.
        bound = yield* Effect.promise(() =>
          dependsOnCheckout(worktreePath, roots).catch(() => null),
        );
        dependencies.set(worktreePath, bound);
      }
      if (bound === false) continue;
      if (bound === null) {
        needing.push({ threadId, title: null, reason: "thread's folder could not be checked" });
        continue;
      }
      const thread = yield* projections.getThreadShell(threadId).pipe(Effect.result);
      if (thread._tag === "Failure") {
        needing.push({ threadId, title: null, reason: "thread could not be read" });
        continue;
      }
      // Null means the thread was deleted after the paths were listed, so it needs nothing.
      const reasons = thread.success === null ? [] : checkoutKeepReasons(thread.success);
      if (thread.success !== null && reasons.length > 0)
        needing.push({ threadId, title: thread.success.title, reason: reasons.join(", ") });
    }
    return needing;
  },
);
