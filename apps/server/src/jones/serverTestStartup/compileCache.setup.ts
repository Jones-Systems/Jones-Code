// Workers start with Node's compile cache on (compileCacheEnv.ts), so later workers reuse V8 code
// for Vitest's runtime and every setup file. Tests must not see that variable; enableCompileCache()
// covers runs that bypass the config. NODE_DISABLE_COMPILE_CACHE (V8 coverage) still wins, and an
// existing NODE_COMPILE_CACHE directory is kept.
import * as NodeModule from "node:module";
import { removeInjectedCompileCacheEnv } from "./compileCacheEnv.ts";

removeInjectedCompileCacheEnv(process.env);
NodeModule.enableCompileCache();
