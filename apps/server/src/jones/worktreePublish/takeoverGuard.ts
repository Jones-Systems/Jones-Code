import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { computeCommonDirDigest } from "./publishGit.ts";
import { makeWorktreePublishStore } from "./WorktreePublishStore.ts";

export const assertBranchNotFenced = Effect.fn("WorktreePublish.assertBranchNotFenced")(function* (
  sqlOption: Option.Option<SqlClient.SqlClient>,
  cwd: string,
  branch: string | null,
) {
  if (Option.isNone(sqlOption) || branch === null || branch.trim().length === 0) return;
  const digest = yield* Effect.tryPromise({
    try: () => computeCommonDirDigest(cwd),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));
  if (digest === null) return;
  const branchRef = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
  const store = makeWorktreePublishStore(sqlOption.value);
  const fence = yield* store
    .findActiveFenceForBranch(digest, branchRef)
    .pipe(Effect.orElseSucceed(() => null));
  if (fence === null) return;
  return yield* new GitCommandError({
    operation: "GitManager.pushCurrentBranch",
    command: `git push (${branch})`,
    cwd,
    detail: `Branch '${branch}' is currently handed over to ${fence.holderLabel} (takeover fence ${fence.fenceId}). Reclaim ownership in Requests or Settings -> Connections before pushing.`,
  });
});
