import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { RepoFreshness, type RepoFreshnessStatus } from "./RepoFreshness.ts";
import { chooseFreshWorktreeBase, make, makeIndependent } from "./repoFreshnessLaunch.ts";

const projectId = ProjectId.make("freshness-launch-project");
const verified = {
  branchName: "main",
  remoteName: "origin",
  commitSha: "a".repeat(40),
  checkedAtMs: 10,
};

const cachedStatus = {
  projectId,
  cadenceSeconds: 120,
  target: { status: "resolved", remoteName: "origin" },
  latestVerified: verified,
  latestAttempt: { status: "failed", checkedAtMs: 11 },
  freshness: "stale",
} satisfies RepoFreshnessStatus;

it("keeps a stale verified SHA available with a warning and preserves explicit feature bases", () => {
  expect(chooseFreshWorktreeBase("verified", "refs/heads/main", cachedStatus)).toEqual({
    status: "selected",
    startRef: verified.commitSha,
    baseRefName: "refs/remotes/origin/main",
    detail: "Using the last verified commit. The remote check is stale.",
  });
  expect(chooseFreshWorktreeBase("verified", "feature/parent", cachedStatus).status).toBe("local");
  expect(chooseFreshWorktreeBase("verified", "archive/main", cachedStatus).status).toBe("local");
  expect(
    chooseFreshWorktreeBase("verified", undefined, {
      ...cachedStatus,
      latestVerified: null,
    }).status,
  ).toBe("local");
});

it("uses the exact manual attempt, refuses a renamed selected branch, and rejects a failed check", () => {
  const live = { ...verified, branchName: "trunk", commitSha: "b".repeat(40), checkedAtMs: 11 };
  const manualStatus = {
    ...cachedStatus,
    latestAttempt: { status: "succeeded", verification: live },
    freshness: "fresh",
  } satisfies RepoFreshnessStatus;
  expect(chooseFreshWorktreeBase("fetch-now", undefined, manualStatus)).toMatchObject({
    status: "selected",
    startRef: live.commitSha,
    baseRefName: "refs/remotes/origin/trunk",
  });
  expect(chooseFreshWorktreeBase("fetch-now", "main", manualStatus).status).toBe("failed");
  expect(chooseFreshWorktreeBase("fetch-now", undefined, cachedStatus).status).toBe("failed");
});

it.effect("routes verified launch to status and only fetches on explicit request", () => {
  const requests: string[] = [];
  return Effect.gen(function* () {
    const select = yield* make();
    expect((yield* select(projectId, "verified", undefined)).status).toBe("selected");
    expect((yield* select(projectId, "fetch-now", undefined)).status).toBe("failed");
    expect((yield* select(projectId, "fetch-now", undefined, true)).status).toBe("failed");
    expect((yield* select(projectId, "fetch-now", "feature/base", true)).status).toBe("failed");
    expect(requests).toEqual(["status", "check", "refresh", "check"]);
  }).pipe(
    Effect.provideService(RepoFreshness, {
      activateWorkspace: () => Effect.void,
      pullDueProjects: Effect.void,
      health: Stream.empty,
      checkHealth: () => Effect.die("not a notification action"),
      status: (id) =>
        Effect.sync(() => {
          expect(id).toBe(projectId);
          requests.push("status");
          return cachedStatus;
        }),
      checkForLaunch: (id) =>
        Effect.sync(() => {
          expect(id).toBe(projectId);
          requests.push("check");
          return cachedStatus;
        }),
      refresh: (id) =>
        Effect.sync(() => {
          expect(id).toBe(projectId);
          requests.push("refresh");
          return {
            status: cachedStatus,
            checkout: { status: "skipped", reason: "auto-pull-disabled" },
          };
        }),
    }),
  );
});

it.effect(
  "checks independent worktrees, preserves explicit bases and refuses stale evidence",
  () => {
    const live = { ...verified, branchName: "trunk", commitSha: "b".repeat(40) };
    let status: RepoFreshnessStatus = {
      ...cachedStatus,
      latestAttempt: { status: "succeeded", verification: live },
    };
    let checks = 0;
    return Effect.gen(function* () {
      const select = yield* makeIndependent();
      expect(yield* select(projectId, {})).toMatchObject({
        status: "selected",
        startRef: live.commitSha,
        baseRefName: "refs/remotes/origin/trunk",
      });
      for (const strategy of [
        { startFromOrigin: false },
        { baseRef: "main" },
        { baseRef: "feature/stack", startFromOrigin: true },
        { baseRef: live.commitSha },
      ]) {
        expect(yield* select(projectId, strategy)).toBeUndefined();
      }
      expect(checks).toBe(1);
      status = cachedStatus;
      expect((yield* select(projectId, { startFromOrigin: true }))?.status).toBe("failed");
      status = { ...cachedStatus, target: { status: "unavailable", reason: "remote-unresolved" } };
      expect(yield* select(projectId, {})).toBeUndefined();
    }).pipe(
      Effect.provideService(RepoFreshness, {
        status: () => Effect.die("requires a live check"),
        refresh: () => Effect.die("must not update the primary checkout"),
        checkHealth: () => Effect.die("not a notification action"),
        activateWorkspace: () => Effect.void,
        pullDueProjects: Effect.void,
        health: Stream.empty,
        checkForLaunch: () =>
          Effect.sync(() => {
            checks++;
            return status;
          }),
      }),
    );
  },
);
