import {
  darwinCleanupTimeoutMs,
  resolveDarwinDetachTimeoutMs,
} from "../../cloud/qualifiedDarwinRuntime.ts";
import type { PreparationJob } from "./protocol.ts";

export function preparationCancellationBudget(job: PreparationJob, env: NodeJS.ProcessEnv) {
  if (job.kind !== "stage" || job.host.platform !== "darwin")
    return { workerHardExitMs: 20_000, supervisorGraceMs: 30_000 };

  const cleanupTimeoutMs = darwinCleanupTimeoutMs(resolveDarwinDetachTimeoutMs(env));
  // Scratch removal and durable result publication follow native cleanup.
  const workerHardExitMs = cleanupTimeoutMs + 30_000;
  return { workerHardExitMs, supervisorGraceMs: workerHardExitMs + 15_000 };
}
