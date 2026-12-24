import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  decideWorktreePublishRequest,
  getWorktreePublishPolicy,
  getWorktreePublishRequest,
  listWorktreePublishRequests,
  reclaimWorktreeTakeover,
  updateWorktreePublishPolicy,
} from "@t3tools/client-runtime/jones/worktreePublish";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorktreePublishOwnerDecideInput,
  WorktreePublishOwnerDecideResult,
  WorktreePublishOwnerItem,
  WorktreePublishOwnerListResult,
  WorktreePublishPolicySnapshot,
  WorktreePublishPolicyUpdateInput,
  WorktreePublishReclaimInput,
  WorktreePublishReclaimResult,
} from "@t3tools/contracts/jones/worktreePublish";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- Jones boundary error with an established tag and field contract; migrating it is outside this upstream sync.
class WorktreePublishEnvironmentUnavailable extends Data.TaggedError(
  "WorktreePublishEnvironmentUnavailable",
) {
  override get message() {
    return "The environment is not connected.";
  }
}

async function runOnEnvironment<A, E>(
  environmentId: EnvironmentId,
  fn: (
    prepared: Parameters<typeof listWorktreePublishRequests>[0],
  ) => Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
): Promise<A> {
  const atom = connectionAtomRuntime.atom(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      return yield* registry.run(
        environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const prepared = yield* SubscriptionRef.get(supervisor.prepared);
          if (Option.isNone(prepared)) {
            return yield* new WorktreePublishEnvironmentUnavailable();
          }
          return yield* fn(prepared.value).pipe(Effect.provide(FetchHttpClient.layer));
        }),
      );
    }),
  );
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    ...(signal === undefined ? {} : { signal }),
    reportFailure: false,
    reportDefect: false,
  });
  if (result._tag === "Failure") {
    throw squashAtomCommandFailure(result);
  }
  return result.value;
}

export const worktreePublishApi = {
  listRequests: (
    environmentId: EnvironmentId,
    options?: {
      readonly afterRevision?: number;
      readonly waitMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<WorktreePublishOwnerListResult> =>
    runOnEnvironment(
      environmentId,
      (prepared) => listWorktreePublishRequests(prepared, options),
      options?.signal,
    ),
  getRequest: (
    environmentId: EnvironmentId,
    requestId: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<WorktreePublishOwnerItem> =>
    runOnEnvironment(
      environmentId,
      (prepared) => getWorktreePublishRequest(prepared, requestId, options),
      options?.signal,
    ),
  decide: (
    environmentId: EnvironmentId,
    requestId: string,
    input: WorktreePublishOwnerDecideInput,
  ): Promise<WorktreePublishOwnerDecideResult> =>
    runOnEnvironment(environmentId, (prepared) =>
      decideWorktreePublishRequest(prepared, requestId, input),
    ),
  getPolicy: (
    environmentId: EnvironmentId,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WorktreePublishPolicySnapshot> =>
    runOnEnvironment(
      environmentId,
      (prepared) => getWorktreePublishPolicy(prepared, options),
      options?.signal,
    ),
  updatePolicy: (
    environmentId: EnvironmentId,
    input: WorktreePublishPolicyUpdateInput,
  ): Promise<WorktreePublishPolicySnapshot> =>
    runOnEnvironment(environmentId, (prepared) => updateWorktreePublishPolicy(prepared, input)),
  reclaimTakeover: (
    environmentId: EnvironmentId,
    fenceId: string,
    input: WorktreePublishReclaimInput,
  ): Promise<WorktreePublishReclaimResult> =>
    runOnEnvironment(environmentId, (prepared) =>
      reclaimWorktreeTakeover(prepared, fenceId, input),
    ),
};
