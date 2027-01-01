import { serverBundlePackProfile } from "../../scripts/jones/direct-producers/server-pack-profile.ts";
import * as NodeURL from "node:url";
import {
  computeBuildPlaceholder,
  serverComputeBuildIdentity,
} from "../../scripts/jones/serverParallelism/buildIdentity.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown embeds the server assets and Pi extension as source text.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown needs the asset path when it reads this config.
import * as NodePath from "node:path";
import { defineConfig, mergeConfig } from "vite-plus";

import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version.ts";
import baseConfig from "../../vite.config.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";
import rootPackageJson from "../../package.json" with { type: "json" };
import packageJson from "./package.json" with { type: "json" };
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";
import { serverTestCompileCacheEnv } from "./src/jones/serverTestStartup/compileCacheEnv.ts";

// NSIS install time tracks file count, not bytes.
import { seaAssets } from "../../scripts/jones/serverParallelism/seaAssets.ts";
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

export { shouldBundleCliDependency };

const sourceDir = NodePath.join(import.meta.dirname, "src");
// Vitest also loads this config. Walking src here makes every cached test task
// depend on unrelated files. Read the embedded assets only when packing the CLI.
const readServerAssets = () =>
  Object.fromEntries(
    NodeFS.globSync("**/*.raw.{html,js,mjs,cjs}", { cwd: sourceDir })
      .sort()
      .map((file) => [
        file.replaceAll("\\", "/"),
        NodeFS.readFileSync(NodePath.join(sourceDir, file), "utf8"),
      ]),
  );

const repoEnv = loadRepoEnv();
const serverManifestPath = NodePath.join(import.meta.dirname, "package.json");
const buildVersion =
  process.env.APP_VERSION?.trim() ||
  resolveTaggedSourceVersion(NodePath.join(import.meta.dirname, "../.."), packageJson.version);
const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./.test(buildVersion) ? "nightly" : "latest";
// Official release workflows set the telemetry channel; local builds and forks use "dev".
const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev"];
const telemetryChannel = process.env.T3CODE_TELEMETRY_CHANNEL?.trim() || "dev";
if (!TELEMETRY_CHANNELS.includes(telemetryChannel)) {
  throw new Error(
    `T3CODE_TELEMETRY_CHANNEL must be one of ${TELEMETRY_CHANNELS.join(", ")}, got "${telemetryChannel}".`,
  );
}

// tsdown SEA needs one chunk (sourcemaps count) and Node >=25.7, so package separately.
// "bundle" and "compute" emit the embedded entries. "1" builds dist-exe/t3 from the bootstrap.
// TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
// "bootstrap" stops at bin.mjs for scripts/cli.ts to inject (linux-arm64).
const packMode = process.env.T3CODE_PACK_EXE;
const packBootstrap = packMode === "1" || packMode === "bootstrap";
const packCompute = packMode === "compute";
const packExecutable = packBootstrap || packCompute || packMode === "bundle";
const cliAssetDir = process.env.T3CODE_CLI_ASSET_DIR ?? "";
if (packExecutable && !cliAssetDir) throw new Error("Build the executable with build:exe.");
// TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
// No linux-arm64: --build-sea output cannot load on 16/64 KiB page kernels, so it builds natively.
const bundledOfficeEngines = new Set<string>();
const SEA_TARGETS = {
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "win-arm64": { platform: "win", arch: "arm64" },
  "win-x64": { platform: "win", arch: "x64" },
} as const;
const packExecutableTarget = process.env.T3CODE_PACK_EXE_TARGET?.trim();
const cliNodeVersion = rootPackageJson.engines.node;
if (packExecutable && !packExecutableTarget && process.versions.node !== cliNodeVersion) {
  throw new Error(
    `Native CLI executables must be built with Node ${cliNodeVersion}; running ${process.versions.node}.`,
  );
}
if (packExecutableTarget && !Object.hasOwn(SEA_TARGETS, packExecutableTarget)) {
  throw new Error(
    `T3CODE_PACK_EXE_TARGET must be one of ${Object.keys(SEA_TARGETS).join(", ")}, got "${packExecutableTarget}".`,
  );
}
const packExecutableTargets = packExecutableTarget
  ? [
      {
        ...SEA_TARGETS[packExecutableTarget as keyof typeof SEA_TARGETS],
        nodeVersion: cliNodeVersion,
      },
    ]
  : undefined;

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting them would make this config a container.
const { projects: _rootTestProjects, ...baseTestConfig } = baseConfig.test ?? {};
// Workspace cache configuration is invalid on a package config.
const { run: _rootRunConfig, ...basePackageConfig } = baseConfig;

