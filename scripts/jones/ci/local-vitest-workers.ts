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
type ChromiumGcCdpSession = {
  send: (method: "HeapProfiler.collectGarbage") => Promise<unknown>;
  detach: () => Promise<unknown>;
};
type ChromiumGcContext<Page extends object> = {
  newCDPSession?: (page: Page) => Promise<ChromiumGcCdpSession>;
};
export type ChromiumGcCommandContext<Page extends object = object> = {
  context?: ChromiumGcContext<Page> | undefined;
  page: Page;
  testPath?: string | undefined;
};

// Keep hosted Linux browser concurrency bounded inside one Chromium process on
// larger hosted runners while matching Vitest's default (3) on 4-vCPU runners.
const HOSTED_LINUX_MAX_BROWSER_WORKERS = 3;
// Distinct from default groupOrder 0 (unit) and apps/desktop's groupOrder 1 so
// browser capping on >4-vCPU runners never collides in repo-root Vitest runs.
const HOSTED_LINUX_BROWSER_GROUP_ORDER = 2;
// Vitest's built-in Chromium GC only runs when `/tmp` has <4 GiB free, letting
// detached isolated-test iframes grow a reused renderer to ~2.2 GiB until it crashes.
// Collecting every 4 distinct test files per page keeps renderer RSS flat.
const DEFAULT_CHROMIUM_GC_EVERY_FILES = 4;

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
  const defaultWorkers = Math.max(1, parallelism() - 1);
  if (defaultWorkers <= HOSTED_LINUX_MAX_BROWSER_WORKERS) {
    return {};
  }
  return {
    maxWorkers: HOSTED_LINUX_MAX_BROWSER_WORKERS,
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

export function createPeriodicChromiumGc({
  everyFiles = DEFAULT_CHROMIUM_GC_EVERY_FILES,
}: {
  everyFiles?: number;
} = {}): <Page extends object>(commandContext: ChromiumGcCommandContext<Page>) => Promise<boolean> {
  const interval = Math.max(1, Math.floor(everyFiles));
  const lastTestPathByPage = new WeakMap<object, string>();
  const fileCountByPage = new WeakMap<object, number>();

  return async ({ context, page, testPath }) => {
    if (!testPath || typeof context?.newCDPSession !== "function") {
      return false;
    }
    if (lastTestPathByPage.get(page) === testPath) {
      return false;
    }
    lastTestPathByPage.set(page, testPath);
    const seen = (fileCountByPage.get(page) ?? 0) + 1;
    fileCountByPage.set(page, seen);
    if (seen % interval !== 0) {
      return false;
    }
    let cdp: ChromiumGcCdpSession | undefined;
    try {
      cdp = await context.newCDPSession(page);
      await cdp.send("HeapProfiler.collectGarbage");
      return true;
    } catch {
      // Best-effort heap reclamation; never fail a test if CDP is unavailable or closing.
      return false;
    } finally {
      await cdp?.detach().catch(() => {});
    }
  };
}
