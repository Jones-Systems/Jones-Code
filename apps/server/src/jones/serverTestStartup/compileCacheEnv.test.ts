// oxlint-disable effecttsgo/node-builtin-import -- checks Node's process-wide compile cache state.
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  INJECTED_COMPILE_CACHE_ENV,
  removeInjectedCompileCacheEnv,
  serverTestCompileCacheEnv,
} from "./compileCacheEnv.ts";

const directory = NodePath.join(NodeOS.tmpdir(), "node-compile-cache");

describe("serverTestCompileCacheEnv", () => {
  it("starts workers with Node's default compile cache directory", () => {
    expect(serverTestCompileCacheEnv({ PATH: "/bin" })).toEqual({
      NODE_COMPILE_CACHE: directory,
      [INJECTED_COMPILE_CACHE_ENV]: directory,
    });
  });

  it("leaves a configured or disabled compile cache alone", () => {
    expect(serverTestCompileCacheEnv({ NODE_COMPILE_CACHE: "/elsewhere" })).toEqual({});
    expect(serverTestCompileCacheEnv({ NODE_DISABLE_COMPILE_CACHE: "1" })).toEqual({});
  });
});

describe("removeInjectedCompileCacheEnv", () => {
  it("removes only the variables the config injected", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/bin",
      ...serverTestCompileCacheEnv({}),
    };
    removeInjectedCompileCacheEnv(env);
    expect(env).toEqual({ PATH: "/bin" });
  });

  it("keeps a compile cache directory that something else replaced", () => {
    const env: Record<string, string | undefined> = {
      NODE_COMPILE_CACHE: "/elsewhere",
      [INJECTED_COMPILE_CACHE_ENV]: directory,
    };
    removeInjectedCompileCacheEnv(env);
    expect(env).toEqual({ NODE_COMPILE_CACHE: "/elsewhere" });
  });

  it("leaves an environment without the marker unchanged", () => {
    const env: Record<string, string | undefined> = { NODE_COMPILE_CACHE: directory };
    removeInjectedCompileCacheEnv(env);
    expect(env).toEqual({ NODE_COMPILE_CACHE: directory });
  });
});

describe("server test worker", () => {
  it("runs with the compile cache on and without the injected variables", () => {
    expect(process.env[INJECTED_COMPILE_CACHE_ENV]).toBeUndefined();
    if (process.env.NODE_DISABLE_COMPILE_CACHE === undefined) {
      expect(NodeModule.getCompileCacheDir()).toBeDefined();
    }
  });
});
