import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import * as Schema from "effect/Schema";
import {
  JonesOperationNotSentError,
  type JonesAction,
} from "@t3tools/client-runtime/jones/updates";
import type { JonesExecutorHost } from "@t3tools/client-runtime/jones/updates/executor";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { jonesUpdates } from "../updates/jonesUpdates";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentScopeAccess } from "../../state/session";
import { requestConfirmDialog } from "../../confirmDialog";
import { hasOperationReadScope, installPlanServices, requestInstallPlan } from "./services";
import { validateOperationEvidence } from "@t3tools/client-runtime/jones/install-plan";
import { chooseRecoveryPolicy } from "./recoveryReview";
import { pendingJonesOperationIds, reconcileJonesExecution } from "./execution";
import type { WebReviewAuthority } from "./webReviewAuthority";
import { webJonesJournal, reconcileNativeJonesDuty } from "./executionJournal";
import { runJonesOperation } from "./production";

const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

export function connectionExecutorHost(
  environmentId: EnvironmentId,
  readLatest: JonesExecutorHost["readLatest"],
  legacy: (input: JonesAction) => ReturnType<JonesExecutorHost["legacy"]>,
  authority?: WebReviewAuthority,
): JonesExecutorHost {
  return {
    readLatest,
    legacy: (input) => {
      if (!readLatest().canOperate)
        throw new Error("This control no longer authorizes the action.");
      return legacy(input);
    },
    confirm: (message) =>
      authority === undefined
        ? Promise.resolve(requestConfirmDialog(message)).then((result) => result ?? false)
        : authority.wait(async () => (await requestConfirmDialog(message)) ?? false, false),
    start: async (input, beforeSend) => {
      if (!readLatest().canOperate) throw new JonesOperationNotSentError({});
      const binding = installPlanServices();
      const receipt = await runJonesOperation(environmentId, {
        action: "operationStart",
        input,
        ...(beforeSend === undefined ? {} : { beforeSend }),
      });
      if (!("operationId" in receipt)) throw new Error("Operation acceptance is not confirmed.");
      if (
        binding !== undefined &&
        hasOperationReadScope(binding.services, environmentId) &&
        input.correlation !== undefined &&
        validateOperationEvidence(input, receipt)
      )
        await requestInstallPlan(
          {
            type: "report",
            planId: input.correlation.planId,
            environmentId,
            operationId: input.operationId,
            evidence: { kind: "receipt", receipt },
          },
          binding,
        );
      return receipt;
    },
    preflight: async (input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        jonesUpdates.operation,
        { environmentId, input: { action: "recoveryPreflight", input } },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag !== "Success" || !("binding" in result.value))
        throw new Error("Recovery preflight is unavailable.");
      return result.value;
    },
    chooseRecovery: (input) =>
      authority === undefined
        ? chooseRecoveryPolicy(input)
        : authority.wait(() => chooseRecoveryPolicy(input), null),
  };
}
/** Resolves false when some outstanding request got no exact answer. */
export async function readUnresolvedJonesExecution(environmentId: EnvironmentId): Promise<boolean> {
  await webJonesJournal.load();
  let answered = true;
  const native = webJonesJournal
    .getSnapshot()
    .duties.find((d) => d.environmentId === environmentId && d.kind === "native");
  if (native?.native !== undefined) {
    const result = await requestInstallPlan({ type: "read", commandId: native.native.commandId });
    answered = await reconcileNativeJonesDuty(result);
  }
  const canRead = () =>
    readEnvironmentScopeAccess(environmentId, AuthOrchestrationReadScope).status === "granted";
  const readBatch = async (batch: readonly string[]): Promise<"read" | "split" | "stop"> => {
    if (!canRead()) return "stop";
    const result = await runAtomCommand(
      appAtomRegistry,
      jonesUpdates.operation,
      {
        environmentId,
        input: {
          action: "operationRead",
          input: { environmentId, operationIds: batch },
          beforeSend: canRead,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Failure" && isEnvironmentInternalError(squashAtomCommandFailure(result)))
      return "split";
    if (result._tag !== "Success" || !("receipts" in result.value)) return "stop";
    const { receipts } = result.value;
    if (
      receipts.length !== batch.length ||
      receipts.some((entry, index) => entry.operationId !== batch[index])
    )
      return "stop";
    for (const exact of receipts) {
      if (!canRead()) return "stop";
      if (exact.receipt?.operationId === exact.operationId)
        await reconcileJonesExecution(environmentId, exact.receipt, { ledgerRead: true });
      else answered = false;
    }
    return "read";
  };

  const operationIds = pendingJonesOperationIds(environmentId);
  for (let offset = 0; offset < operationIds.length; offset += 32) {
    const batch = operationIds.slice(offset, offset + 32);
    const result = await readBatch(batch);
    if (result === "stop") return false;
    if (result === "read") continue;
    if (batch.length === 1) answered = false;
    // One unreadable ledger entry can fail the entire batch. Read each ID independently.
    else
      for (const id of batch) {
        const single = await readBatch([id]);
        if (single === "stop") return false;
        if (single === "split") answered = false;
      }
  }
  return answered;
}
