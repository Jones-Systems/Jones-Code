import * as Effect from "effect/Effect";

import type { OrchestratorV2Shape } from "../../orchestration-v2/Orchestrator.ts";

/** Default remote-command and startup ports for synthetic orchestration services. */
export type UnusedCorePorts = Pick<
  OrchestratorV2Shape,
  "remoteSendReceipts" | "followUpCommandOwner" | "recoverUsageLimitObligations"
>;

const unexpected = (port: string) => () =>
  Effect.die(
    new Error(
      `Unexpected call to the core port ${port} in this fixture. A test that exercises it needs the real owner on its database.`,
    ),
  );

/**
 * Ports for an `OrchestratorV2` mock whose test never reaches a linked peer.
 * These fixtures have no persisted recovery obligations. Remote commands still die on use.
 */
export function unusedCorePorts(): UnusedCorePorts {
  return {
    recoverUsageLimitObligations: Effect.void,
    remoteSendReceipts: {
      available: Effect.succeed(false),
      lookup: unexpected("remoteSendReceipts.lookup"),
      withSendCommit: unexpected("remoteSendReceipts.withSendCommit"),
      pruneBefore: unexpected("remoteSendReceipts.pruneBefore"),
      guardPreparation: unexpected("remoteSendReceipts.guardPreparation"),
    },
    followUpCommandOwner: {
      inParentTransaction: unexpected("followUpCommandOwner.inParentTransaction"),
      assertParentCaller: unexpected("followUpCommandOwner.assertParentCaller"),
      dispatch: unexpected("followUpCommandOwner.dispatch"),
    },
  };
}
