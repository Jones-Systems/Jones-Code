import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderConsumeResetCreditResult,
  ServerProviderUsageLimits,
  UsageLimitSourceConsumeResetCreditInput,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { UsageLimitSources } from "../../../usage/UsageLimitSources.ts";

const dependencies = [McpInvocationContext, ProviderInstanceRegistry, UsageLimitSources];
const { sourceId, accountId, creditId, binding } = UsageLimitSourceConsumeResetCreditInput.fields;
const { instanceId, driver, displayName, enabled, status, usageLimits } = ServerProvider.fields;

export const ProviderUsageLimitsToolkit = Toolkit.make(
  Tool.make("t3_provider_usage_limits", {
    description:
      "Read usage windows and reset credits (local/linked; refresh probes; external sources if unfiltered). Thread callers omit disabled providers unless providerInstanceId is set (disabledOmitted), internal fingerprints, and empty zero-credit metadata.",
    parameters: Schema.Struct({
      environmentId: OrchestratorMcpEnvironmentTarget,
      providerInstanceId: Schema.optional(ProviderInstanceId),
      refresh: Schema.optional(Schema.Boolean),
      includeExternalSources: Schema.optional(Schema.Boolean),
    }),
    success: Schema.Struct({
      refreshed: Schema.Boolean,
      providers: Schema.Array(
        Schema.Struct({
          instanceId,
          driver,
          displayName,
          enabled,
          status,
          usageLimits,
          canConsumeResetCredit: Schema.Boolean,
        }),
      ),
      disabledOmitted: Schema.optional(NonNegativeInt),
      externalSources: UsageLimitSourceSnapshots,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [...dependencies, ProviderRegistry],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_provider_consume_reset_credit", {
    description:
      "Redeeming a reset credit is irreversible and spends a banked account credit. Call only with explicit owner authorization. Check t3_provider_usage_limits with refresh: true first. Pass instanceId and optional creditId for a local provider, or sourceId, accountId and creditId for a hub, and the resetCredits.binding from the reading the owner approved. If it no longer matches, nothing is used: read again and ask the owner again. Never blindly retry an errored or unverified redemption.",
    parameters: Schema.Struct({
      environmentId: OrchestratorMcpEnvironmentTarget,
      instanceId: Schema.optional(ProviderInstanceId),
      sourceId: Schema.optional(sourceId),
      accountId: Schema.optional(accountId),
      creditId: Schema.optional(creditId),
      binding,
    }),
    success: Schema.Struct({
      ...ProviderConsumeResetCreditResult.fields,
      usageLimits: Schema.optional(ServerProviderUsageLimits),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [...dependencies, ThreadManagementService],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false),
);
