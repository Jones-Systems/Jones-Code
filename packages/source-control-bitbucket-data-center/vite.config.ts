import packageConfig from "../../vite.package.config.ts";
import { defineConfig } from "vite-plus";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import packageJson from "./package.json" with { type: "json" };

export default defineConfig({
  ...packageConfig,
  run: {
    tasks: {
      ...packageConfig.run!.tasks!,
      "tsrs:typecheck": typecheckTask(packageJson.scripts["typecheck:native"]),
    },
  },
});
