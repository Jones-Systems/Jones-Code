import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts/environmentHttp";
import { VoiceReviewUnavailableError } from "@t3tools/contracts/voiceReview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { requireEnvironmentScope } from "../auth/http.ts";
import type {
  VoiceReviewNativeReadPort,
  VoiceReviewPersonalMembership,
  VoiceReviewThreadIdentity,
} from "./bridge.ts";
import type { VoiceReviewNativeBinding } from "./config.ts";

export interface VoiceReviewNativeIdentity {
  readonly thread_key: string;
  readonly identity: VoiceReviewThreadIdentity;
}
export interface VoiceReviewNativeComposition {
  readonly readThread: (
    identity: VoiceReviewThreadIdentity,
  ) => Effect.Effect<VoiceReviewPersonalMembership | null, VoiceReviewUnavailableError>;
  // Only the local projection and explicit deployment binding supply these identities.
  readonly readIdentities: () => readonly VoiceReviewNativeIdentity[];
}

export interface VoiceReviewScopedNativeComposition {
  readonly binding: Pick<VoiceReviewNativeBinding, "registry_host" | "registry_environment">;
  readonly environmentId: string;
  readonly readThreads: (
    threadIds: readonly ThreadId[],
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, VoiceReviewPersonalMembership | null>,
    VoiceReviewUnavailableError
  >;
}

const encodeThreadKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);

const identityKey = (identity: VoiceReviewThreadIdentity) =>
  JSON.stringify([identity.source_instance_id, identity.native_thread_id]);

const extractCanonicalLocalThreadId = (
  binding: Pick<VoiceReviewNativeBinding, "registry_host" | "registry_environment">,
  threadKey: string,
): ThreadId | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(threadKey);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 3 ||
    parsed[0] !== binding.registry_host ||
    parsed[1] !== binding.registry_environment ||
    typeof parsed[2] !== "string" ||
    parsed[2].length === 0
  ) {
    return null;
  }
  const id = parsed[2];
  if (JSON.stringify([binding.registry_host, binding.registry_environment, id]) !== threadKey) {
    return null;
  }
  return ThreadId.make(id);
};

const readProjection = (read: VoiceReviewNativeComposition["readIdentities"]) => {
  const result = new Map<string, VoiceReviewThreadIdentity>();
  const reverse = new Set<string>();
  for (const record of read()) {
    const key: unknown = JSON.parse(record.thread_key);
    const identity = record.identity;
    if (
      !Array.isArray(key) ||
      key.length !== 3 ||
      !key.every((part) => typeof part === "string" && part.length > 0) ||
      JSON.stringify(key) !== record.thread_key ||
      result.has(record.thread_key) ||
      !identity.source_instance_id ||
      !identity.native_thread_id
    )
      throw new VoiceReviewUnavailableError({});
    const nativeKey = identityKey(identity);
    if (reverse.has(nativeKey)) throw new VoiceReviewUnavailableError({});
    reverse.add(nativeKey);
    result.set(record.thread_key, identity);
  }
  return result;
};

export const makeVoiceReviewNativeReadPort = (
  composition: VoiceReviewNativeComposition,
): Extract<VoiceReviewNativeReadPort, { readonly identities: unknown }> => ({
  identities: (threads) => {
    const projection = readProjection(composition.readIdentities);
    return new Map(
      threads.flatMap((thread) => {
        const identity = projection.get(thread.thread_key);
        return identity === undefined ? [] : [[thread.thread_key, identity] as const];
      }),
    );
  },
  read: (principal, identities) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        const projection = readProjection(composition.readIdentities);
        const trusted = new Set(Array.from(projection.values(), identityKey));
        const seen = new Set<string>();
        for (const identity of identities) {
          const key = identityKey(identity);
          if (!trusted.has(key) || seen.has(key)) return yield* new VoiceReviewUnavailableError({});
          seen.add(key);
        }
        const memberships = yield* Effect.forEach(identities, (identity) =>
          composition.readThread(identity),
        );
        return memberships.filter((item) => item !== null);
      }).pipe(Effect.provideService(EnvironmentAuthenticatedPrincipal, principal)),
    ),
});

export const makeVoiceReviewScopedNativeReadPort = (
  composition: VoiceReviewScopedNativeComposition,
): Extract<VoiceReviewNativeReadPort, { readonly resolvePage: unknown }> => ({
  resolvePage: (principal, threads, limit) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 200 ||
          !composition.binding.registry_host ||
          !composition.binding.registry_environment ||
          !composition.environmentId
        ) {
          return yield* new VoiceReviewUnavailableError({});
        }
        if (threads.length === 0) {
          return {
            identities: new Map<string, VoiceReviewThreadIdentity>(),
            memberships: [] as readonly VoiceReviewPersonalMembership[],
          };
        }
        const candidateSet = new Set<ThreadId>();
        const candidateIds: ThreadId[] = [];
        for (const thread of threads) {
          const id = extractCanonicalLocalThreadId(composition.binding, thread.thread_key);
          if (id === null || candidateSet.has(id)) continue;
          candidateSet.add(id);
          candidateIds.push(id);
        }
        if (candidateIds.length > limit) {
          return yield* new VoiceReviewUnavailableError({});
        }
        if (candidateIds.length === 0) {
          return {
            identities: new Map<string, VoiceReviewThreadIdentity>(),
            memberships: [] as readonly VoiceReviewPersonalMembership[],
          };
        }
        const confirmed = yield* composition.readThreads(candidateIds);
        const identities = new Map<string, VoiceReviewThreadIdentity>();
        const reverse = new Set<string>();
        const memberships: VoiceReviewPersonalMembership[] = [];
        // Derive trusted keys strictly from deployment binding + confirmed local DB rows.
        for (const [threadId, membership] of confirmed) {
          if (!threadId || !candidateSet.has(threadId)) {
            return yield* new VoiceReviewUnavailableError({});
          }
          const threadKey = encodeThreadKey([
            composition.binding.registry_host,
            composition.binding.registry_environment,
            threadId,
          ]);
          const identity: VoiceReviewThreadIdentity = {
            source_instance_id: composition.environmentId,
            native_thread_id: threadId,
          };
          const nativeKey = identityKey(identity);
          if (identities.has(threadKey) || reverse.has(nativeKey)) {
            return yield* new VoiceReviewUnavailableError({});
          }
          if (
            membership !== null &&
            (membership.environment_id !== identity.source_instance_id ||
              membership.thread_id !== identity.native_thread_id)
          ) {
            return yield* new VoiceReviewUnavailableError({});
          }
          identities.set(threadKey, identity);
          reverse.add(nativeKey);
          if (membership !== null) memberships.push(membership);
        }
        return { identities, memberships };
      }).pipe(Effect.provideService(EnvironmentAuthenticatedPrincipal, principal)),
    ),
});
