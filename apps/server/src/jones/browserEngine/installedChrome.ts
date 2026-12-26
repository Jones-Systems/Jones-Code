// oxlint-disable effecttsgo/node-builtin-import -- Launch adapter used by the Promise-based browser pool.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, BrowserType, CDPSession, Page } from "playwright-core";

import { presentAsChrome } from "../../preview/ServerBrowserContexts.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);

export interface InstalledChrome {
  readonly executable: string;
  readonly version: string;
}

type LaunchType = Pick<BrowserType, "launch" | "launchPersistentContext">;
type Brand = { readonly brand: string; readonly version: string };

const plistString = (plist: string, key: string) =>
  new RegExp(`<key>${key}</key>\\s*<string>([\\d.]+)</string>`).exec(plist)?.[1];

const MAC_APPS = [
  "/Applications/Google Chrome.app",
  NodePath.join(NodeOS.homedir(), "Applications", "Google Chrome.app"),
];

/** Read again for each launch, because Chrome updates itself in place. macOS only so far. */
export const findInstalledChrome = async (
  platform: NodeJS.Platform,
  apps: ReadonlyArray<string> = MAC_APPS,
): Promise<InstalledChrome | null> => {
  if (platform !== "darwin") return null;
  for (const app of apps) {
    const executable = NodePath.join(app, "Contents", "MacOS", "Google Chrome");
    try {
      await NodeFSP.access(executable, NodeFSP.constants.X_OK);
      const plist = await NodeFSP.readFile(NodePath.join(app, "Contents", "Info.plist"), "utf8");
      const version = plistString(plist, "CFBundleShortVersionString");
      if (version) return { executable, version };
    } catch {
      continue;
    }
  }
  return null;
};

const launchManagerName = () =>
  new Promise<string>((resolve) => {
    NodeChildProcess.execFile(
      "/bin/launchctl",
      ["managername"],
      { timeout: 1500, maxBuffer: 1024 },
      (error, stdout) => resolve(error ? "" : stdout.trim()),
    );
  });

// A background login may have Chrome installed but no desktop for the setup window.
export const findManagedChrome = async (
  platform: NodeJS.Platform,
  managerName = launchManagerName,
  find = findInstalledChrome,
) => {
  if (platform !== "darwin" || (await managerName().catch(() => "")) !== "Aqua") return null;
  return find(platform, ["/Applications/Google Chrome.app"]);
};

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// Keep a direct parent/child chain. A dead server reparents the launcher even if its
// PID is immediately reused. Only signal the child we spawned, never a looked-up PID.
const superviseChrome = `
const [server, executable, ...args] = process.argv.slice(1);
if (process.ppid !== Number(server)) process.exit(1);
const pipe = args.includes("--remote-debugging-pipe");
const chrome = require("node:child_process").spawn(executable, args, {
  stdio: pipe ? ["inherit", "inherit", "inherit", 3, 4] : "inherit",
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
});
if (pipe) {
  // Only Chrome should hold the Playwright pipes open.
  const fs = require("node:fs");
  fs.closeSync(3);
  fs.closeSync(4);
}
const timer = setInterval(() => {
  if (process.ppid !== Number(server)) {
    clearInterval(timer);
    chrome.kill("SIGTERM");
  }
}, 500);
process.on("SIGTERM", () => chrome.kill("SIGTERM"));
chrome.once("exit", (code) => {
  clearInterval(timer);
  process.exitCode = code ?? 1;
});
`;

export const watchdogScript = (executable: string, serverPid: number) => `#!/bin/sh
ELECTRON_RUN_AS_NODE=1 exec ${quote(process.execPath)} -e ${quote(superviseChrome)} -- ${serverPid} ${quote(executable)} "$@"
`;

const nativeBrands = new Map<string, ReadonlyArray<Brand>>();

/** Chrome keeps its own brands beside `--user-agent` but drops every detailed hint. */
const learnBrands = async (version: string, newPage: () => Promise<Page>) => {
  if (nativeBrands.has(version)) return;
  const page = await newPage();
  try {
    // Client hints need a secure page; this one loads without a network.
    await page.goto("chrome://version");
    const brands = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            readonly navigator: { readonly userAgentData?: { readonly brands: Array<Brand> } };
          }
        ).navigator.userAgentData?.brands,
    );
    if (brands?.length) nativeBrands.set(version, brands);
  } finally {
    await page.close();
  }
};

