// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makePreparationSupervisor,
  resolvePreparationWorkerCommand,
  preparedVerificationOptions,
} from "./preparation/supervisor.ts";
import type { ServiceLauncherClient } from "../../cloud/serviceLauncherClient.ts";
import { parseServiceState } from "../../cloud/serviceProtocol.ts";
import { currentQualifiedRuntimeBinding } from "../cloud/qualifiedRuntime.ts";
import { operationBinding, reconcileUpdateOperation } from "./launcherOperation.ts";
import {
  PlannedContinuityError,
  type PlannedUpdateContinuity,
  type PlannedUpdateProof,
} from "./PlannedUpdateContinuityService.ts";

export const activatePlannedUpdateContinuity = Effect.fn(
  "PlannedContinuityStartup.activatePlannedUpdateContinuity",
)(function* (input: {
  readonly baseDir: string;
  readonly dbPath: string;
  readonly launcher: ServiceLauncherClient["Service"];
  readonly continuity: PlannedUpdateContinuity["Service"];
}) {
  const outcome = input.launcher.qualifiedStartupOutcome;
  if (
    !input.launcher.managed ||
    input.launcher.qualifiedOperations !== true ||
    input.launcher.currentVersion === undefined ||
    outcome === undefined ||
    (outcome.status !== "committed" && outcome.status !== "rolled-back")
  )
    return;
  const version = input.launcher.currentVersion;
  const command = resolvePreparationWorkerCommand({
    isExecutable: yield* HostProcess.IsExecutable,
    execPath: yield* HostProcess.ExecutablePath,
    entryPath: (yield* HostProcess.Arguments)[1],
  });
  const preparation =
    command === undefined
      ? undefined
      : makePreparationSupervisor({
          baseDir: input.baseDir,
          cacheRoot: NodePath.join(input.baseDir, "runtime", "jones-actions"),
          command,
          env: yield* HostProcess.Environment,
        });
  const proof = yield* Effect.tryPromise({
    try: async (): Promise<PlannedUpdateProof> => {
      const baseDir = await NodeFSP.realpath(input.baseDir);
      const state = parseServiceState(
        await NodeFSP.readFile(NodePath.join(baseDir, "runtime", "service-state.json"), "utf8"),
      );
      const update = state?.update;
      if (
        state?.activeVersion !== version ||
        update?.id !== outcome.id ||
        update.status !== outcome.status ||
        update.qualified === undefined
      )
        throw new Error("Current native update generation differs from the startup outcome.");
      const native = await reconcileUpdateOperation(baseDir, outcome.id, update);
      if (native.state !== outcome.status)
        throw new Error("Native operation outcome is not proven.");
      const current = await currentQualifiedRuntimeBinding(
        baseDir,
        version,
        undefined,
        preparedVerificationOptions(preparation),
      );
      if (current.dbPath !== (await NodeFSP.realpath(input.dbPath)))
        throw new Error("Running database differs from planned update binding.");
      return {
        operationId: outcome.id,
        outcome: outcome.status,
        binding: operationBinding(update.qualified),
        current,
      };
    },
    catch: (cause) => new PlannedContinuityError({ cause }),
  });
  yield* input.continuity.activate(proof);
});
