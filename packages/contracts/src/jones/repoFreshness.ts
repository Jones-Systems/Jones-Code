import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId } from "../baseSchemas.ts";

const gitName = Schema.String.check(Schema.isMinLength(1));
const RepoFreshnessVerification = Schema.Struct({
  remoteName: gitName,
  branchName: gitName,
  commitSha: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
  checkedAtMs: NonNegativeInt,
});

const RepoFreshnessAttempt = Schema.Union([
  Schema.Struct({ status: Schema.Literal("succeeded"), verification: RepoFreshnessVerification }),
  Schema.Struct({ status: Schema.Literal("failed"), checkedAtMs: NonNegativeInt }),
]);

export const RepoFreshnessInput = Schema.Struct({ projectId: ProjectId });
export const RepoFreshnessHealthActionInput = Schema.Struct({
  ...RepoFreshnessInput.fields,
  action: Schema.Literals(["check", "fast-forward"]),
});

export const RepoFreshnessBlocker = Schema.Literals([
  "empty_index_or_no_checkout",
  "dirty_worktree",
  "non_default_branch",
  "detached_head",
  "diverged_or_ahead",
  "fetch_or_auth_failed",
  "checkout_policy",
  "checkout_unverified",
]);
export type RepoFreshnessBlocker = typeof RepoFreshnessBlocker.Type;

const LocalDefaultHealth = Schema.Struct({
  branchName: Schema.NullOr(gitName),
  aheadCount: Schema.NullOr(NonNegativeInt),
  behindCount: Schema.NullOr(NonNegativeInt),
  behindSinceMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  lastVerifiedAtMs: Schema.NullOr(NonNegativeInt),
  autoPull: Schema.Boolean,
  blocker: Schema.NullOr(RepoFreshnessBlocker),
});
export type LocalDefaultHealth = typeof LocalDefaultHealth.Type;

export const RepoFreshnessProjectHealth = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.String,
  checking: Schema.Boolean,
  localDefault: Schema.NullOr(LocalDefaultHealth),
});
export type RepoFreshnessProjectHealth = typeof RepoFreshnessProjectHealth.Type;
export const RepoFreshnessHealthSnapshot = Schema.Array(RepoFreshnessProjectHealth);

export const RepoFreshnessStatus = Schema.Struct({
  projectId: ProjectId,
  cadenceSeconds: Schema.Literals([0, 120, 300]),
  target: Schema.Union([
    Schema.Struct({ status: Schema.Literal("resolved"), remoteName: gitName }),
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: Schema.Literals([
        "project-missing",
        "project-state-unavailable",
        "remote-unresolved",
        "target-changed",
      ]),
    }),
  ]),
  latestVerified: Schema.NullOr(RepoFreshnessVerification),
  latestAttempt: Schema.NullOr(RepoFreshnessAttempt),
  freshness: Schema.Literals(["unknown", "fresh", "stale", "cadence-off"]),
  sampledAtMs: NonNegativeInt,
  localDefault: Schema.optionalKey(LocalDefaultHealth),
});
export type RepoFreshnessStatus = typeof RepoFreshnessStatus.Type;

export const RepoFreshnessRefreshResult = Schema.Struct({
  status: RepoFreshnessStatus,
  checkout: Schema.Union([
    Schema.Struct({ status: Schema.Literal("updated") }),
    Schema.Struct({ status: Schema.Literal("already-current") }),
    Schema.Struct({
      status: Schema.Literal("skipped"),
      reason: Schema.optionalKey(Schema.String),
    }),
  ]),
});
export type RepoFreshnessRefreshResult = typeof RepoFreshnessRefreshResult.Type;

export class RepoFreshnessUnavailableError extends Schema.TaggedError<
  RepoFreshnessUnavailableError,
  { readonly brand: unique symbol }
>()("RepoFreshnessUnavailableError", { message: Schema.String }) {}
