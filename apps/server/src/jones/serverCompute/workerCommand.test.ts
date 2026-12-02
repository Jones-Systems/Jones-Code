// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Synthetic Node process, pipe and clock fixtures exercise the actual ownership boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { expect, it } from "vite-plus/test";
import { COMPILE_CACHE_ENV, minimalWorkerEnvironment } from "./workerCommand.ts";
import { decodeBootstrap, type Bootstrap } from "./protocol.ts";
import { ProcessSlot } from "./processSlot.ts";

it("does not inherit provider credentials, arbitrary loader hooks or broad NODE_OPTIONS", () => {
  const input = {
    PATH: "/bin",
    HOME: "/synthetic",
    LANG: "en_US.UTF-8",
    NODE_OPTIONS: "--import=/untrusted/hook",
    ANTHROPIC_API_KEY: "fixture",
    OPENAI_API_KEY: "fixture",
    NODE_PATH: "/untrusted",
    NODE_COMPILE_CACHE: "/untrusted/cache",
  };
  expect(minimalWorkerEnvironment(input, false, false)).toEqual({
    PATH: "/bin",
    HOME: "/synthetic",
    LANG: "en_US.UTF-8",
    [COMPILE_CACHE_ENV]: "1",
  });
  expect(minimalWorkerEnvironment(input, true, false).NODE_OPTIONS).toBe(
    "--max-old-space-size=256",
  );
  expect(minimalWorkerEnvironment(input, false, true).ELECTRON_RUN_AS_NODE).toBe("1");
});

it("applies the CLI compile-cache policy: same cache root, never for SEA, AppImage or a disabled cache", () => {
  const base = { PATH: "/bin", HOME: "/synthetic", XDG_CACHE_HOME: "/synthetic/xdg" };
  // The child resolves the same directory as the CLI, so the cache root travels with the marker.
  expect(minimalWorkerEnvironment(base, false, false)).toMatchObject({
    [COMPILE_CACHE_ENV]: "1",
    XDG_CACHE_HOME: "/synthetic/xdg",
  });
  expect(minimalWorkerEnvironment(base, false, true)[COMPILE_CACHE_ENV]).toBe("1");
  // The CLI treats an empty APPIMAGE as unset and caches, so the worker does too.
  expect(minimalWorkerEnvironment({ ...base, APPIMAGE: "" }, false, false)[COMPILE_CACHE_ENV]).toBe(
    "1",
  );
  // SEA has no separate modules to cache; AppImage paths change on every launch; Node's
  // NODE_DISABLE_COMPILE_CACHE wins over enableCompileCache, so the CLI never caches with it.
  for (const env of [
    minimalWorkerEnvironment(base, true, false),
    minimalWorkerEnvironment({ ...base, APPIMAGE: "/synthetic/t3.AppImage" }, false, true),
    minimalWorkerEnvironment({ ...base, NODE_DISABLE_COMPILE_CACHE: "1" }, false, false),
  ]) {
    expect(env[COMPILE_CACHE_ENV]).toBeUndefined();
    expect(env.XDG_CACHE_HOME).toBeUndefined();
    expect(env.APPIMAGE).toBeUndefined();
    expect(env.NODE_DISABLE_COMPILE_CACHE).toBeUndefined();
  }
});

it("has no bootstrap option for arbitrary PID, module, command, native cap or weaker fallback", () => {
  const boot = {
    version: 1,
    authorityId: "authority",
    slotId: 0,
    slotGeneration: 1,
    nonce: "nonce",
    build: "a".repeat(64),
  };
  for (const extra of [{ pid: 1 }, { module: "x" }, { fallback: true }, { workers: 1 }])
    expect(() => decodeBootstrap({ ...boot, ...extra })).toThrow();
});

// The source identity resolver needs a plain Node entry; Vitest's argv[1] is not the server entry.
async function sourceBuild(entry: string): Promise<string> {
  const resolver = new URL("./workerCommand.ts", import.meta.url).href;
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `process.argv[1]=${JSON.stringify(entry)};const {currentBuildIdentity}=await import(${JSON.stringify(resolver)});process.stdout.write(await currentBuildIdentity());`,
    ],
    { env: { PATH: process.env.PATH ?? "" }, timeout: 30_000 },
  );
  return stdout;
}

// Relative path, mtime and inode: a warm start that recompiled and rewrote every entry would keep
// the names but change these, so equality proves the entries were reused, not regenerated.
async function cacheEntries(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await NodeFSP.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    const stat = await NodeFSP.stat(path);
    found.push(`${NodePath.relative(directory, path)} ${stat.mtimeMs} ${stat.ino}`);
  }
  return found;
}

it("starts the real compute child from the CLI compile cache and retires each captured child", async () => {
  const scratch = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-compute-cache-test-")),
  );
  const entry = NodePath.resolve(import.meta.dirname, "../../bin.ts");
  const build = await sourceBuild(entry);
  const pids: number[] = [];
  try {
    const startWith = async (env: NodeJS.ProcessEnv, generation: number) => {
      const boot: Bootstrap = {
        version: 1,
        build,
        authorityId: "compile-cache-test",
        slotId: 0,
        slotGeneration: generation,
        nonce: `nonce-${generation}`,
      };
      const child = await ProcessSlot.start(
        {
          file: process.execPath,
          args: ["--max-old-space-size=256", entry, "__jones-server-compute"],
          env,
          build,
        },
        boot,
        async () => {},
        () => {},
      );
      pids.push(child.pid);
      await child.retire();
    };
    // Only the runner's PATH: an inherited APPIMAGE or NODE_DISABLE_COMPILE_CACHE would unmark the
    // child and make this test fail for a reason unrelated to the product.
    const synthetic = (name: string) => ({
      PATH: process.env.PATH,
      HOME: NodePath.join(scratch, name, "home"),
      XDG_CACHE_HOME: NodePath.join(scratch, name, "cache"),
    });
    // Without the parent's marker the child never writes a cache (the pre-change behavior).
    const uncached = minimalWorkerEnvironment(synthetic("uncached"), false, false);
    delete uncached[COMPILE_CACHE_ENV];
    await startWith(uncached, 1);
    await expect(
      NodeFSP.access(NodePath.join(scratch, "uncached", "cache", "t3code")),
    ).rejects.toThrow();
    // A marked child persists the worker module graph under the CLI's directory before readiness,
    // even though compute children always end by SIGKILL and never reach Node's exit-time flush.
    const cached = minimalWorkerEnvironment(synthetic("cached"), false, false);
    await startWith(cached, 2);
    const directory = NodePath.join(scratch, "cached", "cache", "t3code", "compile-cache");
    const first = await cacheEntries(directory);
    expect(first.length).toBeGreaterThan(10);
    // The next generation reuses the same cache instead of compiling into a new location.
    await startWith(cached, 3);
    expect((await cacheEntries(directory)).sort()).toEqual(first.sort());
    // Every captured child was reaped by retire(); none survives the test.
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
});
