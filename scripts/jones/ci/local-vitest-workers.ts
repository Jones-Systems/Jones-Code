import * as NodeOS from "node:os";

const defaults = Symbol.for("jones-code.localVitestWorkers");
type WorkerDefaults = { maxWorkers?: number };

export function localVitestWorkers({
  argv = process.argv,
  env = process.env,
  parallelism = NodeOS.availableParallelism,
  load = () => NodeOS.loadavg()[0] ?? 0,
  includesMobile = false,
  invocation = globalThis as { [defaults]?: WorkerDefaults },
} = {}): WorkerDefaults {
  if (!/(?:^|[\\/])vitest(?:\.m?js)?$/.test(argv[1] ?? "") || argv[2] !== "run") {
    return {};
  }

  // Vite bundles each config separately. Vitest requires equal worker counts
  // in a group, so share one decision within the CLI process. Mobile owns
  // its own config and doesn't participate, including in unfiltered root runs.
  if (invocation[defaults]) return invocation[defaults];
  // A later config can load .env into process.env after the first decision.
  if (
    env.CI !== undefined ||
    env.GITHUB_ACTIONS !== undefined ||
    env.VITEST_MAX_WORKERS !== undefined ||
    includesMobile
  ) {
    invocation[defaults] = {};
    return invocation[defaults];
  }

  // Leave a core for interactive work and split spare capacity with another
  // run that may start before the one-minute load reflects this one.
  const demand = load();
  const spare = parallelism() - 1 - (Number.isFinite(demand) ? Math.max(0, demand) : 0);
  const maxWorkers = env.VITEST_POOL_ID ? 1 : Math.max(1, Math.floor(spare / 2));
  invocation[defaults] = { maxWorkers };
  return invocation[defaults];
}
