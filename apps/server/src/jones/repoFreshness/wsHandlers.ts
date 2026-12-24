import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { RepoFreshnessUnavailableError } from "@t3tools/contracts/jones/repoFreshness";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as RepoFreshness from "../git/RepoFreshness.ts";

const unavailable = Effect.fail(
  new RepoFreshnessUnavailableError({ message: "Repository freshness is unavailable." }),
);

const sampleStatus = (status: RepoFreshness.RepoFreshnessStatus) =>
  Effect.map(Clock.currentTimeMillis, (sampledAtMs) => ({ ...status, sampledAtMs }));

const sampleResult = (
  result: Effect.Success<ReturnType<RepoFreshness.RepoFreshness["Service"]["refresh"]>>,
) => Effect.map(sampleStatus(result.status), (status) => ({ ...result, status }));

export const make = Effect.fn("RepoFreshnessWs.make")(function* () {
  const service = yield* Effect.serviceOption(RepoFreshness.RepoFreshness);
  return {
    [WS_METHODS.vcsGetRepoFreshness]: ({ projectId }: { readonly projectId: ProjectId }) =>
      Option.isNone(service)
        ? unavailable
        : service.value.status(projectId).pipe(Effect.flatMap(sampleStatus)),
    [WS_METHODS.vcsRefreshRepoFreshness]: ({ projectId }: { readonly projectId: ProjectId }) =>
      Option.isNone(service)
        ? unavailable
        : service.value.refresh(projectId).pipe(Effect.flatMap(sampleResult)),
    [WS_METHODS.vcsSubscribeRepoFreshnessHealth]: () =>
      Option.isNone(service) ? Stream.fromEffect(unavailable) : service.value.health,
    [WS_METHODS.vcsCheckRepoFreshnessHealth]: ({
      projectId,
      action,
    }: {
      readonly projectId: ProjectId;
      readonly action: "check" | "fast-forward";
    }) =>
      Option.isNone(service)
        ? unavailable
        : service.value.checkHealth(projectId, action).pipe(Effect.flatMap(sampleResult)),
  };
});
