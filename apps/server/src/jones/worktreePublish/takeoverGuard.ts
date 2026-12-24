import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { computeCommonDirDigest, readCheckedOutBranch } from "./publishGit.ts";
import { makeWorktreePublishStore } from "./WorktreePublishStore.ts";

const toBranchRef = (branch: string) =>
  branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;

/**
 * Refuses a push while a takeover fence holds the branch, or while fence state cannot be
 * read. Checks the checked-out branch too, since the push driver pushes it when attached.
 * A runtime without a SQL client keeps no fences.
 */
export const assertBranchNotFenced = Effect.fn("WorktreePublish.assertBranchNotFenced")(function* (
  sqlOption: Option.Option<SqlClient.SqlClient>,
  cwd: string,
  branch: string | null,
) {
  if (Option.isNone(sqlOption)) return;
  const named = branch !== null && branch.trim().length > 0 ? branch : null;
  const refuse = (detail: string) =>
    new GitCommandError({
      operation: "GitManager.pushCurrentBranch",
      command: `git push (${named ?? "HEAD"})`,
      cwd,
      detail,
    });
  const unverified = (subject: string) =>
    refuse(
      `Whether ${subject} is handed over to another environment could not be verified, so nothing was pushed. Try again; if it is handed over, reclaim ownership in Requests or Settings -> Connections first.`,
    );
  const subject = named === null ? "the checked-out branch" : `branch '${named}'`;

  const scope = yield* Effect.tryPromise({
    try: async () => ({
      digest: await computeCommonDirDigest(cwd),
      checkedOut: await readCheckedOutBranch(cwd),
    }),
    catch: () => unverified(subject),
  });
  if (scope.digest === null) return yield* unverified(subject);
  const branchRefs = new Set(
    [named, scope.checkedOut].flatMap((name) => (name === null ? [] : [toBranchRef(name)])),
  );

  const store = makeWorktreePublishStore(sqlOption.value);
  for (const branchRef of branchRefs) {
    const fence = yield* store
      .findActiveFenceForBranch(scope.digest, branchRef)
      .pipe(Effect.mapError(() => unverified(subject)));
    if (fence !== null) {
      return yield* refuse(
        `Branch '${fence.branch}' is currently handed over to ${fence.holderLabel} (takeover fence ${fence.fenceId}). Reclaim ownership in Requests or Settings -> Connections before pushing.`,
      );
    }
  }
});
