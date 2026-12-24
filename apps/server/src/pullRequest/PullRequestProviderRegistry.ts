import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import type { SourceControlCiReader } from "@t3tools/source-control-core/server/driver";

export class PullRequestProviderRegistry extends Context.Service<
  PullRequestProviderRegistry,
  {
    readonly get: (kind: SourceControlProviderKind) => Effect.Effect<PullRequestProviderApi | null>;
    readonly getCi?: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<SourceControlCiReader | null>;
    readonly loaded: () => ReadonlyArray<PullRequestProviderApi>;
  }
>()("t3/pullRequest/PullRequestProviderRegistry") {}

export function fromProviders(
  providers: ReadonlyArray<PullRequestProviderApi>,
  ciReaders: ReadonlyMap<SourceControlProviderKind, SourceControlCiReader> = new Map(),
): PullRequestProviderRegistry["Service"] {
  const byKind = new Map(providers.map((provider) => [provider.kind, provider]));
  return {
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    getCi: (kind) => Effect.succeed(ciReaders.get(kind) ?? null),
    loaded: () => providers,
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  return PullRequestProviderRegistry.of({
    get: Effect.fn("PullRequestProviderRegistry.get")((kind) =>
      drivers.get(kind).pipe(Effect.map((instance) => instance?.pullRequests ?? null)),
    ),
    getCi: Effect.fn("PullRequestProviderRegistry.getCi")((kind) =>
      drivers.get(kind).pipe(Effect.map((instance) => instance?.ci ?? null)),
    ),
    loaded: () => drivers.loaded().flatMap((instance) => instance.pullRequests ?? []),
  });
});

export const layer = Layer.effect(PullRequestProviderRegistry, make).pipe(
  Layer.provide(BuiltInDrivers.layer),
);