export default mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    run: {
      tasks: {
        "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]),
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@t3tools/web#build"],
          cache: false,
        },
      },
    },
    pack: {
      plugins: [
        {
          name: "t3code:source-build-version",
          load(id) {
            if (NodePath.resolve(id) !== serverManifestPath) return;
            return {
              code: JSON.stringify({ ...packageJson, version: buildVersion }),
              moduleType: "json",
            };
          },
        },
        serverComputeBuildIdentity(NodeURL.fileURLToPath(new URL("../../", import.meta.url)), {
          packExecutable,
          packExecutableTarget,
          telemetryChannel,
          cliBuildChannel,
          repoEnv,
        }),
        {
          // T3 always launches the user's Copilot CLI. The SDK's in-process runtime is unused, and
          // it imports koffi, which a single executable cannot load.
          name: "t3code:copilot-in-process-runtime",
          load: {
            filter: { id: /copilot-sdk[\\/]dist[\\/]ffiRuntimeHost\.js$/ },
            handler: () => ({ code: "export const FfiRuntimeHost = undefined;", moduleType: "js" }),
          },
        },
        {
          // The web client beside the bundle already ships these engines.
          name: "t3code:office-engines",
          transform: {
            filter: { id: /@betteroffice/, code: /_bg\.wasm/ },
            handler: (source) => ({
              map: null,
              code: source.replaceAll(
                /new URL\("\.\/generated\/(?:edit\/)?((?:docx_edit|pptx_wasm|xlsx_wasm)_bg)\.wasm",import\.meta\.url\)/g,
                (_, engine: string) => {
                  bundledOfficeEngines.add(engine);
                  const assets = 'new URL("./client/assets/",import.meta.url)';
                  return `new URL(process.getBuiltinModule("node:fs").readdirSync(${assets}).find((name)=>name.startsWith("${engine}-")),${assets})`;
                },
              ),
            }),
          },
          buildEnd() {
            // The compute worker reads no documents.
            if (!packBootstrap && !packCompute && bundledOfficeEngines.size !== 3)
              this.error("BetterOffice changed how it locates its engines.");
          },
        },
      ],
      // SEA embeds one entry; expose the workers as hidden subcommands.
      // Desktop precompiles server.mjs. Shared chunks can also be named server-<hash>.mjs.
      entry: packBootstrap
        ? ["src/bin.ts"]
        : packCompute
          ? { serverComputeWorker: "src/jones/serverCompute/worker.ts" }
          : packExecutable
            ? ["src/binMain.ts"]
            : ["src/bin.ts", "src/claude-history-worker.ts", "src/server.ts"],
      outDir: packBootstrap
        ? "dist-exe"
        : packCompute
          ? NodePath.join(cliAssetDir, "compute")
          : packExecutable
            ? cliAssetDir
            : serverBundlePackProfile.outDir,
      sourcemap: !packExecutable,
      // V8 keeps every loaded module's source resident.
      minify: true,
      clean: serverBundlePackProfile.clean,
      outputOptions: {
        // One non-ASCII character makes V8 store a chunk's whole source as UTF-16.
        charset: "ascii",
        keepNames: true,
        // The SEA main can only resolve built-ins; bin.ts serves the CLI's chunks from SEA assets.
        // The compute worker is its own SEA asset, so it stays one file without chunks.
        ...(packBootstrap || packCompute ? { codeSplitting: false } : {}),
      },
      ...(packMode === "1"
        ? {
            exe: {
              fileName: "t3",
              outDir: "dist-exe",
              ...(packExecutableTargets ? { targets: packExecutableTargets } : {}),
              // Node SEA useCodeCache breaks import(), which the server needs.
              seaConfig: {
                useCodeCache: false,
                // The bootstrap loads the embedded CLI with require(esm).
                execArgv: ["--require-module"],
                assets: seaAssets(cliAssetDir),
              },
            },
          }
        : {}),
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
      deps: {
        // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
        alwaysBundle: shouldBundleCliDependency,
        neverBundle: (id: string) =>
          (packBootstrap && id === "./binMain.ts") || isExternalCliDependency(id),
        onlyBundle: false,
      },
      banner: {
        js: `#!/usr/bin/env node\n// jones-server-compute-build:${computeBuildPlaceholder}\n`,
      },
      define: {
        __JONES_SERVER_COMPUTE_BUILD_ID__: JSON.stringify(computeBuildPlaceholder),
        get __T3CODE_SERVER_ASSETS__() {
          return JSON.stringify(readServerAssets());
        },
        get __T3CODE_PI_MCP_EXTENSION__() {
          return JSON.stringify(
            NodeFS.readFileSync(
              new URL("../../packages/provider-pi/src/server/mcpExtension.ts", import.meta.url),
              "utf8",
            ),
          );
        },
        __T3CODE_BUILD_CHANNEL__: JSON.stringify(cliBuildChannel),
        __T3CODE_TELEMETRY_CHANNEL__: JSON.stringify(telemetryChannel),
        __T3CODE_BUILD_RELAY_URL__: JSON.stringify(repoEnv.T3CODE_RELAY_URL?.trim() ?? ""),
        __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(
          repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() ?? "",
        ),
        __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: JSON.stringify(
          repoEnv.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() ?? "",
        ),
      },
    },
    test: {
      // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes.
      fileParallelism: false,
      sequence: { sequencer: WeightedShardSequencer },
      // Workers start with Node's compile cache on; compileCache.setup.ts removes it from test env.
      env: serverTestCompileCacheEnv(process.env),
      // Test processes of one run share the migration template captured by the first to migrate.
      globalSetup: ["./src/jones/serverTestStartup/migrationTemplateStore.globalSetup.ts"],
      setupFiles: [
        // Before the other server setup files; it removes the compile cache variables above.
        "./src/jones/serverTestStartup/compileCache.setup.ts",
        "./src/testUtils/gitConfig.setup.ts",
        "./src/testUtils/managedServiceEnv.setup.ts",
        "./src/jones/serverTestStartup/migrationTemplate.setup.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
