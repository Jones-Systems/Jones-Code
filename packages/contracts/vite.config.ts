import packageConfig from "../../vite.package.config.ts";
import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import packageJson from "./package.json" with { type: "json" };

export default defineConfig({
  resolve: packageConfig.resolve!,
  run: { tasks: { "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]) } },
  test: {
    allowOnly: !process.env.CI,
    projects: [
      {
        extends: "../../vite.config.ts",
        // Two forks reuse the schema imports without repeating setup on every core.
        test: { name: "contracts", isolate: false, maxWorkers: 2 },
      },
    ],
  },
});
