import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderConsumeResetCreditInput } from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { requireMcpCapability } from "../../../mcp/McpInvocationContext.ts";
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

export const ProviderUsageLimitsHandlersLive = McpToolAccess.toLayer(ProviderUsageLimitsToolkit, {
  t3_provider_usage_limits: McpToolAccess.reads(
    ({
      providerInstanceId,
      refresh = false,
      includeExternalSources = providerInstanceId === undefined,
    }) =>
      Effect.gen(function* () {
        yield* requireUsageAccess;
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
          ({ instanceId }) => providerInstanceId === undefined || instanceId === providerInstanceId,
        );
        const redeemable = new Set(
          (yield* instances.listInstances)
            .filter((instance) => instance.enabled && instance.consumeResetCredit !== undefined)
            .map(({ instanceId }) => instanceId),
        );
        return {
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
      }),
    () => requireUsageAccess,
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
