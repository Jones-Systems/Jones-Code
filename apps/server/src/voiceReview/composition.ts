import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  VoiceReviewForbiddenError,
  VoiceReviewUnavailableError,
} from "@t3tools/contracts/voiceReview";
import * as Effect from "effect/Effect";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as PersonalWorkstreams from "../jones/workstreams/personal/service.ts";
import { makeVoiceReviewScopedNativeReadPort } from "./native.ts";
import type { VoiceReviewNativeReadPort, VoiceReviewPersonalMembership } from "./bridge.ts";
import { type VoiceReviewConfig, type VoiceReviewNativeBinding } from "./config.ts";

export interface VoiceReviewCompositionInput {
  readonly binding: VoiceReviewNativeBinding | null;
  readonly reviewConfig: VoiceReviewConfig | null;
  readonly principal: EnvironmentSessionPrincipalShape;
}
export type VoiceReviewCompositionFactory = (
  input: VoiceReviewCompositionInput,
) => Effect.Effect<VoiceReviewNativeReadPort | undefined, VoiceReviewForbiddenError>;

export const makeVoiceReviewComposition = Effect.fn("voiceReview.makeComposition")(function* (
  input: VoiceReviewCompositionInput,
) {
  if (input.binding === null || input.reviewConfig === null) return undefined;
  if (!input.principal.scopes.has(AuthOrchestrationReadScope))
    return yield* new VoiceReviewForbiddenError({});
  const binding = input.binding;
  const identity = yield* ServerEnvironmentIdentity;
  const personal = yield* PersonalWorkstreams.PersonalWorkstreams;
  const environmentId = yield* identity.getEnvironmentId;
  if (environmentId !== binding.native_environment_id) return undefined;
  return makeVoiceReviewScopedNativeReadPort({
    binding,
    environmentId,
    readThreads: Effect.fn("VoiceReviewComposition.readPersonalMemberships")(function* (
      threadIds: readonly ThreadId[],
    ) {
      const currentEnvironment = yield* identity.getEnvironmentId;
      if (currentEnvironment !== environmentId) return yield* new VoiceReviewUnavailableError({});
      const rows = yield* (
        personal
          .readThreadMemberships(threadIds)
          // oxlint-disable-next-line t3code/require-error-cause -- the review bridge reports only that personal memberships are unavailable
          .pipe(Effect.mapError(() => new VoiceReviewUnavailableError({})))
      );
      const memberships = new Map<ThreadId, VoiceReviewPersonalMembership | null>();
      for (const [threadId, membership] of rows) {
        memberships.set(
          threadId,
          membership === null
            ? null
            : {
                workstream_ref: `native:${membership.workstreamId}`,
                workstream_id: membership.workstreamId,
                name: membership.name,
                environment_id: currentEnvironment,
                thread_id: threadId,
                revision: membership.revision,
              },
        );
      }
      return memberships;
    }),
  });
});

export const makeVoiceReviewCompositionFactory = Effect.fn("voiceReview.makeCompositionFactory")(
  function* () {
    const identity = yield* ServerEnvironmentIdentity;
    const personal = yield* PersonalWorkstreams.PersonalWorkstreams;
    const factory: VoiceReviewCompositionFactory = (input) =>
      makeVoiceReviewComposition(input).pipe(
        Effect.provideService(ServerEnvironmentIdentity, identity),
        Effect.provideService(PersonalWorkstreams.PersonalWorkstreams, personal),
      );
    return factory;
  },
);
