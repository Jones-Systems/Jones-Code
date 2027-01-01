import packageConfig from "../vite.package.config.ts";
import { defineConfig } from "vite-plus";
import { typecheckTask } from "../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

export default defineConfig({
  resolve: packageConfig.resolve!,
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    allowOnly: !process.env.CI,
    projects: [
      {
        extends: "../vite.config.ts",
        test: {
          name: "evals",
          isolate: false,
          maxWorkers: 1,
          // The MCP and workflow evals import much of the server. Node can load that
          // TypeScript directly, and these tests use neither vi.mock nor import.meta.vitest.
          experimental: { viteModuleRunner: false, nodeLoader: false },
        },
      },
    ],
  },
});
