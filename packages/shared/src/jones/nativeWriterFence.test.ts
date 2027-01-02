// oxlint-disable effecttsgo/node-builtin-import -- Each child owns its process-lifetime lease and exits before fixture removal.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { nativeWriterLeasePaths } from "./nativeWriterFence.ts";

const moduleUrl = new URL("./nativeWriterFence.ts", import.meta.url).href;
// Every child imports the same TypeScript module. A file-owned compile cache
// lets later children reuse Node's type-stripped output instead of redoing it.
let childEnv: NodeJS.ProcessEnv = process.env;
let compileCache: string | undefined;

interface ChildResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function execAsync(
  command: string,
  args: readonly string[],
  options: { readonly timeout?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: options.timeout,
        maxBuffer: 1024 * 1024,
        env: options.env ?? childEnv,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ status: 0, signal: null, stdout, stderr });
          return;
        }
        if (error.killed) {
          reject(error);
          return;
        }
        const status = typeof error.code === "number" ? error.code : null;
        const signal = error.signal ?? null;
        if (status === null && signal === null) {
          reject(error);
          return;
        }
        resolve({ status, signal, stdout, stderr });
      },
    );
  });
}

async function execPython(
  args: readonly string[],
  options: { readonly timeout?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const result = await execAsync("python3", args, options);
  expect(result.status, result.stderr).toBe(0);
}

beforeAll(async () => {
  compileCache = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-native-fence-cc-"));
  childEnv = { ...process.env, NODE_COMPILE_CACHE: compileCache };
  // Warm the compile cache once before concurrent children start.
  const warm = await execAsync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(moduleUrl)});`],
    { timeout: 10000, env: childEnv },
  );
  expect(warm.status, warm.stderr).toBe(0);
});
afterAll(async () => {
  if (compileCache !== undefined) await NodeFSP.rm(compileCache, { recursive: true, force: true });
});
const inspectLock = String.raw`
import sqlite3, sys
expected = sys.argv[1]
for path in sys.argv[2:]:
    connection = sqlite3.connect(path, timeout=0, isolation_level=None)
    try:
        connection.execute('BEGIN EXCLUSIVE')
    except sqlite3.OperationalError as error:
        assert 'locked' in str(error), error
        assert expected == 'held'
    else:
        assert expected == 'free'
    finally:
        connection.close()
`;

async function fixture(body: (root: string, input: Record<string, unknown>) => Promise<void>) {
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-native-fence-"));
  const root = await NodeFSP.realpath(temporary);
  try {
    const profile = NodePath.join(root, "profile");
    const databasePath = NodePath.join(root, "userdata", "statev2.sqlite");
    await NodeFSP.mkdir(profile);
    await NodeFSP.mkdir(NodePath.dirname(databasePath));
    await NodeFSP.mkdir(NodePath.join(root, "runtime"));
    await NodeFSP.writeFile(databasePath, "opaque application state");
    const active = {
      protocol: 1,
      owner: "desktop",
      generation: "previous",
      transactionId: "bootstrap",
      home: root,
      databasePath,
      profile,
      environmentId: "fixture",
      version: "fixture-version",
      sourceSha: "a".repeat(40),
      sourceTree: "b".repeat(40),
    };
    await NodeFSP.writeFile(
      NodePath.join(root, "runtime", "jones-active-install.json"),
      JSON.stringify(active),
      { mode: 0o600 },
    );
    await body(root, {
      ...active,
      buildMetadata: {
        jonesSource: {
          repository: "Jones-Systems/Jones-Code",
          sha: active.sourceSha,
          tree: active.sourceTree,
        },
      },
    });
  } finally {
    if (process.env.NW_AUTHORITY_PREPARATION_EVIDENCE_DIR === undefined) {
      await NodeFSP.rm(temporary, { recursive: true, force: true });
      await expect(NodeFSP.lstat(temporary)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
}

function run(input: Record<string, unknown>, after = "", before = "") {
  return execAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const module = await import(${JSON.stringify(moduleUrl)});
     ${before}
     const input = ${JSON.stringify(input)};
     module.holdJonesNativeWriterFence(input);
     ${after}`,
    ],
    { timeout: 10000, env: childEnv },
  );
}

