import * as NodeOS from "node:os";

const defaults = Symbol.for("jones-code.localVitestWorkers");
type WorkerDefaults = { maxWorkers?: number };
type BrowserWorkerDefaults = {
  maxWorkers?: number;
  sequence?: { groupOrder: number };
};
type PlaywrightLaunchDefaults = {
  launchOptions?: { args: string[] };
};

// Keep hosted Linux browser concurrency bounded inside one Chromium process so a
// 4-vCPU / 16 GiB runner does not exhaust memory or drop the Vitest RPC socket.
const HOSTED_LINUX_MAX_BROWSER_WORKERS = 2;
// Distinct from default groupOrder 0 (unit) and apps/desktop's groupOrder 1 so
// unit fork workers finish before Chromium opens parallel contexts, including in
// repo-root Vitest runs.
const HOSTED_LINUX_BROWSER_GROUP_ORDER = 2;

function isVitestRun(argv: readonly string[]): boolean {
  return /(?:^|[\\/])vitest(?:\.m?js)?$/.test(argv[1] ?? "") && argv[2] === "run";
}

function isHostedGitHubActions(env: NodeJS.ProcessEnv): boolean {
  return env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT !== "self-hosted";
}

export function localVitestWorkers({
  argv = process.argv,
  env = process.env,
  parallelism = NodeOS.availableParallelism,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vitest config resolves before any application runtime exists.
  platform = process.platform,
  includesMobile = false,
  invocation = globalThis as { [defaults]?: WorkerDefaults },
} = {}): WorkerDefaults {
  if (!isVitestRun(argv)) {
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
    isHostedGitHubActions(env) ||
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

export function hostedLinuxBrowserWorkers({
  argv = process.argv,
  env = process.env,
  parallelism = NodeOS.availableParallelism,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vitest config resolves before any application runtime exists.
  platform = process.platform,
} = {}): BrowserWorkerDefaults {
  if (
    !isVitestRun(argv) ||
    platform !== "linux" ||
    !isHostedGitHubActions(env) ||
    env.VITEST_POOL_ID !== undefined ||
    env.VITEST_MAX_WORKERS !== undefined
  ) {
    return {};
  }
  return {
    maxWorkers: Math.min(
      HOSTED_LINUX_MAX_BROWSER_WORKERS,
      Math.max(1, Math.floor(parallelism() / 2)),
    ),
    sequence: { groupOrder: HOSTED_LINUX_BROWSER_GROUP_ORDER },
  };
}

export function webBrowserChromiumLaunchOptions({
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Vitest config resolves before any application runtime exists.
  platform = process.platform,
} = {}): PlaywrightLaunchDefaults {
  if (platform !== "linux") {
    return {};
  }
  return {
    launchOptions: {
      args: [
        // Avoid small /dev/shm exhaustion in Linux containers and hosted runners.
        "--disable-dev-shm-usage",
        // Headless Linux runners lack hardware GPUs; avoid GPU-process overhead and crashes.
        "--disable-gpu",
      ],
    },
  };
}
