import type { ServerSelfUpdateError } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  isServiceLauncherRejected,
  type ServiceLauncherClientError,
} from "../../cloud/serviceLauncherClient.ts";
import type { OperationBinding, OperationReconciliation } from "./launcherOperation.ts";

type HandoffOutcome = "accepted" | "rejected";

export function correlatedLauncherRejection(operationId: string | undefined, cause: unknown) {
  return operationId !== undefined &&
    isServiceLauncherRejected(cause) &&
    cause.operationId === operationId
    ? { operationId, reason: cause.reason }
    : undefined;
}

const receiptIsAbsent = (operationId: string, receipt: OperationReconciliation) =>
  receipt.operationId === operationId &&
  receipt.state === "absent" &&
  receipt.updateId === undefined &&
  receipt.binding === undefined;

/** What the launcher's durable receipts prove about one operation, if anything. */
const receiptOutcome = (
  operationId: string,
  receipt: OperationReconciliation,
  expected: OperationBinding | undefined,
): HandoffOutcome | undefined => {
  if (receipt.operationId !== operationId) return undefined;
  if (receipt.updateId !== undefined)
    return receipt.updateId === operationId ? "accepted" : undefined;
  if (["pending", "committed", "rolled-back"].includes(receipt.state)) return "accepted";
  if (receipt.state !== "rejected") return undefined;
  const actual = receipt.binding;
  return expected === undefined ||
    (actual !== undefined &&
      actual.environmentId === expected.environmentId &&
      actual.currentVersion === expected.currentVersion &&
      actual.expectedInstalledSource === expected.expectedInstalledSource &&
      actual.targetSource === expected.targetSource &&
      actual.stagedHandle === expected.stagedHandle)
    ? "rejected"
    : undefined;
};

/**
 * Reopen only after durable rejection or a refusal followed by readable native absence.
 * A receipt showing acceptance wins over a rejection reply. Reservations, missing answers and
 * unreadable receipts keep the fence held while proof can still arrive.
 */
export const awaitHandoffOutcome = Effect.fn("HandoffOutcome.awaitHandoffOutcome")(
  function* (input: {
    readonly operationId: string | undefined;
    readonly cause: Cause.Cause<ServerSelfUpdateError>;
    readonly reconcile: (operationId: string) => Effect.Effect<OperationReconciliation>;
    readonly binding?: OperationBinding;
    /** Absent when the launcher cannot report outcomes. */
    readonly query?: (
      operationId: string,
    ) => Effect.Effect<
      { readonly outcome: "accepted" | "rejected" | "unknown" },
      ServiceLauncherClientError
    >;
  }): Effect.fn.Return<HandoffOutcome> {
    const operationId = input.operationId;
    const rejection = Option.getOrUndefined(Cause.findErrorOption(input.cause))?.cause;
    const refused =
      isServiceLauncherRejected(rejection) &&
      (rejection.operationId === undefined || rejection.operationId === operationId);
    if (operationId === undefined) return refused ? "rejected" : yield* Effect.never;
    for (let delay = 1_000; ; delay = Math.min(delay * 2, 30_000)) {
      const receipt = yield* input.reconcile(operationId);
      const proven = receiptOutcome(operationId, receipt, input.binding);
      if (proven !== undefined) return proven;
      if (refused && receiptIsAbsent(operationId, receipt)) return "rejected";
      if (input.query !== undefined) {
        const answer = yield* input
          .query(operationId)
          .pipe(Effect.orElseSucceed(() => ({ outcome: "unknown" as const })));
        if (answer.outcome === "accepted") return "accepted";
        if (answer.outcome === "rejected") {
          const readback = yield* input.reconcile(operationId);
          const final = receiptOutcome(operationId, readback, input.binding);
          if (final !== undefined) return final;
          if (receiptIsAbsent(operationId, readback)) return "rejected";
        }
      } else if (!refused) {
        return yield* Effect.never;
      }
      yield* Effect.sleep(Duration.millis(delay));
    }
  },
);
