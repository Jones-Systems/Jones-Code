import { defineConfig } from "vite-plus";
import { typecheckTask } from "../scripts/jones/tsrs/task-cache.ts";
import baseConfig from "../vite.config.ts";
import packageJson from "./package.json" with { type: "json" };

const { projects: _rootProjects, ...baseTest } = baseConfig.test ?? {};

export default defineConfig({
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  resolve: { ...baseConfig.resolve },
  test: {
    ...baseTest,
    isolate: false,
    maxWorkers: 1,
    // The MCP and workflow evals import much of the server. Node can load that
    // TypeScript directly, and these tests use neither vi.mock nor import.meta.vitest.
    experimental: { viteModuleRunner: false, nodeLoader: false },
  },
});
