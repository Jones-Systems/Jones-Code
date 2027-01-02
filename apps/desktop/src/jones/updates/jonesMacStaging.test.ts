// oxlint-disable effecttsgo/node-builtin-import -- Synthetic bundle integrity fixtures, never launches an app.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";
import {
  bundleFileSystem,
  checkStagedMacAppReadability,
  hashMacApp,
  hashMacFile,
  JonesCandidateStartupGateUnavailableError,
  preflightJonesCandidateStartupGate,
  requireJonesCandidateStartupGate,
  requireStableMacAppPath,
} from "./jonesMacStaging.ts";
import { writeJonesNativeFile } from "./jonesMacStagingChecks.ts";

async function withBundle(run: (root: string) => Promise<void>): Promise<void> {
  const parent = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
  await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await NodeFSP.mkdtemp(NodePath.join(parent, "integrity-"));
  try {
    await run(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

const electronVersions = { ...process.versions, electron: "44.4.2" };

describe("candidate startup gate qualification", () => {
  const binding = {
    version: "1.2.4-preview.20261007.1.2",
    sourceSha: "b".repeat(40),
    sourceTree: "c".repeat(40),
  };
  const metadata = {
    version: binding.version,
    jonesSource: {
      repository: "Jones-Systems/Jones-Code",
      sha: binding.sourceSha,
      tree: binding.sourceTree,
    },
  };

  it.each([undefined, null, false, true, "1", 0, 2])(
    "refuses the missing or wrong candidate marker %s",
    (startupGateProtocol) => {
      const candidate = {
        ...metadata,
        ...(startupGateProtocol === undefined ? {} : { startupGateProtocol }),
      };
      expect(() => requireJonesCandidateStartupGate(candidate, binding)).toThrow(
        JonesCandidateStartupGateUnavailableError,
      );
    },
  );

  it("requires the marker to bind the candidate version, source SHA, and source tree", () => {
    const supported = { ...metadata, startupGateProtocol: 1 };
    expect(requireJonesCandidateStartupGate(supported, binding)).toBe(1);
    for (const stale of [
      { ...binding, version: "1.2.3" },
      { ...binding, sourceSha: "f".repeat(40) },
      { ...binding, sourceTree: "f".repeat(40) },
    ]) {
      expect(() => requireJonesCandidateStartupGate(supported, stale)).toThrow(
        JonesCandidateStartupGateUnavailableError,
      );
    }
  });

  it("rechecks binary-bound metadata instead of trusting a staged receipt's marker", () =>
    withBundle(async (root) => {
      const asar = NodePath.join(root, "Contents", "Resources", "app.asar");
      await NodeFSP.mkdir(asar, { recursive: true });
      const file = NodePath.join(asar, "package.json");
      const staged = {
        ...binding,
        handle: "e".repeat(64),
        receiptPath: NodePath.join(root, "receipt.json"),
        appPath: root,
        executablePath: NodePath.join(root, "Jones"),
        appDigest: "a".repeat(64),
        asarDigest: "d".repeat(64),
        executableDigest: "f".repeat(64),
        startupGateProtocol: 1 as const,
      };
      await NodeFSP.writeFile(file, JSON.stringify({ ...metadata, startupGateProtocol: 1 }));
      await expect(preflightJonesCandidateStartupGate(staged)).resolves.toBeUndefined();
      for (const candidate of [metadata, { ...metadata, startupGateProtocol: 2 }]) {
        await NodeFSP.writeFile(file, JSON.stringify(candidate));
        await expect(preflightJonesCandidateStartupGate(staged)).rejects.toBeInstanceOf(
          JonesCandidateStartupGateUnavailableError,
        );
      }
    }));
});

it("removes only its own partial file when the disk takes no more", () =>
  withBundle(async (root) => {
    const module = new URL("./jonesMacStagingChecks.ts", import.meta.url).href;
    const write = (name: string) => {
      const file = JSON.stringify(NodePath.join(root, name));
      const script = `import(${JSON.stringify(module)})
        .then((m) => m.writeJonesNativeFile(${file}, "x".repeat(20000), 0o600))
        .catch((error) => console.log(error.code))`;
      // The file size limit fails a real write part way, as a full disk does.
      return NodeChildProcess.execFileSync(
        "/bin/sh",
        ["-c", 'ulimit -f 8; exec "$0" -e "$1"', process.execPath, script],
        { encoding: "utf8" },
      ).trim();
    };
    await NodeFSP.writeFile(NodePath.join(root, "earlier"), "earlier");
    expect([write("new"), write("earlier")]).toEqual(["EFBIG", "EEXIST"]);
    expect(await NodeFSP.readdir(root)).toEqual(["earlier"]);
    expect(await NodeFSP.readFile(NodePath.join(root, "earlier"), "utf8")).toBe("earlier");
  }));

it("never deletes a file that already has the name it wanted to write under", () =>
  withBundle(async (root) => {
    const module = new URL("./jonesMacStagingChecks.ts", import.meta.url).href;
    const scratch = NodePath.join(root, "new." + "ab".repeat(16));
    await NodeFSP.writeFile(scratch, "someone's file");
    const script = `
      import NodeCrypto from "node:crypto";
      import { syncBuiltinESMExports } from "node:module";
      NodeCrypto.randomBytes = (size) => Buffer.alloc(size, 0xab);
      syncBuiltinESMExports();
      const m = await import(${JSON.stringify(module)});
      const file = ${JSON.stringify(NodePath.join(root, "new"))};
      await m.writeJonesNativeFile(file, "x", 0o600).catch((error) => console.log(error.code));`;
    const args = ["--input-type=module", "-e", script];
    expect(NodeChildProcess.execFileSync(process.execPath, args, { encoding: "utf8" })).toBe(
      "EEXIST\n",
    );
    expect(await NodeFSP.readdir(root)).toEqual([NodePath.basename(scratch)]);
    expect(await NodeFSP.readFile(scratch, "utf8")).toBe("someone's file");
  }));

it("drops the name a finished file was written under when it is written again", () =>
  withBundle(async (root) => {
    const file = NodePath.join(root, "selection.json");
    const own = `${file}.${"a".repeat(32)}`;
    await writeJonesNativeFile(file, "finished", 0o600);
    await NodeFSP.link(file, own);
    await expect(writeJonesNativeFile(file, "again", 0o600)).rejects.toThrow("EEXIST");
    expect(await NodeFSP.readdir(root)).toEqual(["selection.json"]);
    expect(await NodeFSP.readFile(file, "utf8")).toBe("finished");
    // Any other second name, and such a name on another file, are not ours to drop.
    await NodeFSP.link(file, NodePath.join(root, "other"));
    await NodeFSP.writeFile(own, "another file");
    await expect(writeJonesNativeFile(file, "again", 0o600)).rejects.toThrow("EEXIST");
    expect((await NodeFSP.readdir(root)).sort()).toEqual([
      "other",
      "selection.json",
      NodePath.basename(own),
    ]);
  }));

describe("native bundle integrity filesystem", () => {
  it("uses Node's filesystem without loading an Electron-only module outside Electron", () => {
    const versions = { ...process.versions, electron: undefined };
    expect(
      bundleFileSystem(versions, () => {
        throw new Error("Electron-only module must not load under Node.");
      }),
    ).toBe(NodeFS);
  });

  it("selects the raw Electron filesystem and fails closed when it is unavailable", () => {
    const loads: string[] = [];
    expect(
      bundleFileSystem(electronVersions, (id) => {
        loads.push(id);
        return NodeFS;
      }),
    ).toBe(NodeFS);
    expect(loads).toEqual(["original-fs"]);
    expect(() =>
      bundleFileSystem(electronVersions, () => {
        throw new Error("Raw filesystem unavailable.");
      }),
    ).toThrow("Raw filesystem unavailable.");
  });

  it("checks readability of the staged executable and raw app.asar payload", () =>
    withBundle(async (root) => {
      const appPath = NodePath.join(root, "Jones Code.app");
      const executablePath = NodePath.join(appPath, "Contents", "MacOS", "Jones Code");
      const asar = NodePath.join(appPath, "Contents", "Resources", "app.asar");
      await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
      await NodeFSP.mkdir(NodePath.dirname(asar), { recursive: true });
      await NodeFSP.writeFile(executablePath, "fixture");
      await NodeFSP.writeFile(asar, "archive");
      await expect(
        checkStagedMacAppReadability({ appPath, executablePath }),
      ).resolves.toBeUndefined();
      await NodeFSP.unlink(asar);
      await expect(checkStagedMacAppReadability({ appPath, executablePath })).rejects.toMatchObject(
        {
          code: "ENOENT",
        },
      );
      await NodeFSP.writeFile(asar, "archive");
      await NodeFSP.unlink(executablePath);
      await expect(checkStagedMacAppReadability({ appPath, executablePath })).rejects.toMatchObject(
        {
          code: "ENOENT",
        },
      );
    }));

  it("hashes archive bytes and detects a same-size content change", () =>
    withBundle(async (root) => {
      const archive = NodePath.join(root, "app.asar");
      await NodeFSP.writeFile(archive, "archive-a");
      expect(await hashMacFile(archive)).toBe(
        NodeCrypto.createHash("sha256").update("archive-a").digest("hex"),
      );
      const before = await hashMacApp(root);
      await NodeFSP.writeFile(archive, "archive-b");
      expect(await hashMacApp(root)).not.toBe(before);
    }));

  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps the canonical native layout digest, modes and internal links",
    () =>
      withBundle(async (root) => {
        const contents = NodePath.join(root, "Contents");
        const resources = NodePath.join(contents, "Resources");
        await NodeFSP.mkdir(resources, { recursive: true });
        await NodeFSP.chmod(contents, 0o755);
        await NodeFSP.chmod(resources, 0o755);
        const archive = NodePath.join(resources, "app.asar");
        await NodeFSP.writeFile(archive, "synthetic-archive");
        await NodeFSP.chmod(archive, 0o644);
        const executable = NodePath.join(root, "run");
        await NodeFSP.writeFile(executable, "synthetic-executable");
        await NodeFSP.chmod(executable, 0o755);
        await NodeFSP.symlink("Contents/Resources/app.asar", NodePath.join(root, "current"));
        expect(await hashMacApp(root)).toBe(
          "5d019ec44dbd8bfab5121552a5ce4b9ab3498e80c7d060bccf57b48802791b61",
        );
      }),
  );

  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects a link escaping the bundle",
    () =>
      withBundle(async (root) => {
        const app = NodePath.join(root, "app");
        await NodeFSP.mkdir(app);
        await NodeFSP.writeFile(NodePath.join(root, "outside"), "outside-bundle");
        await NodeFSP.symlink("../outside", NodePath.join(app, "escape"));
        await expect(hashMacApp(app)).rejects.toThrow("App symlink escapes the staged app.");
      }),
  );

  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "uses the canonical app root and still refuses dangling internal links",
    () =>
      withBundle(async (root) => {
        const app = NodePath.join(root, "Candidate.app");
        const alias = NodePath.join(root, "Alias.app");
        await NodeFSP.mkdir(app);
        await NodeFSP.writeFile(NodePath.join(app, "payload"), "synthetic");
        await NodeFSP.symlink(app, alias);
        expect(await hashMacApp(alias)).toBe(await hashMacApp(app));
        await NodeFSP.symlink("missing", NodePath.join(app, "dangling"));
        await expect(hashMacApp(alias)).rejects.toMatchObject({ code: "ENOENT" });
      }),
  );
});

describe("stable native update paths", () => {
  it("accepts a writable bundle and refuses aliases or AppTranslocation paths", async () => {
    await withBundle(async (root) => {
      const app = NodePath.join(root, "Jones.app");
      await NodeFSP.mkdir(app);
      expect(await requireStableMacAppPath(app)).toBe(app);
      const alias = NodePath.join(root, "Alias.app");
      await NodeFSP.symlink(app, alias);
      await expect(requireStableMacAppPath(alias)).rejects.toThrow("stable writable");
      const translocated = NodePath.join(root, "AppTranslocation", "Jones.app");
      await NodeFSP.mkdir(translocated, { recursive: true });
      await expect(requireStableMacAppPath(translocated)).rejects.toThrow("stable writable");
    });
  });

  it.skipIf(process.getuid?.() === 0)("refuses an unwritable bundle parent", async () => {
    await withBundle(async (root) => {
      const app = NodePath.join(root, "Jones.app");
      await NodeFSP.mkdir(app);
      try {
        await NodeFSP.chmod(root, 0o500);
        await expect(requireStableMacAppPath(app)).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await NodeFSP.chmod(root, 0o700);
      }
    });
  });
});
