import * as NodeModule from "node:module";
import * as NodeWorkerThreads from "node:worker_threads";

const { babelConfigPath, mobileConfigUrl, testPlatform } = NodeWorkerThreads.workerData;
const require = NodeModule.createRequire(mobileConfigUrl);
const babel = require("@babel/core");
const babelConfig = require(babelConfigPath)({ cache: () => {} });

const plugins = (babelConfig.plugins ?? []).map((plugin) =>
  babel.createConfigItem(plugin, { type: "plugin" }),
);
const presets = babelConfig.presets.map(([name, options]) =>
  babel.createConfigItem(
    [
      require.resolve(name),
      // Vite runs in Node; inline Babel helpers instead of Metro runtime imports.
      { ...options, enableBabelRuntime: false },
    ],
    { type: "preset" },
  ),
);

const baseOptions = {
  ...babelConfig,
  plugins,
  presets,
  babelrc: false,
  configFile: false,
  sourceMaps: true,
  caller: {
    name: "metro",
    bundler: "metro",
    platform: testPlatform,
    isDev: false,
    isServer: false,
    isNodeModule: false,
    supportsStaticESM: true,
    supportsReactCompiler: true,
  },
};

// oxlint-disable unicorn/require-post-message-target-origin -- Node worker ports accept no target origin.
NodeWorkerThreads.parentPort?.on("message", ({ id, filename, code }) => {
  try {
    const result = babel.transformSync(code, {
      ...baseOptions,
      filename,
    });
    NodeWorkerThreads.parentPort.postMessage({
      id,
      code: result?.code ?? null,
      map: result?.map ?? null,
    });
  } catch (error) {
    NodeWorkerThreads.parentPort.postMessage({
      id,
      error:
        error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
    });
  }
});
// oxlint-enable unicorn/require-post-message-target-origin
