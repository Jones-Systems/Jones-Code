import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkspaceRetirementKeptFor } from "@t3tools/contracts/jones/workspaceRetirement";
import * as Effect from "effect/Effect";
import type * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import { checkoutKeepReasons } from "./CheckoutOwed.ts";
import { checkoutDependencies, checkoutDirectoryId, inside, physicalPath } from "./Filesystem.ts";
import { RetirementError } from "./Receipts.ts";

interface Binding {
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly depends: Awaited<ReturnType<typeof checkoutDependencies>> | null;
}

/** Proposals share this listing and its walks. Each retirement revalidation reads both afresh. */
export const readBindings = Effect.fn("WorkspaceRetirement.readBindings")(function* (
  projections: Projections.ProjectionStoreV2["Service"],
) {
  const rows = yield* projections.getThreadWorktreePaths({ includeArchived: true });
  const paths = new Map<string, Binding["depends"]>();
  const bindings: Binding[] = [];
  for (const row of rows) {
    let depends = paths.get(row.worktreePath);
    if (depends === undefined) {
      depends = yield* Effect.promise(() =>
        checkoutDependencies(row.worktreePath).catch(() => null),
      );
      paths.set(row.worktreePath, depends);
    }
    bindings.push({ ...row, depends });
  }
  return bindings;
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
    const { root, id } = yield* Effect.tryPromise({
      try: async () => {
        const root = await physicalPath(worktree);
        return { root, id: await checkoutDirectoryId(root) };
      },
      catch: unavailable,
    });
    const needing: WorkspaceRetirementKeptFor[] = [];
    for (const { threadId, worktreePath, depends } of yield* bindings.pipe(
      Effect.mapError(unavailable),
    )) {
      // A stored spelling inside the checkout is sufficient even if its suffix is unreadable.
      const bound =
        inside(worktreePath, worktree) ||
        inside(worktreePath, root) ||
        (depends && (depends(worktree, id) || depends(root, id)));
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
