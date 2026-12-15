// oxlint-disable effecttsgo/node-builtin-import -- Synthetic bundle, authority files and CLI pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
  initializeNativeStoreAuthority,
  nativeStoreAuthorityPaths,
  readNativeStoreAuthorityState,
} from "../../environment/nativeStoreAuthorityPersistence.ts";
import { executeNativeAuthorityTransition } from "./nativeAuthorityTransition.ts";

const command = "__jones-native-authority-transition";
const candidate = { version: "1.2.3", sourceSha: "a".repeat(40), sourceTree: "b".repeat(40) };
type Runtime = Parameters<typeof executeNativeAuthorityTransition>[1];

function fixtureRoot() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-native-transition-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return NodeFS.realpathSync(root);
}

function fixture() {
  const root = fixtureRoot();
  const baseDir = NodePath.join(root, "home");
  const directory = NodePath.join(baseDir, "native-store-authority");
  const userdata = NodePath.join(baseDir, "userdata");
  const databasePath = NodePath.join(userdata, "statev2.sqlite");
  const identity = NodePath.join(userdata, "environment-id");
  NodeFS.mkdirSync(userdata, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(identity, "native-transition\n", { mode: 0o600 });
  NodeFS.writeFileSync(databasePath, "SQLite format 3\0", { mode: 0o600 });

  const contents = NodePath.join(root, "jones-updates/incoming/Jones Code.app/Contents");
  const execPath = NodePath.join(contents, "MacOS/Jones Code");
  const archive = NodePath.join(contents, "Resources/app.asar");
  NodeFS.mkdirSync(NodePath.dirname(execPath), { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(NodePath.dirname(archive), { mode: 0o700 });
  NodeFS.writeFileSync(execPath, "synthetic executable", { mode: 0o700 });
  NodeFS.writeFileSync(archive, "synthetic archive", { mode: 0o600 });
  const runtime: Runtime = {
    execPath,
    argv: [execPath, NodePath.join(archive, "apps/server/dist/bin.mjs"), command],
    build: {
      version: "1.2.3",
      jonesSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: "a".repeat(40),
        tree: "b".repeat(40),
      },
    },
    authorityDirectory: undefined,
    electron: "44.4.2",
    load: (id) => {
      if (id !== "original-fs") throw new Error("Unexpected Electron module");
      return NodeFS;
    },
  };
  const request = {
    protocol: 1,
    operation: "fence",
    baseDir,
    databasePath,
    environmentId: "native-transition",
    candidate,
  };
  const execute = (body: unknown, overrides?: Partial<Runtime>) =>
    executeNativeAuthorityTransition(Buffer.from(JSON.stringify(body)), {
      ...runtime,
      ...overrides,
    });
  return { directory, identity, archive, runtime, request, execute };
}

describe("native rollback authority command", () => {
  it("fences once and advances only the exact guard from the relocated candidate", () => {
    const { directory, request, execute } = fixture();
    const initial = initializeNativeStoreAuthority(directory, request.environmentId);
    const result = execute(request);
    expect(result).toMatchObject({
      protocol: 1,
      operation: "fence",
      guard: {
        kind: "fenced",
        environmentId: request.environmentId,
        authorityNamespace: initial.authority_namespace,
        storeGeneration: 1,
      },
    });
    expect(readNativeStoreAuthorityState(directory).state).toBe("fenced");
    expect(() => execute(request)).toThrow();
    if (!("guard" in result)) throw new Error("Missing restore guard");
    const advance = { ...request, operation: "advance", guard: result.guard };
    expect(() =>
      execute({ ...advance, guard: { ...result.guard, recordSha256: "0".repeat(64) } }),
    ).toThrow();
    expect(readNativeStoreAuthorityState(directory).state).toBe("fenced");
    expect(execute(advance)).toEqual({
      protocol: 1,
      operation: "advance",
      state: "advanced",
      authorityNamespace: initial.authority_namespace,
      storeGeneration: 2,
    });
    expect(() => execute(advance)).toThrow();
    expect(readNativeStoreAuthorityState(directory)).toMatchObject({
      state: "active",
      store_generation: 2,
    });
  });

  it("keeps an absent record absent through restore", () => {
    const { directory, request, execute } = fixture();
    const guard = { kind: "absent" };
    expect(execute(request)).toEqual({ protocol: 1, operation: "fence", guard });
    expect(execute({ ...request, operation: "advance", guard })).toEqual({
      protocol: 1,
      operation: "advance",
      state: "absent",
    });
    expect(NodeFS.existsSync(nativeStoreAuthorityPaths(directory).statePath)).toBe(false);
  });

  it.each([
    { protocol: 2 },
    { extra: true },
    { guard: { kind: "absent" } },
    { operation: "advance" },
    { operation: "advance", guard: { kind: "absent", extra: true } },
    { environmentId: "wrong" },
    { baseDir: "relative" },
    { authorityDirectory: "/untrusted" },
    { candidate: { ...candidate, version: "other" } },
    { candidate: { ...candidate, sourceSha: "c".repeat(40) } },
    { candidate: { ...candidate, sourceTree: "c".repeat(40) } },
    { candidate: { ...candidate, appPath: "/untrusted" } },
  ])("refuses an unbound request before touching authority files %j", (change) => {
    const { directory, request, execute } = fixture();
    expect(() => execute({ ...request, ...change })).toThrow();
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it("refuses the legacy database even when it is an owned regular file", () => {
    const { directory, request, execute } = fixture();
    const databasePath = NodePath.join(request.baseDir, "userdata/state.sqlite");
    NodeFS.writeFileSync(databasePath, "SQLite format 3\0", { mode: 0o600 });
    expect(() => execute({ ...request, databasePath })).toThrow();
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it("refuses a missing stamp, extra arguments, or another entry point", () => {
    const { directory, request, runtime, execute } = fixture();
    expect(() => execute(request, { build: { version: candidate.version } })).toThrow();
    expect(() => execute(request, { argv: [...runtime.argv, "extra"] })).toThrow();
    expect(() =>
      execute(request, { argv: [runtime.execPath, "/shadow/bin.mjs", command] }),
    ).toThrow();
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it("uses the server's configured authority directory across both transitions", () => {
    const { directory, request, execute } = fixture();
    const separate = NodePath.join(request.baseDir, "custom-authority");
    const runtime = { authorityDirectory: `  ${separate}  ` };
    initializeNativeStoreAuthority(separate, request.environmentId);
    const result = execute(request, runtime);
    if (!("guard" in result)) throw new Error("Missing restore guard");
    expect(readNativeStoreAuthorityState(separate).state).toBe("fenced");
    expect(
      execute({ ...request, operation: "advance", guard: result.guard }, runtime),
    ).toMatchObject({
      state: "advanced",
      storeGeneration: 2,
    });
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it("uses the default for blank settings and refuses backups, user data and symlinks", () => {
    const { directory, request, execute } = fixture();
    const link = NodePath.join(request.baseDir, "linked-authority");
    initializeNativeStoreAuthority(directory, request.environmentId);
    NodeFS.symlinkSync(directory, link);
    for (const authorityDirectory of [
      NodePath.join(request.baseDir, "runtime/db-backup/unsafe"),
      NodePath.join(request.baseDir, "userdata/unsafe"),
      link,
    ]) {
      expect(() => execute(request, { authorityDirectory })).toThrow();
    }
    expect(readNativeStoreAuthorityState(directory).state).toBe("active");
    expect(execute(request, { authorityDirectory: "  " })).toMatchObject({
      guard: { kind: "fenced" },
    });
  });

  it("never falls back to Electron's virtual archive when original-fs is unavailable", () => {
    const { directory, request, execute } = fixture();
    expect(() =>
      execute(request, {
        load: () => {
          throw new Error("Raw archive access unavailable");
        },
      }),
    ).toThrow("Raw archive access unavailable");
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it.each([
    "binary",
    "archive-symlink",
    "archive-directory",
    "archive-mode",
    "base",
    "identity",
    "database",
  ])("refuses unsafe %s", (fault) => {
    const { directory, identity, archive, request, runtime, execute } = fixture();
    if (fault === "binary") NodeFS.chmodSync(runtime.execPath, 0o777);
    if (fault === "archive-symlink" || fault === "archive-directory") {
      NodeFS.unlinkSync(archive);
      if (fault === "archive-symlink") NodeFS.symlinkSync(request.databasePath, archive);
      else NodeFS.mkdirSync(archive, { mode: 0o700 });
    }
    if (fault === "archive-mode") NodeFS.chmodSync(archive, 0o666);
    if (fault === "base") NodeFS.chmodSync(request.baseDir, 0o777);
    if (fault === "identity") NodeFS.chmodSync(identity, 0o666);
    if (fault === "database") NodeFS.chmodSync(request.databasePath, 0o666);
    expect(() => execute(request)).toThrow();
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it("rejects invalid UTF-8 and excess bytes even when valid JSON follows", () => {
    const { directory, request, runtime } = fixture();
    const json = Buffer.from(JSON.stringify(request));
    for (const prefix of [Buffer.of(0xff), Buffer.alloc(16384, " ")]) {
      const input = Buffer.concat([prefix, json]);
      expect(() => executeNativeAuthorityTransition(input, runtime)).toThrow();
    }
    expect(NodeFS.existsSync(directory)).toBe(false);
  });

  it("routes malformed stdin through bin without starting the CLI or echoing the input", () => {
    const root = fixtureRoot();
    const entry = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));
    const result = NodeChildProcess.spawnSync(process.execPath, [entry, command], {
      cwd: root,
      env: { HOME: root, T3CODE_HOME: root, XDG_CACHE_HOME: root, NODE_NO_WARNINGS: "1" },
      input: '{"private":"sensitive fixture"} trailing',
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 16384,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Native authority transition refused; reconciliation required.\n");
    expect(NodeFS.readdirSync(root)).toEqual([]);
  });
});
