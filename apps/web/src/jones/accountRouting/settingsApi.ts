import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { requestGuarded, type EnvironmentRpcInput } from "@t3tools/client-runtime/rpc";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  AccountRoutingPreview,
  AccountRoutingPreviewInput,
  AccountRoutingRearmInput,
  AccountRoutingStatus,
  AccountRoutingUpdateInput,
  AutoRoutingFamily,
} from "@t3tools/contracts/jones/accountRouting";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

type RoutingMethod =
  | typeof WS_METHODS.serverGetAccountRoutingPolicy
  | typeof WS_METHODS.serverPreviewAccountRouting
  | typeof WS_METHODS.serverUpdateAccountRoutingPolicy
  | typeof WS_METHODS.serverRearmAccountRouting;

async function call<Tag extends RoutingMethod>(
  environmentId: EnvironmentId,
  tag: Tag,
  input: EnvironmentRpcInput<Tag>,
  signal?: AbortSignal,
) {
  const atom = connectionAtomRuntime.atom(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      return yield* registry.run(environmentId, requestGuarded(tag, input));
    }).pipe(
      Effect.timeout(
        tag === WS_METHODS.serverGetAccountRoutingPolicy ||
          tag === WS_METHODS.serverRearmAccountRouting
          ? "10 seconds"
          : "55 seconds",
      ),
    ),
  );
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    ...(signal === undefined ? {} : { signal }),
    reportFailure: false,
    reportDefect: false,
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

export type RoutingStatus = typeof AccountRoutingStatus.Type;
export type RoutingPreview = typeof AccountRoutingPreview.Type;
export type RoutingAction = AccountRoutingUpdateInput["action"];

export const accountRoutingSettingsApi = {
  get(
    environmentId: EnvironmentId,
    family: AutoRoutingFamily,
    signal?: AbortSignal,
  ): Promise<RoutingStatus> {
    return call(environmentId, WS_METHODS.serverGetAccountRoutingPolicy, { family }, signal);
  },
  preview(
    environmentId: EnvironmentId,
    input: AccountRoutingPreviewInput,
    signal?: AbortSignal,
  ): Promise<RoutingPreview> {
    return call(environmentId, WS_METHODS.serverPreviewAccountRouting, input, signal);
  },
  update(environmentId: EnvironmentId, input: AccountRoutingUpdateInput): Promise<RoutingStatus> {
    return call(environmentId, WS_METHODS.serverUpdateAccountRoutingPolicy, input);
  },
  rearm(
    environmentId: EnvironmentId,
    input: typeof AccountRoutingRearmInput.Type,
  ): Promise<RoutingStatus> {
    return call(environmentId, WS_METHODS.serverRearmAccountRouting, input);
  },
};
