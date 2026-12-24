import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { compareSemverVersions } from "@t3tools/shared/semver";

import type * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import type { makeOpenCodeRuntimeProbe, ProbedOpenCode } from "../versionProbe.ts";

type OpenCodeRuntimeProbe = Effect.Success<
  ReturnType<typeof makeOpenCodeRuntimeProbe<OpenCodeRuntime.OpenCodeRuntimeError>>
>;

const DRIVER_KIND = ProviderDriverKind.make("opencode");

type ResolveOpenCodeRuntime = Effect.Effect<ProbedOpenCode, OpenCodeRuntime.OpenCodeRuntimeError>;

export function selectOpenCodeRuntimeAdapter(input: {
  readonly probe: OpenCodeRuntimeProbe;
  /** Admission read for a session the user started; defaults to the fresh protocol probe. */
  readonly resolve?: ResolveOpenCodeRuntime;
  readonly v1: ProviderAdapter.ProviderAdapter["Service"];
  readonly v2: ProviderAdapter.ProviderAdapter["Service"];
}): ProviderAdapter.ProviderAdapter["Service"] {
  const forProbe = (probed: ProbedOpenCode | undefined) =>
    probed?.generation === "v2" ? input.v2 : input.v1;
  const hot = input.probe.lastSuccess.pipe(
    Effect.map((result) => forProbe(Option.getOrUndefined(result))),
  );
  return {
    instanceId: input.v1.instanceId,
    driver: DRIVER_KIND,
    preload: Effect.flatMap(input.probe.lastSuccess, (probed) =>
      Option.isSome(probed) ? (forProbe(probed.value).preload ?? Effect.void) : Effect.void,
    ),
    getCapabilities: Effect.fn("OpenCodeDriver.getCapabilities")(function* () {
      const probed = Option.getOrUndefined(yield* input.probe.lastSuccess);
      const capabilities = yield* forProbe(probed).getCapabilities();
      return {
        ...capabilities,
        turns: {
          ...capabilities.turns,
          supportsNativeGoals:
            capabilities.turns.supportsNativeGoals ??
            (probed?.generation === "v2" && compareSemverVersions(probed.version, "2.2.5") >= 0),
        },
      };
    }),
    planSelectionTransition: (transition) =>
      Effect.flatMap(hot, (adapter) => adapter.planSelectionTransition(transition)),
    openSession: (session) =>
      (input.resolve ?? input.probe.get).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: DRIVER_KIND,
              providerSessionId: session.providerSessionId,
              cause,
            }),
        ),
        Effect.flatMap((result) =>
          (result.generation === "v2" ? input.v2 : input.v1).openSession(session),
        ),
      ),
  };
}

export function selectOpenCodeRuntimeTextGeneration(
  probe: OpenCodeRuntimeProbe,
  v1: ProviderTextGeneration,
  v2: ProviderTextGeneration,
  /** Admission read for a helper the user started; defaults to the fresh protocol probe. */
  resolve: ResolveOpenCodeRuntime = probe.get,
): ProviderTextGeneration {
  const select = <A>(
    operation: keyof ProviderTextGeneration,
    paths: {
      readonly v1: Effect.Effect<A, TextGenerationError>;
      readonly v2: Effect.Effect<A, TextGenerationError>;
    },
  ) =>
    resolve.pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Couldn't verify a fresh OpenCode protocol version.",
            cause,
          }),
      ),
      Effect.flatMap((result) => (result.generation === "v2" ? paths.v2 : paths.v1)),
    );
  return {
    generateCommitMessage: (input) =>
      select("generateCommitMessage", {
        v1: v1.generateCommitMessage(input),
        v2: v2.generateCommitMessage(input),
      }),
    generatePrContent: (input) =>
      select("generatePrContent", {
        v1: v1.generatePrContent(input),
        v2: v2.generatePrContent(input),
      }),
    generateBranchName: (input) =>
      select("generateBranchName", {
        v1: v1.generateBranchName(input),
        v2: v2.generateBranchName(input),
      }),
    generateThreadTitle: (input) =>
      select("generateThreadTitle", {
        v1: v1.generateThreadTitle(input),
        v2: v2.generateThreadTitle(input),
      }),
    evaluateRemoteRequest: (input) =>
      select("evaluateRemoteRequest", {
        v1: v1.evaluateRemoteRequest(input),
        v2: v2.evaluateRemoteRequest(input),
      }),
    generateReviewGuide: (input) =>
      select("generateReviewGuide", {
        v1: v1.generateReviewGuide(input),
        v2: v2.generateReviewGuide(input),
      }),
    generateTranscriptionPostProcessing: (input) =>
      select("generateTranscriptionPostProcessing", {
        v1: v1.generateTranscriptionPostProcessing(input),
        v2: v2.generateTranscriptionPostProcessing(input),
      }),
  };
}
