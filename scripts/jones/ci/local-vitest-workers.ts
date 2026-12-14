import * as NodeOS from "node:os";

const defaults = Symbol.for("jones-code.localVitestWorkers");
type WorkerDefaults = { maxWorkers?: number };

export function localVitestWorkers({
  argv = process.argv,
  env = process.env,
  parallelism = NodeOS.availableParallelism,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vitest config resolves before any application runtime exists.
  platform = process.platform,
  includesMobile = false,
  invocation = globalThis as { [defaults]?: WorkerDefaults },
} = {}): WorkerDefaults {
  if (!/(?:^|[\\/])vitest(?:\.m?js)?$/.test(argv[1] ?? "") || argv[2] !== "run") {
    return {};
  }

  // Vitest requires equal worker counts in a group. Share the first decision
  // across separately bundled configs, even if a later config loads .env.
  if (invocation[defaults]) return invocation[defaults];

  // A worker that starts Vitest must not multiply the parent pool's concurrency.
  if (env.VITEST_POOL_ID !== undefined) {
    invocation[defaults] = { maxWorkers: 1 };
  } else if (
    env.VITEST_MAX_WORKERS !== undefined ||
    includesMobile ||
    (env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT !== "self-hosted") ||
    (platform !== "darwin" && (env.CI !== undefined || env.GITHUB_ACTIONS !== undefined))
  ) {
    invocation[defaults] = {};
  } else {
    invocation[defaults] = {
      maxWorkers: platform === "darwin" ? 1 : Math.max(1, Math.floor(parallelism() / 2)),
    };
  }
  return invocation[defaults];
}
