// oxlint-disable effecttsgo/node-builtin-import -- Runs the pinned Electron executable as Node over a fixture-only scratch tree.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

// Server-side staging removes its extracted Darwin scratch from inside the Electron binary
// running as Node. Electron patches `fs` so an `*.asar` file reads as a directory, which is what
// made recursive removal of an owned scratch fail with ENOTEMPTY. This runs the real runtime
// over a real minimal ASAR to keep that premise, and the `original-fs` removal, verified.

const isCi = ["1", "true"].includes((process.env.CI ?? "").toLowerCase());

function locateElectron(): string | undefined {
  try {
    const electron = NodeModule.createRequire(import.meta.url)("electron") as unknown;
    return typeof electron === "string" && NodeFS.existsSync(electron) ? electron : undefined;
  } catch {
    return undefined;
  }
}
const electron = locateElectron();

/** The smallest archive Electron accepts: one file, no unpacked entries. */
function minimalAsar(): Buffer {
  const payload = Buffer.from('{"name":"fixture"}');
  const header = Buffer.from(
    JSON.stringify({ files: { "package.json": { offset: "0", size: payload.length } } }),
  );
  const padded = Math.ceil(header.length / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + padded, 4);
  prefix.writeUInt32LE(4 + padded, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, header, Buffer.alloc(padded - header.length), payload]);
}

async function writeScratch(scratch: string): Promise<string> {
  const resources = NodePath.join(scratch, "Jones Code.app", "Contents", "Resources");
  await NodeFSP.mkdir(resources, { recursive: true });
  const asar = NodePath.join(resources, "app.asar");
  await NodeFSP.writeFile(asar, minimalAsar());
  await NodeFSP.writeFile(NodePath.join(resources, "other.txt"), "ordinary sibling");
  return asar;
}

