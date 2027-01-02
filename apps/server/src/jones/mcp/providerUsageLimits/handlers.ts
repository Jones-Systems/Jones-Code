import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderConsumeResetCreditInput,
  type ServerProviderResetCredits,
  type ServerProviderUsageLimits,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  McpInvocationContext,
  type McpInvocationScope,
  requireMcpCapability,
} from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { UsageLimitSources } from "../../../usage/UsageLimitSources.ts";
import { consumeResetCredit } from "./consumeResetCredit.ts";
import { ProviderUsageLimitsToolkit } from "./tools.ts";

// Keep the MCP argument schema flat for discovery and environment routing.
const decodeCreditTarget = Schema.decodeUnknownEffect(ProviderConsumeResetCreditInput, {
  onExcessProperty: "error",
});

const requireUsageAccess = requireMcpCapability("orchestration").pipe(
  Effect.mapError(
    (error) => new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
  ),
);

type UsageLimitsSuccess = Tool.Success<
  typeof ProviderUsageLimitsToolkit.tools.t3_provider_usage_limits
>;

const isEmptyResetCredits = (resetCredits: ServerProviderResetCredits): boolean =>
  resetCredits.availableCount === 0 &&
  resetCredits.unconfirmed === undefined &&
  (resetCredits.options === undefined || resetCredits.options.length === 0) &&
  resetCredits.nextCreditId === undefined &&
  resetCredits.nextExpiresAt === undefined;

const slimUsageLimits = (limits: ServerProviderUsageLimits): ServerProviderUsageLimits => {
  const { credentialFingerprint: _fingerprint, resetCredits, ...rest } = limits;
  return resetCredits !== undefined && !isEmptyResetCredits(resetCredits)
    ? { ...rest, resetCredits }
    : rest;
};

const slimSourceAccount = (account: UsageLimitSourceAccount): UsageLimitSourceAccount => {
  const { models, ...rest } = account;
  return {
    ...rest,
    ...(models !== undefined && models.length > 0 ? { models } : {}),
    usageLimits: slimUsageLimits(account.usageLimits),
  };
};

const slimExternalSource = (source: UsageLimitSourceSnapshot): UsageLimitSourceSnapshot => ({
  ...source,
  accounts: source.accounts.map(slimSourceAccount),
});

const slimForThreadCaller = (
  result: UsageLimitsSuccess,
  providerInstanceId: ProviderInstanceId | undefined,
): UsageLimitsSuccess => {
  const keepDisabled = providerInstanceId !== undefined;
  const providers: Array<UsageLimitsSuccess["providers"][number]> = [];
  let disabledOmitted = result.disabledOmitted ?? 0;
  for (const provider of result.providers) {
    if (!keepDisabled && !provider.enabled) {
      disabledOmitted += 1;
      continue;
    }
    providers.push(
      provider.usageLimits == null
        ? provider
        : { ...provider, usageLimits: slimUsageLimits(provider.usageLimits) },
    );
  }
  const { disabledOmitted: _existingDisabledOmitted, ...rest } = result;
  return {
    ...rest,
    providers,
    ...(!keepDisabled && disabledOmitted > 0 ? { disabledOmitted } : {}),
    externalSources: result.externalSources.map(slimExternalSource),
  };
};

const slimForScope = (
  scope: McpInvocationScope,
  providerInstanceId: ProviderInstanceId | undefined,
  result: UsageLimitsSuccess,
): UsageLimitsSuccess =>
  scope.thread === undefined ? result : slimForThreadCaller(result, providerInstanceId);

export const ProviderUsageLimitsHandlersLive = McpToolAccess.toLayer(ProviderUsageLimitsToolkit, {
  t3_provider_usage_limits: McpToolAccess.afterForwarding(
    McpToolAccess.reads(
      ({
        providerInstanceId,
        refresh = false,
        includeExternalSources = providerInstanceId === undefined,
      }) =>
        Effect.gen(function* () {
          yield* requireUsageAccess;
          const scope = yield* McpInvocationContext;
          const registry = yield* ProviderRegistry;
          const instances = yield* ProviderInstanceRegistry;
          const sources = yield* UsageLimitSources;
          if (refresh) {
            yield* Effect.all(
              [
                registry.refreshUsageLimits(providerInstanceId),
                providerInstanceId === undefined && includeExternalSources
                  ? sources.refresh
                  : Effect.void,
              ],
              { concurrency: "unbounded", discard: true },
            );
          }

          const providers = (yield* registry.getProviders).filter(
            ({ instanceId }) =>
              providerInstanceId === undefined || instanceId === providerInstanceId,
          );
          const redeemable = new Set(
            (yield* instances.listInstances)
              .filter((instance) => instance.enabled && instance.consumeResetCredit !== undefined)
              .map(({ instanceId }) => instanceId),
          );
          const result: UsageLimitsSuccess = {
            refreshed: refresh,
            providers: providers.map(
              ({ instanceId, driver, displayName, enabled, status, usageLimits }) => ({
                instanceId,
                driver,
                displayName,
                enabled,
                status,
                canConsumeResetCredit: enabled && redeemable.has(instanceId),
                usageLimits,
              }),
            ),
            externalSources: includeExternalSources ? yield* sources.current : [],
          };
          return slimForScope(scope, providerInstanceId, result);
        }),
      () => requireUsageAccess,
    ),
    ({ providerInstanceId }, _environmentId, result) =>
      Effect.map(McpInvocationContext, (scope) => slimForScope(scope, providerInstanceId, result)),
  ),
  t3_provider_consume_reset_credit: McpToolAccess.writesEnvironment((params, check) =>
    Effect.gen(function* () {
      const target = yield* decodeCreditTarget(params).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Pass instanceId with optional creditId, or sourceId, accountId and creditId.",
            }),
        ),
      );
      yield* check;
      return yield* consumeResetCredit(target, true).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail }),
        ),
      );
    }),
  ),
});
