import type { VcsListRefsResult } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { summarizeBranchRefPages } from "./vcsRef.ts";

it("keeps loaded refs and stops paging when the next page fails", () => {
  const firstPage: VcsListRefsResult = {
    refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: 100,
    totalCount: 101,
  };
  const failed = AsyncResult.failure<VcsListRefsResult, Error>(
    Cause.fail(new Error("Page two failed.")),
  );

  expect(summarizeBranchRefPages([AsyncResult.success(firstPage), failed])).toMatchObject({
    data: { refs: firstPage.refs, nextCursor: null },
    failed,
    loadingInitial: false,
    loadingMore: false,
  });
});

it("deduplicates a recovered page and resumes at its cursor", () => {
  const main = { name: "main", current: true, isDefault: true, worktreePath: null };
  const release = { name: "release", current: false, isDefault: false, worktreePath: null };
  const first = AsyncResult.success<VcsListRefsResult, Error>({
    refs: [main],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: 100,
    totalCount: 201,
  });
  const second = AsyncResult.success<VcsListRefsResult, Error>({
    refs: [{ ...main, current: false, isRemote: true }, release],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: 200,
    totalCount: 201,
  });

  expect(summarizeBranchRefPages([first, second])).toMatchObject({
    data: { refs: [main, release], nextCursor: 200 },
    failed: undefined,
    loadingInitial: false,
    loadingMore: false,
  });
});
