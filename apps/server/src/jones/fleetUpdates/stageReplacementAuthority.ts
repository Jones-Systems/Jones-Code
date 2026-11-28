// @effect-diagnostics nodeBuiltinImport:off
import * as NodeUtil from "node:util";
import type { FleetEnrollment } from "@t3tools/contracts/jones/fleet-updates";
import type { StagedQualifiedRuntime } from "../cloud/qualifiedRuntime.ts";
import type { StageReplacementAuthority } from "../updates/stagedSelection.ts";
import type { FleetFollowerRecord, FleetHostStore } from "./store.ts";

/** Selects the same authority that will be required when the predecessor is retired. */
export function stageReplacementAuthority(input: {
  readonly origin: "automatic" | "reviewed";
  readonly environmentId: string;
  readonly source: string;
  readonly tree: string;
  readonly enrollment: FleetEnrollment | null;
  readonly follower: FleetFollowerRecord | null;
}): StageReplacementAuthority | undefined {
  const { origin, environmentId, source, tree, enrollment, follower } = input;
  if (enrollment === null || !enrollment.enabled || enrollment.environmentId !== environmentId)
    return origin === "reviewed" ? { kind: "local" } : undefined;
  const { enrollmentId: followerEnrollmentId, continueRunningThreads } = enrollment;
  const directive =
    follower?.directive?.enrollmentId === followerEnrollmentId ? follower.directive : undefined;
  if (origin === "reviewed" && directive?.targetSource === source && directive.targetTree === tree)
    return {
      kind: "reviewed-directive",
      followerEnrollmentId,
      continueRunningThreads,
      directiveId: directive.directiveId,
      targetSource: directive.targetSource,
      targetTree: directive.targetTree,
      issuedAt: directive.issuedAt,
    };
  const leader = follower?.leader;
  if (
    leader?.enrollmentId !== followerEnrollmentId ||
    leader.committedSource !== source ||
    leader.committedTree !== tree ||
    (origin === "automatic" &&
      directive !== undefined &&
      (directive.targetSource === source ||
        (directive.leaderAtIssue?.committedSource === source &&
          directive.leaderAtIssue.publishedAt === leader.publishedAt)))
  )
    return undefined;
  return {
    kind: origin === "automatic" ? "automatic-leader" : "reviewed-leader",
    followerEnrollmentId,
    continueRunningThreads,
    leader: {
      committedSource: source,
      committedTree: tree,
      publishedAt: leader.publishedAt,
      ...(leader.revision === undefined ? {} : { revision: leader.revision }),
    },
  };
}

export function admitStageReplacement(
  store: Pick<FleetHostStore, "withConfirmedOperationRoute">,
  next: StagedQualifiedRuntime,
  authority: StageReplacementAuthority,
  dispatch?: () => Promise<void>,
): Promise<void> {
  return store.withConfirmedOperationRoute(async (enrollment, follower) => {
    const current = stageReplacementAuthority({
      origin: authority.kind === "automatic-leader" ? "automatic" : "reviewed",
      environmentId: next.binding.environmentId,
      source: next.receipt.sourceSha,
      tree: next.receipt.sourceTree,
      enrollment,
      follower,
    });
    if (!NodeUtil.isDeepStrictEqual(current, authority))
      throw new Error("The authority for this exact staged replacement changed.");
    await dispatch?.();
  });
}
