// oxlint-disable effecttsgo/node-builtin-import -- the Vitest config reads this before any Effect runtime exists.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Records the compile cache directory the server's Vitest config gave its workers. */
export const INJECTED_COMPILE_CACHE_ENV = "JONES_SERVER_TEST_COMPILE_CACHE";

/**
 * Turns on Node's default compile cache as each worker starts. A setup file's enableCompileCache()
 * misses Vitest's runtime and the base setup files' `effect` imports. Leaves a configured or
 * disabled cache alone; compileCache.setup.ts removes both variables before tests run.
 */
export const serverTestCompileCacheEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  if (env.NODE_COMPILE_CACHE !== undefined || env.NODE_DISABLE_COMPILE_CACHE !== undefined) {
    return {};
  }
  const directory = NodePath.join(NodeOS.tmpdir(), "node-compile-cache");
  return { NODE_COMPILE_CACHE: directory, [INJECTED_COMPILE_CACHE_ENV]: directory };
};

/** Removes the variables serverTestCompileCacheEnv added; the running process keeps its cache. */
export const removeInjectedCompileCacheEnv = (env: Record<string, string | undefined>) => {
  const injected = env[INJECTED_COMPILE_CACHE_ENV];
  if (injected === undefined) return;
  if (env.NODE_COMPILE_CACHE === injected) delete env.NODE_COMPILE_CACHE;
  delete env[INJECTED_COMPILE_CACHE_ENV];
};