export const chromeMetadata = (
  brands: ReadonlyArray<Brand>,
  version: string,
  host: { readonly arch: string; readonly platformVersion: string },
) => {
  const major = version.split(".")[0];
  return {
    brands: brands.map((entry) => ({ ...entry })),
    fullVersionList: brands.map(({ brand, version: value }) => ({
      brand,
      version: value === major ? version : `${value}.0.0.0`,
    })),
    platform: "macOS",
    platformVersion: host.platformVersion,
    architecture: host.arch.startsWith("arm") ? "arm" : "x86",
    bitness: "64",
    model: "",
    mobile: false,
    wow64: false,
    formFactors: ["Desktop"],
  };
};

let macVersion: Promise<string> | undefined;
const macProductVersion = () =>
  (macVersion ??= NodeFSP.readFile("/System/Library/CoreServices/SystemVersion.plist", "utf8").then(
    (plist) => plistString(plist, "ProductVersion") ?? "",
    () => "",
  ));

/** Restores the hints installed Chrome really has. Other browsers keep the upstream identity. */
export const presentEngine = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
) => {
  const { product, userAgent } = await cdp.send("Browser.getVersion");
  const version = /^Chrome\/([\d.]+)$/.exec(product)?.[1];
  const brands = version && nativeBrands.get(version);
  if (!version || !brands) return presentAsChrome(cdp, host);
  await cdp.send("Emulation.setUserAgentOverride", {
    userAgent,
    userAgentMetadata: chromeMetadata(brands, version, {
      arch: host.arch,
      platformVersion: await macProductVersion(),
    }),
  });
};

interface LaunchOptions {
  readonly args?: ReadonlyArray<string>;
  readonly ignoreDefaultArgs?: boolean | ReadonlyArray<string>;
  readonly env?: Record<string, string | undefined>;
}

/** Keeps the upstream launch, including its automation masking, apart from what only the shell needs. */
export const installedChromeLaunch = (
  options: LaunchOptions,
  chrome: InstalledChrome,
  crashDir: string,
) => ({
  args: [
    ...(options.args ?? [])
      .filter((arg) => arg !== "--disable-gpu")
      .map((arg) =>
        arg.startsWith("--user-agent=")
          ? arg.replace(/Chrome\/\d+/, `Chrome/${chrome.version.split(".")[0]}`)
          : arg,
      ),
    // Otherwise Chrome starts Google's updater after 30 seconds, which holds its pipes for minutes.
    "--disable-updater-scheduler",
  ],
  ignoreDefaultArgs: [
    ...(Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs : []),
    "--enable-unsafe-swiftshader",
  ],
  // Chrome ignores the profile folder here and would write into the person's own Chrome folder.
  env: { ...options.env, BREAKPAD_DUMP_LOCATION: crashDir } as Record<string, string>,
});

export const managedChromeLaunch = (
  options: LaunchOptions,
  chrome: InstalledChrome,
  crashDir: string,
) => {
  const launch = installedChromeLaunch(options, chrome, crashDir);
  return {
    ...launch,
    headless: false,
    timeout: 15_000,
    args: [...launch.args, "--headless=new"],
    ignoreDefaultArgs: [
      ...new Set([
        ...launch.ignoreDefaultArgs,
        "--enable-automation",
        "--disable-extensions",
        "--use-mock-keychain",
        "--password-store=basic",
      ]),
    ],
  };
};

export const installedChromeType = (
  find: () => Promise<InstalledChrome>,
  crashDir: string,
  managed = false,
  chromium: () => LaunchType = () =>
    (requirePlaywright("playwright-core") as typeof import("playwright-core")).chromium,
): LaunchType => {
  const learn = async <A extends Browser | BrowserContext>(version: string, launched: A) => {
    await learnBrands(version, () => launched.newPage()).catch(() => undefined);
    return launched;
  };
  return {
    launch: async (options = {}) => {
      const chrome = await find();
      const browser = await chromium().launch({
        ...options,
        ...installedChromeLaunch(options, chrome, crashDir),
      });
      return learn(chrome.version, browser);
    },
    launchPersistentContext: async (directory, options = {}) => {
      const chrome = await find();
      const context = await chromium().launchPersistentContext(directory, {
        ...options,
        ...(managed ? managedChromeLaunch : installedChromeLaunch)(options, chrome, crashDir),
      });
      return learn(chrome.version, context);
    },
  };
};