it.skipIf(electron === undefined && !isCi)(
  "checks the physical staged app files under Electron run-as-node",
  async () => {
    if (electron === undefined)
      throw new Error(
        "Electron is not provisioned. Run `vp run --filter @t3tools/desktop ensure:electron` before this test.",
      );
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-asar-availability-"));
    try {
      await writeScratch(root);
      const appPath = NodePath.join(root, "Jones Code.app");
      const executablePath = NodePath.join(appPath, "Contents", "MacOS", "Jones Code");
      await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
      await NodeFSP.writeFile(executablePath, "fixture");
      const result = NodeChildProcess.spawnSync(
        electron,
        [
          "--input-type=module",
          "-e",
          `const { checkStagedMacAppReadability } = await import(process.argv[1]);
           await checkStagedMacAppReadability({ appPath: process.argv[2], executablePath: process.argv[3] });`,
          new URL("./jonesMacStaging.ts", import.meta.url).href,
          appPath,
          executablePath,
        ],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

// Reads the patched and raw views of one archive, then removes a scratch tree both ways.
const probe = String.raw`
const patched = require('node:fs');
const raw = require('original-fs');
const fixture = JSON.parse(process.env.JONES_ASAR_FIXTURE);
(async () => {
  const report = {
    electron: process.versions.electron,
    patchedAsarIsDirectory: patched.statSync(fixture.asar).isDirectory(),
    rawAsarIsFile: raw.statSync(fixture.asar).isFile(),
  };
  try {
    await patched.promises.rm(fixture.patchedScratch, { recursive: true, force: true });
    report.patchedRm = { ok: true };
  } catch (error) {
    report.patchedRm = { ok: false, code: error.code };
  }
  await raw.promises.rm(fixture.rawScratch, { recursive: true, force: true });
  report.rawScratchRemoved = !raw.existsSync(fixture.rawScratch);
  console.log(JSON.stringify(report));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

// Local runs without a provisioned Electron skip; CI provisions it and must never skip silently.
it.skipIf(electron === undefined && !isCi)(
  "removes an owned scratch holding app.asar with original-fs under Electron run-as-node",
  async () => {
    if (electron === undefined)
      throw new Error(
        "Electron is not provisioned. Run `vp run --filter @t3tools/desktop ensure:electron` before this test.",
      );
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-asar-scratch-"));
    let failed = false;
    try {
      const patchedScratch = NodePath.join(root, "patched");
      const rawScratch = NodePath.join(root, "raw");
      const asar = await writeScratch(patchedScratch);
      await writeScratch(rawScratch);
      const result = NodeChildProcess.spawnSync(electron, ["-e", probe], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          JONES_ASAR_FIXTURE: JSON.stringify({ asar, patchedScratch, rawScratch }),
        },
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      });
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as {
        readonly patchedAsarIsDirectory: boolean;
        readonly rawAsarIsFile: boolean;
        readonly patchedRm: { readonly ok: boolean; readonly code?: string };
        readonly rawScratchRemoved: boolean;
      };
      expect(report.patchedAsarIsDirectory).toBe(true);
      expect(report.rawAsarIsFile).toBe(true);
      expect(report.rawScratchRemoved).toBe(true);
      await expect(NodeFSP.lstat(rawScratch)).rejects.toMatchObject({ code: "ENOENT" });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        await NodeFSP.rm(root, { recursive: true, force: true });
        await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
      } catch (cleanup) {
        // Keep the primary failure; cleanup only fails the test when nothing else did.
        // oxlint-disable-next-line eslint/no-unsafe-finally -- Cleanup fails the test only when nothing else did.
        if (!failed) throw cleanup;
      }
    }
  },
);

// A Mac server and its launcher run in the same Electron over the update bytes they clean up.
const serverCleanup = String.raw`
const { modules, home, reservation, launcherVersion } = JSON.parse(process.env.JONES_ASAR_FIXTURE);
const none = async () => [];
Promise.all(modules.map((url) => import(url))).then(async ([storage, retention]) => {
  await storage.releaseStageStorage(home, reservation);
  const consumers = { processes: none, services: none, commands: none };
  const now = Date.now() + 2 * 24 * 60 * 60 * 1000;
  const input = { baseDir: home, launcherVersion, consumers, now, log: console.error };
  await (await retention.runRuntimeRetention(input)).removal;
});
`;

it.skipIf(electron === undefined && !isCi)(
  "frees a dropped server update's slot and removes an unused build under Electron run-as-node",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-asar-server-"));
    try {
      const home = await NodeFSP.realpath(root);
      const version = (run: number) => `0.0.1-preview.20261225.${run}`;
      const handle = "11111111-1111-4111-8111-111111111111";
      const slots = NodePath.join(home, "runtime", "jones-stage-storage");
      const unused = NodePath.join(home, "runtime", "versions", version(1));
      const write = (path: string, value: unknown) =>
        NodeFSP.writeFile(NodePath.join(home, path), JSON.stringify(value), { mode: 0o600 });
      await NodeFSP.mkdir(NodePath.join(slots, handle), { recursive: true, mode: 0o700 });
      await NodeFSP.mkdir(NodePath.join(home, "userdata"));
      await writeScratch(NodePath.join(slots, handle, "payload"));
      await writeScratch(unused);
      await NodeFSP.writeFile(NodePath.join(unused, ".install-complete"), version(1));
      const { dev, ino } = await NodeFSP.lstat(NodePath.join(slots, handle));
      const reservation = { handle, version: version(2), mode: "private" };
      await write(`runtime/jones-stage-storage/${handle}.json`, {
        schema: 1,
        ...reservation,
        allocation: { device: String(dev), inode: String(ino) },
      });
      await write("userdata/settings.json", { storageCleanup: { installRetention: "retire" } });
      await write("runtime/service-state.json", {
        protocol: 4,
        activeVersion: version(4),
        update: {
          id: handle,
          fromVersion: version(3),
          targetVersion: version(4),
          status: "committed",
        },
      });
      const result = NodeChildProcess.spawnSync(electron ?? "", ["-e", serverCleanup], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          JONES_ASAR_FIXTURE: JSON.stringify({
            modules: [
              new URL("../../../../server/src/jones/cloud/stageStorage.ts", import.meta.url).href,
              new URL(
                "../../../../server/src/jones/cloud/runtimeStagingRetention.ts",
                import.meta.url,
              ).href,
            ],
            home,
            reservation,
            launcherVersion: version(4),
          }),
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.stderr).toContain(`Old builds: removed ${version(1)}.`);
      expect(await NodeFSP.readdir(slots)).toEqual([]);
      expect(await NodeFSP.readdir(NodePath.dirname(unused))).toEqual([]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