describe.concurrent("nativeWriterFence", () => {
  it("holds real Python writers until process exit and shares one connection across duplicate imports", async () =>
    fixture(async (root, input) => {
      const probe = `
      const childProcess = await import('node:child_process');
      const duplicate = await import(${JSON.stringify(moduleUrl + "?second-bundle")});
      duplicate.holdJonesNativeWriterFence(input);
      const paths = module.nativeWriterLeasePaths(input.home, input.profile).map((lease) => lease.path);
      childProcess.execFileSync('python3', ['-c', ${JSON.stringify(inspectLock)}, 'held', ...paths]);
    `;
      const result = await run(input, probe);
      expect(result.status, result.stderr).toBe(0);
      const leases = nativeWriterLeasePaths(root, String(input.profile)).map((lease) => lease.path);
      await execPython(["-c", inspectLock, "free", ...leases], { timeout: 5000 });
    }));

  it("publishes one stable lease identity when two first starts race", async () =>
    fixture(async (root, input) => {
      const children: NodeChildProcess.ChildProcess[] = [];
      try {
        const starts = [0, 1].map(() => {
          const child = NodeChildProcess.spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `const module = await import(${JSON.stringify(moduleUrl)});
           process.stdout.write('ready');
           await new Promise(resolve => process.stdin.once('data', resolve));
           process.stdin.destroy();
           module.holdJonesNativeWriterFence(${JSON.stringify(input)});`,
            ],
            { stdio: ["pipe", "pipe", "pipe"], timeout: 10000, env: childEnv },
          );
          children.push(child);
          const ready = new Promise<void>((resolve, reject) => {
            child.stdout.once("data", () => resolve());
            child.once("error", reject);
            child.once("exit", () => reject(new Error("Lease contender exited before admission.")));
          });
          const exited = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", (code) => resolve(code));
          });
          return { child, ready, exited };
        });
        await Promise.all(starts.map(({ ready }) => ready));
        for (const { child } of starts) child.stdin.end("start");
        const outcomes = await Promise.all(starts.map(({ exited }) => exited));
        // A contender that observes publication before its witness may fail closed.
        expect(outcomes).toContain(0);
        expect((await run(input)).status).toBe(0);
        for (const lease of nativeWriterLeasePaths(root, String(input.profile))) {
          const info = await NodeFSP.lstat(lease.path, { bigint: true });
          const witness = JSON.parse(await NodeFSP.readFile(`${lease.path}.identity.json`, "utf8"));
          expect(witness.inode).toBe(String(info.ino));
          expect(info.nlink).toBe(1n);
          expect(
            (await NodeFSP.readdir(NodePath.dirname(lease.path))).filter((name) =>
              name.endsWith(".pending"),
            ),
          ).toEqual([]);
        }
      } finally {
        await Promise.all(
          children.map(async (child) => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
            child.kill("SIGKILL");
            await closed;
          }),
        );
      }
    }));

  it.each([
    "shared-profile",
    "aliased-profile",
    "missing-profile",
    "dangling-profile-alias",
    "aliased-userdata",
    "missing-database-alias",
    "database-symlink",
    "missing-owner-manifest",
  ])("refuses %s from another home while Python owns native exclusive leases", async (fault) =>
    fixture(async (root, input) => {
      expect((await run(input)).status).toBe(0);
      const leases = nativeWriterLeasePaths(root, String(input.profile));
      const foreignHome = NodePath.join(root, "alternate-home");
      await NodeFSP.mkdir(foreignHome);
      let databasePath = NodePath.join(foreignHome, "userdata", "statev2.sqlite");
      let profile: string | undefined = String(input.profile);
      if (fault === "aliased-profile" || fault === "dangling-profile-alias") {
        profile = NodePath.join(foreignHome, "profile-alias");
        await NodeFSP.symlink(String(input.profile), profile, "dir");
      }
      if (fault === "missing-profile" || fault === "dangling-profile-alias")
        await NodeFSP.rename(String(input.profile), `${input.profile}.retained`);
      if (fault === "aliased-userdata" || fault === "missing-database-alias") {
        profile = undefined;
        await NodeFSP.symlink(
          NodePath.dirname(String(input.databasePath)),
          NodePath.dirname(databasePath),
          "dir",
        );
        if (fault === "missing-database-alias")
          await NodeFSP.rename(String(input.databasePath), `${input.databasePath}.retained`);
      }
      if (fault === "database-symlink") {
        profile = undefined;
        await NodeFSP.mkdir(NodePath.dirname(databasePath));
        await NodeFSP.symlink(String(input.databasePath), databasePath);
      }
      if (fault === "missing-owner-manifest") {
        profile = undefined;
        databasePath = String(input.databasePath);
        await NodeFSP.unlink(NodePath.join(root, "runtime", "jones-active-install.json"));
      }
      const marker = NodePath.join(root, "caller-write");
      const foreign = { ...input, home: foreignHome, databasePath, profile };
      const script = `
      const module = await import(${JSON.stringify(moduleUrl)});
      module.holdJonesNativeWriterFence(${JSON.stringify(foreign)});
      const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'unsafe');
    `;
      const exclusiveProbe = String.raw`
import json, sqlite3, subprocess, sys
connections = []
try:
    for path in json.loads(sys.argv[1]):
        connection = sqlite3.connect(path, timeout=0, isolation_level=None)
        connections.append(connection)
        connection.execute('BEGIN EXCLUSIVE')
    result = subprocess.run(json.loads(sys.argv[2]), capture_output=True, text=True, timeout=10)
    assert result.returncode != 0, result.stdout
    assert 'startup held' in result.stderr, result.stderr
finally:
    for connection in connections: connection.close()
`;
      await execPython(
        [
          "-c",
          exclusiveProbe,
          JSON.stringify(leases.map((lease) => lease.path)),
          JSON.stringify([process.execPath, "--input-type=module", "-e", script]),
        ],
        { timeout: 15000, env: childEnv },
      );
      expect(NodeFS.existsSync(marker)).toBe(false);
    }),
  );

  it.each(["intent", "quiescent", "swapped", "rollback-intent", "blocked"])(
    "denies ordinary startup before any caller write during %s",
    async (phase) =>
      fixture(async (root, input) => {
        const handle = "f".repeat(64);
        const directory = NodePath.join(root, "runtime", "jones-updates", "transactions", handle);
        await NodeFSP.mkdir(directory, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(directory, "journal.json"),
          JSON.stringify({
            phase,
            intent: { protocol: 1, transactionId: handle },
          }),
        );
        const marker = NodePath.join(root, "profile", "caller-write");
        const result = await run(
          input,
          `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'unsafe');`,
        );
        expect(result.status).not.toBe(0);
        expect(NodeFS.existsSync(marker)).toBe(false);
      }),
  );

  it("admits only the exact source-bound trial permit before application state opens", async () =>
    fixture(async (root, input) => {
      const handle = "f".repeat(64);
      const directory = NodePath.join(root, "runtime", "jones-updates", "transactions", handle);
      await NodeFSP.mkdir(directory, { recursive: true });
      const descriptorPath = NodePath.join(directory, "trial-descriptor.json");
      const staged = {
        handle: "a".repeat(64),
        version: "candidate",
        sourceSha: "c".repeat(40),
        sourceTree: "d".repeat(40),
      };
      await NodeFSP.writeFile(
        descriptorPath,
        JSON.stringify({
          ...input,
          ...staged,
          stagedHandle: staged.handle,
          protocol: 1,
          startupGateProtocol: 1,
          transactionId: handle,
        }),
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "journal.json"),
        JSON.stringify({
          phase: "trial",
          intent: { protocol: 1, transactionId: handle, staged },
        }),
      );
      const candidate = {
        ...input,
        descriptorPath,
        version: staged.version,
        buildMetadata: {
          jonesSource: {
            repository: "Jones-Systems/Jones-Code",
            sha: staged.sourceSha,
            tree: staged.sourceTree,
          },
        },
      };
      const allowed = await run(candidate);
      expect(allowed.status, allowed.stderr).toBe(0);
      const [withoutDescriptor, wrongSource] = await Promise.all([
        run({ ...candidate, descriptorPath: undefined }),
        run({ ...candidate, buildMetadata: input.buildMetadata }),
      ]);
      expect(withoutDescriptor.status).not.toBe(0);
      expect(wrongSource.status).not.toBe(0);
      const descriptor = JSON.parse(await NodeFSP.readFile(descriptorPath, "utf8"));
      delete descriptor.stagedHandle;
      await NodeFSP.writeFile(descriptorPath, JSON.stringify(descriptor));
      expect((await run(candidate)).status).not.toBe(0);
    }));

  it("admits a legacy committed generation with an inherited equal-ID descriptor", async () =>
    fixture(async (root, input) => {
      const transactionId = "f".repeat(64);
      const directory = NodePath.join(
        root,
        "runtime",
        "jones-updates",
        "transactions",
        transactionId,
      );
      await NodeFSP.mkdir(directory, { recursive: true });
      const descriptorPath = NodePath.join(directory, "trial-descriptor.json");
      await NodeFSP.writeFile(descriptorPath, JSON.stringify({ ...input, transactionId }));
      await NodeFSP.writeFile(
        NodePath.join(directory, "journal.json"),
        JSON.stringify({
          phase: "resumed",
          intent: { protocol: 1, transactionId, staged: { handle: transactionId } },
        }),
      );
      await NodeFSP.writeFile(
        NodePath.join(root, "runtime", "jones-active-install.json"),
        JSON.stringify({
          ...input,
          transactionId,
          generation: transactionId,
        }),
      );
      const result = await run({ ...input, descriptorPath });
      expect(result.status, result.stderr).toBe(0);
    }));
  it("starts once space is freed after the disk filled during the first lease setup", async () =>
    fixture(async (root, input) => {
      // The lease fits on the disk; the witness that names its inode does not.
      const fullDisk = `
      const fs = (await import('node:fs')).default;
      const write = fs.writeFileSync;
      fs.writeFileSync = (file, data, ...rest) => {
        if (String(data).includes('"inode"')) throw new Error('synthetic full disk');
        return write(file, data, ...rest);
      };
      (await import('node:module')).syncBuiltinESMExports();
    `;
      const refused = await run(input, "", fullDisk);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("synthetic full disk");
      const retried = await run(input);
      expect(retried.status, retried.stderr).toBe(0);
      for (const lease of nativeWriterLeasePaths(root, String(input.profile)))
        expect((await NodeFSP.lstat(lease.path)).nlink).toBe(1);
    }));
  it.each(["wal", "replaced", "missing-witness"])(
    "refuses a %s lease without repairing its inode",
    async (fault) =>
      fixture(async (root, input) => {
        expect((await run(input)).status).toBe(0);
        const lease = nativeWriterLeasePaths(root, String(input.profile))[0]!;
        if (fault === "wal") {
          await execPython(
            [
              "-c",
              "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('PRAGMA journal_mode=WAL'); c.close()",
              lease.path,
            ],
            { timeout: 5000 },
          );
        } else if (fault === "replaced") {
          await NodeFSP.rename(lease.path, `${lease.path}.retained`);
          await NodeFSP.copyFile(`${lease.path}.retained`, lease.path);
        } else {
          await NodeFSP.unlink(`${lease.path}.identity.json`);
        }
        const inode = (await NodeFSP.lstat(lease.path)).ino;
        expect((await run(input)).status).not.toBe(0);
        expect((await NodeFSP.lstat(lease.path)).ino).toBe(inode);
      }),
  );

  it("loads SQLite only for native ownership and denies a qualified runtime without it", async () =>
    fixture(async (root, input) => {
      expect((await run(input, "", "process.getBuiltinModule = undefined;")).status).not.toBe(0);
      await NodeFSP.unlink(NodePath.join(root, "runtime", "jones-active-install.json"));
      const [ordinary, missingDescriptor] = await Promise.all([
        run({ ...input, buildMetadata: {} }, "", "process.getBuiltinModule = undefined;"),
        run({ ...input, descriptorPath: "missing" }),
      ]);
      expect(ordinary.status, ordinary.stderr).toBe(0);
      expect(missingDescriptor.status).not.toBe(0);
    }));

  it.each([
    { phase: "cold-receiver-prepared", fields: { kind: "cold-first-transition" } },
    { phase: "resumed", fields: { kind: "cold-first-transition" } },
    { phase: "rolled-back", fields: { kind: "cold-first-transition" } },
    { phase: "trial", fields: { kind: "cold-first-transition" } },
    { phase: "resumed", fields: { kind: "warm" } },
    { phase: "rolled-back", fields: { kind: null } },
    { phase: "resumed", fields: { handoffSha256: "a".repeat(64) } },
    { phase: "resumed", fields: { maintenanceGeneration: "a".repeat(64) } },
    { phase: "resumed", fields: { stateTransaction: {} } },
  ])(
    "holds receiver or mixed intent $fields in $phase before any caller write",
    async ({ phase, fields }) =>
      fixture(async (root, input) => {
        const transactionId = "f".repeat(64);
        const directory = NodePath.join(
          root,
          "runtime",
          "jones-updates",
          "transactions",
          transactionId,
        );
        await NodeFSP.mkdir(directory, { recursive: true });
        const raw = JSON.stringify({
          phase,
          intent: {
            protocol: 1,
            transactionId,
            continuationReceipt: "forged-warm-receipt",
            ...fields,
          },
        });
        await NodeFSP.writeFile(NodePath.join(directory, "journal.json"), raw);
        const manifest = NodePath.join(root, "runtime", "jones-active-install.json");
        const before = await NodeFSP.readFile(manifest, "utf8");
        const marker = NodePath.join(root, "profile", "caller-write");
        const result = await run(
          input,
          `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'unsafe');`,
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("startup held");
        expect(NodeFS.existsSync(marker)).toBe(false);
        expect(await NodeFSP.readFile(manifest, "utf8")).toBe(before);
        expect(await NodeFSP.readFile(NodePath.join(directory, "journal.json"), "utf8")).toBe(raw);
      }),
  );

  it("missing admission cannot issue a desktop owner capability", async () =>
    fixture(async (root, input) => {
      await NodeFSP.unlink(NodePath.join(root, "runtime", "jones-active-install.json"));
      const result = await run(
        input,
        `
    if (module.holdJonesNativeWriterFence(input) !== undefined) throw new Error('legacy admission became proof');
    try { module.holdJonesDesktopOwner({ binding: {}, assertCurrent() {} }); process.exitCode = 9; }
    catch { /* An unissued object cannot acquire owner authority. */ }
  `,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(await NodeFSP.readdir(NodePath.join(root, "runtime"))).toEqual([]);
    }));

  it("retained admission refuses a changed generation before issuing further proof", async () =>
    fixture(async (_root, input) => {
      const result = await run(
        input,
        `
    const fs = await import('node:fs');
    const admission = module.holdJonesNativeWriterFence(input);
    admission.assertCurrent();
    const path = input.home + '/runtime/jones-active-install.json';
    const manifest = JSON.parse(fs.readFileSync(path, 'utf8'));
    fs.writeFileSync(path, JSON.stringify({ ...manifest, generation: 'changed' }));
    try { admission.assertCurrent(); process.exitCode = 9; } catch {}
  `,
      );
      expect(result.status, result.stderr).toBe(0);
    }));

  it("one retained desktop owner excludes a competing admitted desktop and survives duplicate imports", async () =>
    fixture(async (_root, input) => {
      const result = await run(
        input,
        `
    const cp = await import('node:child_process');
    const owner = module.holdJonesDesktopOwner(module.holdJonesNativeWriterFence(input));
    const duplicate = await import(${JSON.stringify(moduleUrl + "?desktop-owner-duplicate")});
    duplicate.holdJonesDesktopOwner(duplicate.holdJonesNativeWriterFence(input)).assertCurrent();
    owner.assertCurrent();
    const contender = cp.spawnSync(process.execPath, ['--input-type=module', '-e',
      'const m=await import(' + JSON.stringify(${JSON.stringify(moduleUrl)}) + '); m.holdJonesDesktopOwner(m.holdJonesNativeWriterFence(' + JSON.stringify(input) + '));'
    ], { encoding: 'utf8', timeout: 5000 });
    if (contender.status === 0 || !contender.stderr.includes('locked')) throw new Error('competing desktop acquired owner exclusion');
    owner.assertCurrent();
  `,
      );
      expect(result.status, result.stderr).toBe(0);
    }));

  it("prepared native writer use retains real leases without re-reading files or reopening SQLite", async () =>
    fixture(async (_root, input) => {
      const result = await run(
        input,
        `
      const fs = await import("node:fs");
      const cp = await import("node:child_process");
      const admission = module.holdJonesNativeWriterFence(input);
      const use = module.prepareJonesNativeWriterUse(admission);
      try { module.prepareJonesNativeWriterUse({ ...admission }); throw new Error("copy admitted"); }
      catch (error) { if (error.message === "copy admitted") throw error; }
      const paths = module.nativeWriterLeasePaths(input.home, input.profile).map((lease) => lease.path);
      // This Promise-free checker must not inspect manifests, journals or path identities.
      const original = fs.default.lstatSync;
      fs.default.lstatSync = () => { throw new Error("filesystem accessed by checker"); };
      try { use.assertCurrent(); use.assertCurrent(); }
      finally { fs.default.lstatSync = original; }
      cp.execFileSync("python3", ["-c", ${JSON.stringify(inspectLock)}, "held", ...paths]);
    `,
      );
      expect(result.status, result.stderr).toBe(0);
    }));
  async function interruptedFixture(root: string, phase: string, transactionId = "c".repeat(64)) {
    const manifest = NodePath.join(root, "runtime", "jones-active-install.json");
    const expected = {
      ...JSON.parse(await NodeFSP.readFile(manifest, "utf8")),
      appPath: NodePath.join(root, "Jones Code.app"),
    };
    await NodeFSP.writeFile(manifest, JSON.stringify(expected), { mode: 0o600 });
    const directory = NodePath.join(
      root,
      "runtime",
      "jones-updates",
      "transactions",
      transactionId,
    );
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const intent = {
      protocol: 1,
      transactionId,
      expected,
      staged: { handle: "d".repeat(64) },
      continuationReceipt: NodePath.join(directory, "continuation.json"),
      processes: [{ pid: 42, identity: "synthetic recorded birth" }],
      listener: "fixture-listener",
    };
    await NodeFSP.writeFile(NodePath.join(directory, "intent.json"), JSON.stringify(intent));
    if (phase !== "intent-only") {
      await NodeFSP.writeFile(
        NodePath.join(directory, "journal.json"),
        JSON.stringify({ intent, phase }),
      );
    }
    return { manifest, expected, directory, intent, transactionId };
  }

  async function refusal(input: Record<string, unknown>, before = "") {
    const script =
      "const m = await import(" +
      JSON.stringify(moduleUrl) +
      ");\n" +
      before +
      "\ntry { m.holdJonesNativeWriterFence(" +
      JSON.stringify(input) +
      "); process.stdout.write('null'); }" +
      "\ncatch (cause) { process.stdout.write(JSON.stringify({ code: cause.code, transactionId: cause.transactionId, message: cause.message })); }";
    const result = await execAsync(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 10000,
      env: childEnv,
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }

  it.each(["preparing", "intent-only"])(
    "classifies a proved interrupted %s activation for startup settlement",
    async (phase) =>
      fixture(async (root, input) => {
        const { directory, transactionId } = await interruptedFixture(root, phase);
        const before = await NodeFSP.readFile(NodePath.join(directory, "intent.json"), "utf8");
        expect(await refusal(input)).toMatchObject({
          code: "transaction-settleable",
          transactionId,
        });
        expect(await NodeFSP.readFile(NodePath.join(directory, "intent.json"), "utf8")).toBe(
          before,
        );
        expect(await NodeFSP.readFile(String(input.databasePath), "utf8")).toBe(
          "opaque application state",
        );
        if (phase === "intent-only") {
          await expect(
            NodeFSP.lstat(NodePath.join(directory, "journal.json")),
          ).rejects.toMatchObject({ code: "ENOENT" });
        }
      }),
  );

  it.each(["intent", "quiescent"])(
    "also classifies interrupted %s without publishing a journal",
    async (phase) =>
      fixture(async (root, input) => {
        const { directory, transactionId } = await interruptedFixture(root, phase);
        const journal = NodePath.join(directory, "journal.json");
        const before = await NodeFSP.readFile(journal, "utf8");
        expect(await refusal(input)).toMatchObject({
          code: "transaction-settleable",
          transactionId,
        });
        expect(await NodeFSP.readFile(journal, "utf8")).toBe(before);
      }),
  );

  it.each(["runtime", "legacy"])("accepts an interrupted journal's %s rollback binding", (layout) =>
    fixture(async (root, input) => {
      const { directory, expected, intent, transactionId } = await interruptedFixture(
        root,
        "preparing",
      );
      const rollbackRoot = NodePath.join(root, "runtime", "jones-rollbacks");
      const generation = NodePath.join(rollbackRoot, expected.generation);
      await NodeFSP.mkdir(rollbackRoot, { mode: 0o700 });
      await NodeFSP.mkdir(generation, { mode: 0o700 });
      const previousBundle =
        layout === "runtime"
          ? NodePath.join(generation, NodePath.basename(expected.appPath))
          : expected.appPath + ".jones-previous-" + expected.generation;
      await NodeFSP.writeFile(
        NodePath.join(directory, "journal.json"),
        JSON.stringify({ intent, phase: "preparing", previousBundle }),
      );
      const script = `
      const fs = await import('node:fs');
      const m = await import(${JSON.stringify(moduleUrl)});
      const input = ${JSON.stringify(input)};
      const probe = () => {
        try { m.holdJonesNativeWriterFence(input); return null; }
        catch (cause) { return { code: cause.code, transactionId: cause.transactionId, message: cause.message }; }
      };
      const first = probe();
      fs.mkdirSync(${JSON.stringify(previousBundle)});
      const second = probe();
      process.stdout.write(JSON.stringify([first, second]));
    `;
      const result = await execAsync(process.execPath, ["--input-type=module", "-e", script], {
        timeout: 10000,
        env: childEnv,
      });
      expect(result.status, result.stderr).toBe(0);
      const [first, second] = JSON.parse(result.stdout);
      expect(first).toMatchObject({ code: "transaction-settleable", transactionId });
      expect(second).toMatchObject({ code: "transaction-unsettled", transactionId });
    }),
  );

  it("compares settlement manifests structurally instead of by JSON property order", async () =>
    fixture(async (root, input) => {
      const { directory, expected, intent, transactionId } = await interruptedFixture(
        root,
        "preparing",
      );
      const reordered = {
        ...intent,
        expected: Object.fromEntries(Object.entries(expected).toReversed()),
      };
      await NodeFSP.writeFile(NodePath.join(directory, "intent.json"), JSON.stringify(reordered));
      await NodeFSP.writeFile(
        NodePath.join(directory, "journal.json"),
        JSON.stringify({ intent: reordered, phase: "preparing" }),
      );
      expect(await refusal(input)).toMatchObject({ code: "transaction-settleable", transactionId });
    }));

  it.each([
    "pair",
    "pair-link",
    "swapped",
    "rollback-root-link",
    "rollback-generation-link",
    "manifest",
    "blocked",
    "trial",
    "trial-descriptor",
    "cold",
    "later-cold",
    "later-unknown",
    "extra-entry",
    "trial-receipt",
    "recovery",
    "null-bundle",
    "maintenance",
  ])("does not advertise startup settlement for %s evidence", async (fault) =>
    fixture(async (root, input) => {
      const { directory, expected, intent } = await interruptedFixture(root, "preparing");
      const journal = NodePath.join(directory, "journal.json");
      let candidate = input;
      if (fault === "pair") {
        await NodeFSP.mkdir(NodePath.join(directory, "previous-pair"));
        await NodeFSP.writeFile(NodePath.join(directory, "previous-pair", "pair.json"), "{}");
      } else if (fault === "pair-link") {
        await NodeFSP.symlink(
          NodePath.join(root, "missing-pair"),
          NodePath.join(directory, "previous-pair"),
        );
      } else if (fault === "swapped") {
        await NodeFSP.mkdir(expected.appPath + ".jones-previous-" + expected.generation);
      } else if (fault === "rollback-root-link" || fault === "rollback-generation-link") {
        const rollbackRoot = NodePath.join(root, "runtime", "jones-rollbacks");
        if (fault === "rollback-generation-link")
          await NodeFSP.mkdir(rollbackRoot, { mode: 0o700 });
        const link =
          fault === "rollback-root-link"
            ? rollbackRoot
            : NodePath.join(rollbackRoot, expected.generation);
        await NodeFSP.symlink(NodePath.join(root, "missing-rollback-directory"), link);
      } else if (fault === "manifest") {
        await NodeFSP.writeFile(
          NodePath.join(root, "runtime", "jones-active-install.json"),
          JSON.stringify({ ...expected, generation: "new" }),
        );
      } else if (fault === "blocked" || fault === "trial") {
        await NodeFSP.writeFile(journal, JSON.stringify({ intent, phase: fault }));
      } else if (fault === "trial-descriptor") {
        candidate = { ...input, descriptorPath: NodePath.join(directory, "trial-descriptor.json") };
      } else if (fault === "cold" || fault === "later-cold") {
        const id = fault === "cold" ? intent.transactionId : "f".repeat(64);
        const target = NodePath.join(NodePath.dirname(directory), id);
        await NodeFSP.mkdir(target, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(target, "journal.json"),
          JSON.stringify({
            phase: "resumed",
            intent: { ...intent, transactionId: id, kind: "cold-first-transition" },
          }),
        );
      } else if (fault === "later-unknown") {
        await NodeFSP.mkdir(NodePath.join(NodePath.dirname(directory), "unknown"));
      } else if (fault === "extra-entry" || fault === "trial-receipt") {
        await NodeFSP.writeFile(
          NodePath.join(directory, fault === "extra-entry" ? "unknown" : "trial-receipt.json"),
          "{}",
        );
      } else if (fault === "recovery" || fault === "null-bundle") {
        await NodeFSP.writeFile(
          journal,
          JSON.stringify({
            intent,
            phase: "preparing",
            ...(fault === "recovery" ? { recovery: {} } : { previousBundle: null }),
          }),
        );
      } else {
        await NodeFSP.mkdir(NodePath.join(root, "runtime", "jones-maintenance"));
      }
      const before = await NodeFSP.readFile(journal, "utf8");
      const error = await refusal(candidate);
      expect(error).not.toBeNull();
      expect(error.code).not.toBe("transaction-settleable");
      expect(await NodeFSP.readFile(journal, "utf8")).toBe(before);
    }),
  );

  it("a different source generation cannot cause automatic settlement", async () =>
    fixture(async (root, input) => {
      const { directory } = await interruptedFixture(root, "preparing");
      const before = await NodeFSP.readFile(NodePath.join(directory, "journal.json"), "utf8");
      expect(await refusal({ ...input, version: "another-version" })).toMatchObject({
        code: "writer-mismatch",
      });
      expect(await NodeFSP.readFile(NodePath.join(directory, "journal.json"), "utf8")).toBe(before);
    }));

  it.each([
    "ownership-unknown",
    "paths-differ",
    "trial-permit-mismatch",
    "foreign-state",
    "unstarted-activation",
  ])("exposes the %s refusal code without caller writes", async (code) =>
    fixture(async (root, input) => {
      const manifest = NodePath.join(root, "runtime", "jones-active-install.json");
      let candidate = input;
      if (code === "ownership-unknown") {
        await NodeFSP.writeFile(manifest, JSON.stringify({ protocol: 2 }));
      } else if (code === "paths-differ") {
        const value = JSON.parse(await NodeFSP.readFile(manifest, "utf8"));
        await NodeFSP.writeFile(manifest, JSON.stringify({ ...value, home: root + "/other" }));
      } else if (code === "trial-permit-mismatch") {
        await NodeFSP.unlink(manifest);
        candidate = { ...input, descriptorPath: "missing" };
      } else if (code === "foreign-state") {
        expect((await run(input)).status).toBe(0);
        await NodeFSP.unlink(manifest);
      } else {
        const { directory, intent } = await interruptedFixture(root, "intent-only");
        await NodeFSP.writeFile(
          NodePath.join(directory, "intent.json"),
          JSON.stringify({ ...intent, listener: "" }),
        );
      }
      expect(await refusal(candidate)).toMatchObject({ code });
    }),
  );

  it("retained capabilities expose generation and lease loss with typed codes", async () =>
    fixture(async (_root, input) => {
      const script =
        "const m = await import(" +
        JSON.stringify(moduleUrl) +
        ");" +
        "const fs = await import('node:fs'); const input = " +
        JSON.stringify(input) +
        ";" +
        "const a = m.holdJonesNativeWriterFence(input);" +
        "const p = input.home + '/runtime/jones-active-install.json'; const old = fs.readFileSync(p, 'utf8');" +
        "fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(old), generation: 'changed' }));" +
        "try { a.assertCurrent(); throw Error('admitted changed generation'); } catch (e) { if (e.code !== 'generation-changed') throw e; }" +
        "fs.writeFileSync(p, old);" +
        "for (const lease of globalThis[Symbol.for('jones.native-writer-leases.v1')].values()) lease.database.close();" +
        "try { a.assertCurrent(); throw Error('admitted lost lease'); } catch (e) { if (e.code !== 'lease-lost') throw e; }";
      const result = await execAsync(process.execPath, ["--input-type=module", "-e", script], {
        timeout: 10000,
        env: childEnv,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(await NodeFSP.readFile(String(input.databasePath), "utf8")).toBe(
        "opaque application state",
      );
    }));

  it.each(["intent-only", "intent", "preparing", "quiescent"])(
    "preserves journal-only settlement for closed kernel roles in %s",
    async (phase) =>
      fixture(async (root, input) => {
        const { directory, transactionId, intent } = await interruptedFixture(root, phase);
        const roles = {
          ...intent,
          processes: [
            { pid: 41, role: "main" },
            { pid: 42, role: "backend" },
          ],
        };
        const intentPath = NodePath.join(directory, "intent.json");
        const journalPath = NodePath.join(directory, "journal.json");
        await NodeFSP.writeFile(intentPath, JSON.stringify(roles));
        if (phase !== "intent-only")
          await NodeFSP.writeFile(journalPath, JSON.stringify({ intent: roles, phase }));
        const before = await NodeFSP.readFile(intentPath, "utf8");
        const invalidCases = [
          [{ pid: 41, role: "backend" }],
          [
            { pid: 41, role: "main" },
            { pid: 41, role: "backend" },
          ],
          [{ pid: true, role: "main" }],
          [{ pid: 41, role: "main", extra: 1 }],
          [
            { pid: 41, role: "main" },
            { pid: 42, identity: "legacy" },
          ],
        ];
        const script = `
        const fs = await import('node:fs');
        const m = await import(${JSON.stringify(moduleUrl)});
        const input = ${JSON.stringify(input)};
        const intentPath = ${JSON.stringify(intentPath)};
        const journalPath = ${JSON.stringify(journalPath)};
        const phase = ${JSON.stringify(phase)};
        const roles = ${JSON.stringify(roles)};
        const invalidCases = ${JSON.stringify(invalidCases)};
        const probe = () => {
          try { m.holdJonesNativeWriterFence(input); return null; }
          catch (cause) { return { code: cause.code, transactionId: cause.transactionId, message: cause.message }; }
        };
        const initial = probe();
        const intentAfterInitial = fs.readFileSync(intentPath, 'utf8');
        const invalids = [];
        for (const processes of invalidCases) {
          const invalid = { ...roles, processes };
          fs.writeFileSync(intentPath, JSON.stringify(invalid));
          if (phase !== 'intent-only')
            fs.writeFileSync(journalPath, JSON.stringify({ intent: invalid, phase }));
          invalids.push(probe());
        }
        process.stdout.write(JSON.stringify({ initial, intentAfterInitial, invalids }));
      `;
        const result = await execAsync(process.execPath, ["--input-type=module", "-e", script], {
          timeout: 10000,
          env: childEnv,
        });
        expect(result.status, result.stderr).toBe(0);
        const { initial, intentAfterInitial, invalids } = JSON.parse(result.stdout);
        expect(initial).toMatchObject({ code: "transaction-settleable", transactionId });
        expect(intentAfterInitial).toBe(before);
        for (const outcome of invalids) {
          expect(outcome.code).not.toBe("transaction-settleable");
        }
      }),
  );
});
