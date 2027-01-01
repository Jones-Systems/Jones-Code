import packageConfig from "../../vite.package.config.ts";
import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

export default defineConfig({
  resolve: packageConfig.resolve!,
  run: {
    tasks: {
      ...packageConfig.run!.tasks!,
      "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]),
    },
  },
  test: {
    allowOnly: !process.env.CI,
    projects: [
      {
        extends: "../../vite.config.ts",
        test: {
          name: "source-control-tanstack-source",
          isolate: false,
          maxWorkers: 1,
          // Load the shared contracts graph directly with Node's TypeScript support.
          experimental: { viteModuleRunner: false },
        },
      },
    ],
  },
});
