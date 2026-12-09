import {
  darwinCleanupTimeoutMs,
  resolveDarwinDetachTimeoutMs,
} from "../../cloud/qualifiedDarwinRuntime.ts";
import type { PreparationJob } from "./protocol.ts";

export function preparationCancellationBudget(job: PreparationJob, env: NodeJS.ProcessEnv) {
  const darwinStage = job.kind === "stage" && job.host.platform === "darwin";
  const workerHardExitMs = darwinStage
    ? Math.max(20_000, darwinCleanupTimeoutMs(resolveDarwinDetachTimeoutMs(env)) + 5_000)
    : 20_000;
  return { workerHardExitMs, supervisorGraceMs: workerHardExitMs + 10_000 };
}
