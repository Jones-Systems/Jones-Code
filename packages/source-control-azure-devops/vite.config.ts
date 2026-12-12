import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import baseConfig from "../../vite.config.ts";
import packageJson from "./package.json" with { type: "json" };

const { projects: _rootProjects, ...baseTest } = baseConfig.test ?? {};

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  resolve: { ...baseConfig.resolve },
  test: {
    ...baseTest,
    isolate: false,
    maxWorkers: 1,
    // Load the shared contracts graph directly with Node's TypeScript support.
    experimental: { viteModuleRunner: false },
  },
});
