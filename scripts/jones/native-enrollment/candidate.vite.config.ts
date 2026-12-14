import { defineConfig, mergeConfig } from "vite-plus";
import baseConfig from "../../../vite.config.ts";

// Root project discovery would override this qualification's dedicated include set, and
// mergeConfig appends arrays, so the root include glob would widen it to every workspace test.
export default defineConfig(
  mergeConfig(
    { ...baseConfig, test: { ...baseConfig.test, projects: undefined, include: undefined } },
    {
      test: {
        fileParallelism: false,
        setupFiles: [new URL("./candidate.setup.ts", import.meta.url).pathname],
        include: [
          "apps/server/src/environment/nativeStoreAuthorityPersistence.test.ts",
          "packages/shared/src/nodeSqliteClient.test.ts",
        ],
      },
    },
  ),
);
