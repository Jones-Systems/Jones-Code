import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  AccountRoutingPreviewInput,
  AutoRoutingFamily,
} from "@t3tools/contracts/jones/accountRouting";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { accountRoutingSettingsApi, type RoutingPreview } from "./settingsApi";

export const routingStatusQuery = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((family: AutoRoutingFamily) =>
    Atom.make(
      Effect.tryPromise({
        try: (signal) => accountRoutingSettingsApi.get(environmentId, family, signal),
        catch: thrownErrorMessage,
      }),
    ),
  ),
);

export const routingPreviewQuery = Atom.family(
  (target: { readonly environmentId: EnvironmentId; readonly input: AccountRoutingPreviewInput }) =>
    Atom.make(
      Effect.tryPromise({
        try: (signal) =>
          accountRoutingSettingsApi.preview(target.environmentId, target.input, signal),
        catch: thrownErrorMessage,
      }),
    ),
);

export const idleRoutingPreview = Atom.make(AsyncResult.initial<RoutingPreview, string | null>());
