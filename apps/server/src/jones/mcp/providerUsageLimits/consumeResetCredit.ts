import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type {
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";

import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import { UsageLimitSources } from "../../../usage/UsageLimitSources.ts";

const withUsageLimits = (
  result: ProviderConsumeResetCreditResult,
  usageLimits: ServerProviderUsageLimits | undefined,
) =>
  usageLimits === undefined
    ? {
        ...result,
        ...(result.outcome === "reset" && result.warning === undefined
          ? {
              warning:
                "The reset was applied, but updated limits are unavailable. Refresh to check.",
            }
          : {}),
      }
    : { ...result, usageLimits };

/** The drivers and hub service own redemption, including serialization and readback refresh. */
export const consumeResetCredit = Effect.fnUntraced(function* (
  input: ProviderConsumeResetCreditInput,
  readBack = false,
) {
  if ("sourceId" in input) {
    const sources = yield* UsageLimitSources;
    const result = yield* sources.consumeResetCredit(input);
    if (!readBack) return result;
    const snapshot = (yield* sources.current).find((source) => source.id === input.sourceId);
    return withUsageLimits(
      result,
      snapshot?.accounts.find((account) => account.id === input.accountId)?.usageLimits,
    );
  }

  const { instanceId, creditId, binding } = input;
  const instances = yield* ProviderInstanceRegistry;
  const instance = yield* instances.getInstance(instanceId);
  const setupError = (detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation: "consume-reset-credit",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  if (instance === undefined || !instance.enabled) {
    return yield* setupError(
      instance === undefined ? "Provider instance not found." : "This provider is disabled.",
    );
  }
  if (instance.consumeResetCredit === undefined) {
    return yield* setupError("This provider does not bank reset credits.");
  }

  const outcome = yield* instance
    .consumeResetCredit(creditId, binding)
    .pipe(Effect.mapError((error) => setupError(error.detail, error)));
  return readBack
    ? withUsageLimits({ outcome }, (yield* instance.snapshot.getSnapshot).usageLimits)
    : { outcome };
});
