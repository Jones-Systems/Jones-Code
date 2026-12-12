import { defineConfig } from "vite-plus";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";

guardLaptopTests("vite");

// Astro reads astro.config.mjs.
export default defineConfig({
  run: {
    tasks: {
      build: {
        command:
          "node scripts/stage-install-scripts.mjs && astro build && node scripts/copy-docs.mjs",
        dependsOn: ["@t3tools/docs#build"],
        // Vite+ passes a cached task only the env it lists. stats.ts reads both.
        cache: { env: ["T3CODE_GITHUB_STARS"], untrackedEnv: ["GITHUB_TOKEN"] },
      },
      // `astro check` regenerates .astro/*.d.ts and then reads them, which
      // keeps a task out of the cache. Its real inputs are tracked as usual.
      typecheck: {
        command: "astro check",
        cache: { input: [{ auto: true }, "!.astro/**"] },
      },
    },
  },
});
