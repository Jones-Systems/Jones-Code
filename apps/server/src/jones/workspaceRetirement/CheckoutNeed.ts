import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkspaceRetirementKeptFor } from "@t3tools/contracts/jones/workspaceRetirement";
import * as Effect from "effect/Effect";
import type * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import { checkoutKeepReasons } from "./CheckoutOwed.ts";
import { inside, physicalPath } from "./Filesystem.ts";
import { RetirementError } from "./Receipts.ts";

interface Binding {
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  /** Null when the path cannot be resolved, so nothing proves it lies outside a checkout. */
  readonly physical: string | null;
}

/** Every thread's checkout path, archived threads included, with links resolved. */
export const readBindings = Effect.fn("WorkspaceRetirement.readBindings")(function* (
  projections: Projections.ProjectionStoreV2["Service"],
) {
  const rows = yield* projections.getThreadWorktreePaths({ includeArchived: true });
  const resolved = new Map<string, string | null>();
  for (const { worktreePath } of rows)
    if (!resolved.has(worktreePath))
      resolved.set(
        worktreePath,
        yield* Effect.promise(() => physicalPath(worktreePath).catch(() => null)),
      );
  return rows.map((row): Binding => ({ ...row, physical: resolved.get(row.worktreePath) ?? null }));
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
    const needing: WorkspaceRetirementKeptFor[] = [];
    for (const { threadId, worktreePath, physical } of yield* bindings.pipe(
      Effect.mapError(unavailable),
    )) {
      const bound = inside(worktreePath, worktree) || (physical !== null && inside(physical, root));
      if (!bound && physical !== null) continue;
      if (!bound) {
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
