// Each server test file runs in a new worker that compiles the same dependency graph again.
// V8's code cache lets later workers skip that. NODE_DISABLE_COMPILE_CACHE (set by Vitest for V8
// coverage) still wins, and an existing NODE_COMPILE_CACHE directory is kept.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- runs before any Effect runtime exists.
import * as NodeModule from "node:module";

NodeModule.enableCompileCache();
