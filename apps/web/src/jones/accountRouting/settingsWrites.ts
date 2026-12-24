import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  AccountRoutingControlError,
  type AutoRoutingFamily,
} from "@t3tools/contracts/jones/accountRouting";
import * as Schema from "effect/Schema";
import { readEnvironment, type EnvironmentPresentation } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";

import {
  accountRoutingSettingsApi,
  type RoutingAction,
  type RoutingPreview,
  type RoutingStatus,
} from "./settingsApi";
import {
  isBurnAction,
  mapBurnAccounts,
  routingAccountKey,
  type RoutingContext,
} from "./settingsModel";

export type RoutingTarget = {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly context: RoutingContext | undefined;
};

export type RoutingWriteResult = RoutingTarget &
  (
    | { readonly state: "applying" }
    | { readonly state: "applied"; readonly status: RoutingStatus }
    | { readonly state: "conflict"; readonly revision?: number }
    | { readonly state: "unreachable"; readonly writeIssued: boolean }
    | { readonly state: "rejected"; readonly message: string }
    | { readonly state: "readOnly" | "unsupported" | "missingContext" | "unverifiedAccount" }
  );

const isControlError = Schema.is(AccountRoutingControlError);

function unavailableRoutingTarget(
  environment: EnvironmentPresentation | null,
  target: RoutingTarget,
): RoutingWriteResult | undefined {
  if (environment?.connection.phase !== "connected")
    return { ...target, state: "unreachable", writeIssued: false };
  if (environment.serverConfig?.environment.capabilities.accountAutoRouting !== true)
    return { ...target, state: "unsupported" };
  if (
    !readEnvironmentScope(target.id, AuthSettingsWriteScope) ||
    !readEnvironmentScope(target.id, AuthOrchestrationReadScope)
  )
    return { ...target, state: "readOnly" };
  return undefined;
}

export async function writeRoutingTarget(input: {
  readonly family: AutoRoutingFamily;
  readonly target: RoutingTarget;
  readonly origin: RoutingTarget;
  readonly originRevision: number;
  readonly preview: () => Promise<RoutingPreview | undefined>;
  readonly syncAccounts: boolean;
  readonly action: RoutingAction;
}): Promise<RoutingWriteResult> {
  const { family, target, origin, originRevision, preview, syncAccounts, action } = input;
  const unavailable = unavailableRoutingTarget(readEnvironment(target.id), target);
  if (unavailable) return unavailable;
  let writeIssued = false;
  try {
    const local = target.id === origin.id;
    if (action.type === "attest" || action.type === "revokeAttestation") {
      if (!local || !readEnvironmentScope(target.id, AuthProvidersManageScope))
        return { ...target, state: "readOnly" };
      if (action.type === "attest" && !target.context)
        return { ...target, state: "missingContext" };
    }
    const expectedRevision = local
      ? originRevision
      : (await accountRoutingSettingsApi.get(target.id, family)).revision;
    let resolvedAction = action;
    if (isBurnAction(action)) {
      if (!origin.context || !target.context) return { ...target, state: "missingContext" };
      if (syncAccounts) {
        const [source, remote] = await Promise.all([
          preview(),
          local
            ? undefined
            : accountRoutingSettingsApi.preview(target.id, { family, ...target.context }),
        ]);
        const destination = local ? source : remote;
        if (!source || !destination) return { ...target, state: "unverifiedAccount" };
        if (destination.policyRevision !== expectedRevision)
          return { ...target, state: "conflict", revision: destination.policyRevision };
        const verified = new Set(destination.candidates?.map((entry) => entry.accountKey));
        let unverified = false;
        resolvedAction = mapBurnAccounts(action, (alias) => {
          const key = routingAccountKey(source, alias);
          if (!key || !verified.has(key)) unverified = true;
          return key ?? alias;
        });
        if (unverified) return { ...target, state: "unverifiedAccount" };
      }
    }

    writeIssued = true;
    const updated =
      resolvedAction.type === "rearm"
        ? await accountRoutingSettingsApi.rearm(target.id, {
            family,
            ruleId: resolvedAction.ruleId,
            expectedRevision,
          })
        : await accountRoutingSettingsApi.update(target.id, {
            family,
            expectedRevision,
            action: resolvedAction,
            ...(target.context !== undefined &&
            (isBurnAction(resolvedAction) ||
              resolvedAction.type === "exclude" ||
              resolvedAction.type === "attest")
              ? { context: target.context }
              : {}),
          });
    return { ...target, state: "applied", status: updated };
  } catch (error) {
    if (isControlError(error)) {
      if (error.code === "revision_conflict")
        return {
          ...target,
          state: "conflict",
          ...(error.actualRevision === undefined ? {} : { revision: error.actualRevision }),
        };
      return { ...target, state: "rejected", message: error.message };
    }
    return { ...target, state: "unreachable", writeIssued };
  }
}
