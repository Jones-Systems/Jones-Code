import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as Image from "./squashfs-node-modules.mjs";

const repository = NodePath.resolve(import.meta.dirname, "../../..");
const readRepository = (relative) =>
  NodeFS.readFileSync(NodePath.join(repository, relative), "utf8");
const helperSource = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "squashfs-node-modules.mjs"),
);

const hosted = {
  GITHUB_ACTIONS: "true",
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
  RUNNER_ENVIRONMENT: "github-hosted",
  ImageOS: "ubuntu24",
  RUNNER_TEMP: "/home/runner/work/_temp",
  GITHUB_WORKSPACE: "/home/runner/work/Jones-Code/Jones-Code",
};

const scratchRoots = [];
function scratch() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-nm-image-test-"));
  scratchRoots.push(directory);
  return directory;
}
NodeTest.after(() => {
  for (const directory of scratchRoots) NodeFS.rmSync(directory, { recursive: true, force: true });
});

const git = (cwd, ...args) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });

const write = (root, relative, text = "") => {
  const file = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

const LOCK = [
  "lockfileVersion: '9.0'",
  "packages:",
  "  '@t3tools/mobile-native@file:apps/mobile/modules/t3-native':",
  "    resolution: {directory: apps/mobile/modules/t3-native, type: directory}",
  "  left-pad@1.3.0:",
  "    resolution: {integrity: sha512-abc}",
  "",
].join("\n");

// A small tracked workspace shaped like this repository: pnpm inputs, workspace packages, a
// `file:` directory dependency, and vendored fixtures under .repos.
function makeWorkspace() {
  const root = scratch();
  git(root, "init", "-q");
  write(
    root,
    "package.json",
    JSON.stringify({ name: "root", packageManager: "pnpm@12.14.0+sha512.deadbeef" }),
  );
  write(root, "pnpm-lock.yaml", LOCK);
  write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n");
  write(root, "apps/web/package.json", '{"name":"web"}');
  write(root, "apps/server/package.json", '{"name":"server"}');
  write(root, "apps/mobile/modules/t3-native/index.ts", "export const native = 1;\n");
  write(root, "apps/web/src/main.ts", "export {};\n");
  write(root, ".repos/vendored/package.json", '{"name":"vendored"}');
  write(root, ".repos/vendored/node_modules/fixture/index.js", "module.exports = 1;\n");
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "init",
  );
  return root;
}

const key = (root, overrides = {}) =>
  Image.computeKey({
    root,
    env: { ...hosted, ...overrides.env },
    nodeVersion: overrides.node ?? "26.15.1",
    helperSource: overrides.helperSource ?? helperSource,
  }).key;

NodeTest.describe("privilege boundary", () => {
  NodeTest.test("a hosted Linux runner passes the guard", () => {
    NodeAssert.deepEqual(Image.hostedLinuxGuard(hosted, "linux"), { ok: true });
  });

  NodeTest.test("self-hosted, local, macOS and incomplete environments are refused", () => {
    const refused = [
      { ...hosted, RUNNER_ENVIRONMENT: "self-hosted" },
      { ...hosted, RUNNER_ENVIRONMENT: undefined },
      { ...hosted, GITHUB_ACTIONS: undefined },
      { ...hosted, RUNNER_OS: "macOS" },
      { ...hosted, RUNNER_TEMP: undefined },
      { ...hosted, RUNNER_TEMP: "relative/temp" },
      { ...hosted, GITHUB_WORKSPACE: undefined },
      {},
    ];
    for (const env of refused) {
      const guard = Image.hostedLinuxGuard(env, "linux");
      NodeAssert.equal(guard.ok, false, JSON.stringify(env));
      NodeAssert.ok(guard.reason.length > 0);
    }
    NodeAssert.equal(Image.hostedLinuxGuard(hosted, "darwin").ok, false);
    NodeAssert.equal(Image.hostedLinuxGuard(hosted, "win32").ok, false);
  });

  NodeTest.test("privileged commands never start outside a hosted runner", () => {
    const started = [];
    const spawn = (command, args) => {
      started.push([command, ...args]);
      return { status: 0, stdout: "", stderr: "" };
    };
    for (const env of [
      { ...hosted, RUNNER_ENVIRONMENT: "self-hosted" },
      { ...hosted, RUNNER_OS: "macOS" },
      {},
    ]) {
      const privileged = Image.createPrivileged({ env, platform: "linux", spawn });
      NodeAssert.throws(
        () => privileged(["mount", "-t", "squashfs", "a", "b"]),
        /refusing a privileged command/,
      );
    }
    NodeAssert.throws(
      () => Image.createPrivileged({ env: hosted, platform: "darwin", spawn })(["umount", "x"]),
      /refusing a privileged command/,
    );
    NodeAssert.deepEqual(started, [], "nothing may reach sudo on a refused host");
  });

  NodeTest.test("on a hosted runner the only prefix is non-interactive sudo", () => {
    const started = [];
    const privileged = Image.createPrivileged({
      env: hosted,
      platform: "linux",
      spawn: (command, args) => {
        started.push([command, ...args]);
        return { status: 0, stdout: "ok", stderr: "" };
      },
    });
    NodeAssert.deepEqual(privileged(["umount", "/work/node_modules"]), {
      status: 0,
      stdout: "ok",
      stderr: "",
    });
    NodeAssert.deepEqual(started, [["sudo", "-n", "--", "umount", "/work/node_modules"]]);
    NodeAssert.throws(() => privileged([]), /argument vector/);
    NodeAssert.throws(() => privileged(["rm", 1]), /argument vector/);
  });

  NodeTest.test("the helper names sudo in exactly one place and no workflow file does", () => {
    const source = helperSource.toString();
    NodeAssert.equal(source.match(/"sudo"/g).length, 1);
    NodeAssert.doesNotMatch(source, /NodeChildProcess\.(?:exec|execSync|execFile|execFileSync)\(/);
    for (const file of [
      ".github/actions/jones-setup-vp/action.yml",
      ".github/workflows/jones-node-modules-image.yml",
      ".github/workflows/jones-squashfs-canary.yml",
    ]) {
      NodeAssert.doesNotMatch(readRepository(file).replace(/^\s*#.*$/gm, ""), /\bsudo\b/, file);
    }
  });

  NodeTest.test("the mount command never runs without the guard and the kill switch holds", () => {
    NodeAssert.equal(
      Image.enablement({ ...hosted, JONES_CI_SQUASHFS_NM: "off" }, "linux").enabled,
      false,
    );
    NodeAssert.equal(
      Image.enablement({ ...hosted, JONES_CI_SQUASHFS_NM: " OFF " }, "linux").enabled,
      false,
    );
    NodeAssert.equal(
      Image.enablement({ ...hosted, JONES_CI_SQUASHFS_NM: "on" }, "linux").enabled,
      true,
    );
    NodeAssert.equal(
      Image.enablement({ ...hosted, JONES_CI_SQUASHFS_NM: "" }, "linux").enabled,
      true,
    );
    NodeAssert.equal(
      Image.enablement({ ...hosted, RUNNER_ENVIRONMENT: "self-hosted" }, "linux").enabled,
      false,
    );
  });
});

NodeTest.describe("cache key", () => {
  NodeTest.test("is stable and carries every readable input", () => {
    const root = makeWorkspace();
    const first = key(root);
    NodeAssert.equal(first, key(root));
    NodeAssert.match(
      first,
      /^jones-nm-sqsh-v1-linux-x64-ubuntu24-node26\.15\.1-pnpm12\.14\.0-el-unset-[0-9a-f]{32}$/,
    );
  });

  NodeTest.test("changes with each input that changes installed contents", () => {
    const root = makeWorkspace();
    const base = key(root);
    const variants = {
      node: key(root, { node: "26.15.2" }),
      arch: key(root, { env: { RUNNER_ARCH: "ARM64" } }),
      imageOs: key(root, { env: { ImageOS: "ubuntu26" } }),
      electron: key(root, { env: { ELECTRON_SKIP_BINARY_DOWNLOAD: "1" } }),
      electronEmpty: key(root, { env: { ELECTRON_SKIP_BINARY_DOWNLOAD: "" } }),
      helper: key(root, { helperSource: Buffer.from("// another helper revision\n") }),
    };
    const seen = new Set([base]);
    for (const [name, value] of Object.entries(variants)) {
      NodeAssert.ok(!seen.has(value), `${name} must change the key`);
      seen.add(value);
    }
  });

  NodeTest.test("tracks the lockfile, workspace, package manifests, pnpmfile and patches", () => {
    const root = makeWorkspace();
    const base = key(root);
    const commit = (message) => {
      git(root, "add", "-A");
      git(
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-q",
        "-m",
        message,
      );
      return key(root);
    };
    const seen = new Set([base]);
    const record = (name, value) => {
      NodeAssert.ok(!seen.has(value), `${name} must change the key`);
      seen.add(value);
    };
    write(root, "pnpm-lock.yaml", `${LOCK}# changed\n`);
    record("lockfile", commit("lock"));
    write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
    record("workspace file", commit("workspace"));
    write(root, "package.json", JSON.stringify({ name: "root", packageManager: "pnpm@12.15.0" }));
    record("root package.json and pnpm version", commit("root"));
    write(root, "apps/web/package.json", '{"name":"web","dependencies":{"a":"1"}}');
    record("workspace package.json", commit("workspace package"));
    write(root, "apps/new/package.json", '{"name":"new"}');
    record("added workspace package", commit("new package"));
    write(root, ".pnpmfile.cjs", "module.exports = {};\n");
    record(".pnpmfile.cjs", commit("pnpmfile"));
    write(root, "patches/effect.patch", "--- a\n+++ b\n");
    record("patch", commit("patch"));
  });

  NodeTest.test(
    "covers the contents of `file:` directory dependencies the lockfile only names",
    () => {
      const root = makeWorkspace();
      const base = key(root);
      write(root, "apps/mobile/modules/t3-native/index.ts", "export const native = 2;\n");
      git(root, "add", "-A");
      NodeAssert.notEqual(
        key(root),
        base,
        "pnpm copies this directory into node_modules at install time",
      );
    },
  );

  NodeTest.test("ignores files that cannot change an install", () => {
    const root = makeWorkspace();
    const base = key(root);
    write(root, "apps/web/src/main.ts", "export const changed = true;\n");
    write(root, ".repos/vendored/package.json", '{"name":"vendored","version":"2"}');
    write(root, "README.md", "docs\n");
    git(root, "add", "-A");
    NodeAssert.equal(key(root), base);
  });

  NodeTest.test("counts everything in a workspace manifest except its export map", () => {
    const root = makeWorkspace();
    const withManifest = (relative, manifest) => {
      write(root, relative, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
      git(root, "add", "-A");
      return key(root);
    };
    const web = "apps/web/package.json";
    const base = key(root);
    const seen = new Set([base]);
    const record = (name, value) => {
      NodeAssert.ok(!seen.has(value), `${name} must change the key`);
      seen.add(value);
    };
    // pnpm links workspace packages, so an export map is read from the live manifest.
    for (const exports of [{ "./a": "./src/a.ts" }, { "./*": "./src/*.ts" }, "./src/main.ts", null])
      NodeAssert.equal(withManifest(web, { name: "web", exports }), base);
    const exports = { "./a": "./src/a.ts" };
    record("dependency", withManifest(web, { name: "web", dependencies: { a: "1" }, exports }));
    record("bin", withManifest(web, { name: "web", bin: "./cli.js", exports }));
    record("name", withManifest(web, { name: "renamed", exports }));
    // Not JSON, so nothing can be left out of it.
    record("unreadable manifest", withManifest(web, "{"));
    record("another unreadable manifest", withManifest(web, "{ "));
    withManifest(web, { name: "web" });
    // pnpm copies this directory, manifest included.
    const copied = "apps/mobile/modules/t3-native/package.json";
    record("copied package", withManifest(copied, { name: "native" }));
    record("export of a copied package", withManifest(copied, { name: "native", exports }));
  });

  NodeTest.test("does not depend on which files a sparse checkout left on disk", () => {
    const root = makeWorkspace();
    const base = key(root);
    NodeFS.rmSync(NodePath.join(root, "apps/server/package.json"));
    NodeFS.rmSync(NodePath.join(root, "apps/mobile/modules/t3-native/index.ts"));
    NodeAssert.equal(key(root), base);
  });

  NodeTest.test("refuses an unusable environment", () => {
    const root = makeWorkspace();
    NodeAssert.throws(() => key(root, { node: "latest" }), /invalid Node\.js version/);
    NodeAssert.throws(() => key(root, { env: { RUNNER_OS: "" } }), /unusable runner os/);
    write(root, "package.json", JSON.stringify({ packageManager: "npm@10.0.0" }));
    NodeAssert.throws(() => key(root), /not a pnpm version/);
    NodeAssert.equal(Image.parsePnpmVersion("pnpm@12.14.0+sha512.abc"), "12.14.0");
    NodeAssert.equal(Image.electronState({}), "unset");
    NodeAssert.equal(Image.electronState({ ELECTRON_SKIP_BINARY_DOWNLOAD: "1" }), "set-1");
    NodeAssert.equal(Image.electronState({ ELECTRON_SKIP_BINARY_DOWNLOAD: "" }), "set-empty");
  });

  NodeTest.test("lists directory dependencies once and ignores tarballs", () => {
    NodeAssert.deepEqual(Image.directoryDependencies(`${LOCK}${LOCK}`), [
      "apps/mobile/modules/t3-native",
    ]);
    NodeAssert.deepEqual(
      Image.directoryDependencies("resolution: {integrity: x, tarball: file:a.tgz}"),
      [],
    );
  });
});

function installedWorkspace() {
  const root = makeWorkspace();
  write(root, "node_modules/.modules.yaml", "layoutVersion: 5\n");
  write(root, "node_modules/.pnpm/react@19/node_modules/react/index.js", "x");
  write(root, "node_modules/.pnpm/zod@4/node_modules/zod/index.js", "x");
  write(root, "node_modules/.pnpm/nested/node_modules/deep/node_modules/inner.js", "x");
  NodeFS.symlinkSync(
    ".pnpm/react@19/node_modules/react",
    NodePath.join(root, "node_modules/react"),
  );
  NodeFS.mkdirSync(NodePath.join(root, "apps/web/node_modules"), { recursive: true });
  NodeFS.symlinkSync(
    "../../../node_modules/.pnpm/react@19/node_modules/react",
    NodePath.join(root, "apps/web/node_modules/react"),
  );
  NodeFS.symlinkSync(
    "../../../node_modules/.pnpm/zod@4/node_modules/zod",
    NodePath.join(root, "apps/web/node_modules/zod"),
  );
  NodeFS.symlinkSync(
    "../../../node_modules/.pnpm/missing",
    NodePath.join(root, "apps/web/node_modules/dangling"),
  );
  NodeFS.mkdirSync(NodePath.join(root, "apps/server/node_modules"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "apps/mobile-nitro/Modules/Terminal/node_modules"), {
    recursive: true,
  });
  return root;
}

NodeTest.describe("discovery and manifest", () => {
  NodeTest.test(
    "finds pnpm node_modules, including nested projects, and skips fixtures and nesting",
    () => {
      const root = installedWorkspace();
      NodeAssert.deepEqual(Image.discoverNodeModules({ root }), [
        "apps/mobile-nitro/Modules/Terminal/node_modules",
        "apps/server/node_modules",
        "apps/web/node_modules",
        "node_modules",
      ]);
    },
  );

  NodeTest.test("refuses a workspace pnpm has not installed", () => {
    const empty = makeWorkspace();
    NodeAssert.throws(() => Image.discoverNodeModules({ root: empty }), /no root node_modules/);
    NodeFS.mkdirSync(NodePath.join(empty, "node_modules"));
    NodeAssert.throws(() => Image.discoverNodeModules({ root: empty }), /pnpm has not installed/);
  });

  NodeTest.test("records entry counts and resolvable symlink probes only", () => {
    const root = installedWorkspace();
    const manifest = Image.createManifest({
      root,
      key: "k",
      env: { ...hosted, GITHUB_WORKSPACE: root },
      nodeVersion: "26.15.1",
      dirs: Image.discoverNodeModules({ root }),
      uid: 1001,
      gid: 1001,
    });
    const web = manifest.dirs.find((dir) => dir.path === "apps/web/node_modules");
    NodeAssert.equal(web.entries, 3);
    NodeAssert.deepEqual(
      web.probes.map((probe) => [probe.path, probe.real]),
      [
        ["apps/web/node_modules/react", "node_modules/.pnpm/react@19/node_modules/react"],
        ["apps/web/node_modules/zod", "node_modules/.pnpm/zod@4/node_modules/zod"],
      ],
      "the dangling link is not probed",
    );
    NodeAssert.equal(manifest.pnpm, "12.14.0");
    NodeAssert.deepEqual(Image.validateManifest(manifest, { ...manifest }), []);
  });

  NodeTest.test("rejects every mismatch between the image and this job", () => {
    const root = installedWorkspace();
    const env = { ...hosted, GITHUB_WORKSPACE: root };
    const dirs = Image.discoverNodeModules({ root });
    const manifest = Image.createManifest({
      root,
      key: "k",
      env,
      nodeVersion: "26.15.1",
      dirs,
      uid: 1001,
      gid: 1001,
    });
    const expected = { ...manifest };
    NodeAssert.deepEqual(Image.validateManifest(manifest, expected), []);

    for (const field of [
      "key",
      "workspace",
      "uid",
      "gid",
      "os",
      "arch",
      "imageOs",
      "node",
      "pnpm",
      "electron",
    ]) {
      const changed = { ...expected, [field]: typeof expected[field] === "number" ? 7 : "other" };
      NodeAssert.ok(Image.validateManifest(manifest, changed).length > 0, field);
    }
    NodeAssert.ok(
      Image.validateManifest(manifest, { ...expected, compression: { name: "lz4" } }).length > 0,
    );
    NodeAssert.ok(
      Image.validateManifest({ ...manifest, imageBytes: 5 }, { ...expected, imageBytes: 6 })
        .length > 0,
    );
    NodeAssert.ok(Image.validateManifest({ ...manifest, schema: "other" }, expected).length > 0);
    NodeAssert.ok(Image.validateManifest(null, expected).length > 0);
    NodeAssert.ok(Image.validateManifest({ ...manifest, dirs: [] }, expected).length > 0);
    const withDir = (path) => ({
      ...manifest,
      dirs: [...manifest.dirs, { path, entries: 0, probes: [] }],
    });
    for (const path of [
      "../outside/node_modules",
      "/abs/node_modules",
      "a/b",
      "a,b/node_modules",
      "a:b/node_modules",
      "a//node_modules",
      "a\\b/node_modules",
    ]) {
      NodeAssert.ok(Image.validateManifest(withDir(path), expected).length > 0, path);
    }
    NodeAssert.ok(
      Image.validateManifest(withDir("node_modules"), expected).some((problem) =>
        /duplicate/.test(problem),
      ),
    );
    const rootless = {
      ...manifest,
      dirs: manifest.dirs.filter((dir) => dir.path !== "node_modules"),
    };
    NodeAssert.ok(
      Image.validateManifest(rootless, expected).some((problem) =>
        /root node_modules/.test(problem),
      ),
    );
  });
});

const MANIFEST = {
  schema: Image.SCHEMA,
  key: "k",
  workspace: "/work/repo",
  uid: 1,
  gid: 1,
  os: "linux",
  arch: "x64",
  imageOs: "ubuntu24",
  node: "26.15.1",
  pnpm: "12.14.0",
  electron: "unset",
  compression: { ...Image.COMPRESSION },
  dirs: [
    { path: "apps/mobile/node_modules", entries: 2, probes: [] },
    {
      path: "apps/web/node_modules",
      entries: 3,
      probes: [{ path: "apps/web/node_modules/react", real: "node_modules/.pnpm/react" }],
    },
    { path: "node_modules", entries: 4, probes: [] },
  ],
};

NodeTest.describe("mount plan", () => {
  const plan = Image.planMount({
    manifest: MANIFEST,
    workspace: "/work/repo",
    stateDir: "/tmp/jones-node-modules",
    imagePath: "/tmp/image/node_modules.sqsh",
    exists: (directory) => directory !== "/work/repo/apps/mobile",
  });

  NodeTest.test("mounts the read-only image first, then one overlay per present project", () => {
    NodeAssert.deepEqual(plan.image.argv, [
      "mount",
      "-t",
      "squashfs",
      "-o",
      "ro,loop,nosuid,nodev",
      "/tmp/image/node_modules.sqsh",
      "/tmp/jones-node-modules/lower",
    ]);
    NodeAssert.deepEqual(plan.skipped, ["apps/mobile/node_modules"]);
    NodeAssert.deepEqual(
      plan.overlays.map((overlay) => overlay.path),
      ["apps/web/node_modules", "node_modules"],
    );
  });

  NodeTest.test("each overlay has its own upper and work directory on the same filesystem", () => {
    const [web, root] = plan.overlays;
    NodeAssert.deepEqual(web.argv.slice(0, 5), ["mount", "-t", "overlay", "overlay", "-o"]);
    NodeAssert.equal(
      web.argv[5],
      "lowerdir=/tmp/jones-node-modules/lower/apps/web/node_modules,upperdir=/tmp/jones-node-modules/upper/001,workdir=/tmp/jones-node-modules/work/001,nosuid,nodev",
    );
    NodeAssert.equal(web.argv[6], "/work/repo/apps/web/node_modules");
    NodeAssert.equal(root.upper, "/tmp/jones-node-modules/upper/002");
    NodeAssert.equal(
      new Set(plan.overlays.flatMap((overlay) => [overlay.upper, overlay.work])).size,
      4,
    );
    for (const overlay of plan.overlays) {
      NodeAssert.ok(overlay.upper.startsWith("/tmp/jones-node-modules/"));
      NodeAssert.ok(overlay.work.startsWith("/tmp/jones-node-modules/"));
    }
  });

  NodeTest.test("refuses paths that overlayfs options cannot carry", () => {
    for (const workspace of ["/work/a,b", "/work/a:b", "/work/a\\b"]) {
      NodeAssert.throws(
        () =>
          Image.planMount({
            manifest: MANIFEST,
            workspace,
            stateDir: "/tmp/s",
            imagePath: "/tmp/i",
            exists: () => true,
          }),
        /cannot carry/,
      );
    }
  });
});

// A fake privileged runner that records commands, can fail on demand and, like the kernel,
// makes the image's embedded manifest appear once the image is "mounted".
function fakeKernel({ failOn, embedded, failUnmount } = {}) {
  const calls = [];
  const privileged = (argv) => {
    calls.push(argv);
    const text = argv.join(" ");
    if (failOn && failOn(argv)) return { status: 32, stdout: "", stderr: "mount: wrong fs type" };
    if (failUnmount && argv[0] === "umount" && !argv.includes("-l"))
      return { status: 32, stdout: "", stderr: "target is busy" };
    if (argv[0] === "mount" && argv[2] === "squashfs" && embedded !== null) {
      NodeFS.writeFileSync(
        NodePath.join(argv.at(-1), Image.EMBEDDED_MANIFEST),
        JSON.stringify(embedded ?? MANIFEST),
      );
    }
    if (argv[0] === "rm") NodeFS.rmSync(argv.at(-1), { recursive: true, force: true });
    void text;
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, privileged };
}

function mountSetup() {
  const root = scratch();
  const workspace = NodePath.join(root, "repo");
  const runnerTemp = NodePath.join(root, "temp");
  NodeFS.mkdirSync(NodePath.join(workspace, "apps/web"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(workspace, "apps/mobile"), { recursive: true });
  NodeFS.mkdirSync(runnerTemp, { recursive: true });
  const manifest = { ...MANIFEST, workspace };
  const stateDir = NodePath.join(runnerTemp, "jones-node-modules");
  return {
    root,
    workspace,
    runnerTemp,
    stateDir,
    manifest,
    imagePath: NodePath.join(runnerTemp, "image.sqsh"),
  };
}

NodeTest.describe("mounting", () => {
  NodeTest.test("mounts the image and every overlay, then verifies the merged tree", () => {
    const setup = mountSetup();
    const kernel = fakeKernel({ embedded: setup.manifest });
    let verified = false;
    const result = Image.mountImage({
      ...setup,
      privileged: kernel.privileged,
      verify: () => {
        verified = true;
        return [];
      },
    });
    NodeAssert.equal(result.mounted, true);
    NodeAssert.equal(result.directories, 3);
    NodeAssert.ok(verified);
    NodeAssert.deepEqual(
      kernel.calls.map((argv) => argv[2]),
      ["squashfs", "overlay", "overlay", "overlay"],
    );
    const state = JSON.parse(
      NodeFS.readFileSync(NodePath.join(setup.stateDir, "mounts.json"), "utf8"),
    );
    NodeAssert.equal(state.mounts.length, 4);
  });

  NodeTest.test("leaves an install already in place alone", () => {
    const setup = mountSetup();
    NodeFS.mkdirSync(NodePath.join(setup.workspace, "node_modules/.pnpm"), { recursive: true });
    const kernel = fakeKernel({ embedded: setup.manifest });
    const result = Image.mountImage({ ...setup, privileged: kernel.privileged });
    NodeAssert.equal(result.mounted, false);
    NodeAssert.match(result.reason, /already has content/);
    NodeAssert.deepEqual(kernel.calls, []);
    NodeAssert.equal(
      Image.mountImage({
        ...setup,
        allowPopulated: true,
        privileged: fakeKernel({ embedded: setup.manifest }).privileged,
        verify: () => [],
      }).mounted,
      true,
    );
  });

  NodeTest.test(
    "a failing overlay unmounts everything already mounted, in reverse, and reports false",
    () => {
      const setup = mountSetup();
      let overlays = 0;
      const kernel = fakeKernel({
        embedded: setup.manifest,
        failOn: (argv) => argv[2] === "overlay" && ++overlays === 3,
      });
      const result = Image.mountImage({
        ...setup,
        privileged: kernel.privileged,
        verify: () => [],
      });
      NodeAssert.equal(result.mounted, false);
      NodeAssert.match(result.reason, /overlay for .* failed/);
      const unmounts = kernel.calls
        .filter((argv) => argv[0] === "umount")
        .map((argv) => argv.at(-1));
      NodeAssert.deepEqual(
        unmounts,
        [
          NodePath.join(setup.workspace, "apps/web/node_modules"),
          NodePath.join(setup.workspace, "apps/mobile/node_modules"),
          NodePath.join(setup.stateDir, "lower"),
        ],
        "the two mounted overlays in reverse, then the image; the failed one was never mounted",
      );
      NodeAssert.ok(
        kernel.calls.some((argv) => argv[0] === "rm"),
        "root-owned state is removed",
      );
      NodeAssert.equal(NodeFS.existsSync(setup.stateDir), false);
    },
  );

  NodeTest.test("a failing image mount falls back with nothing to unmount", () => {
    const setup = mountSetup();
    const kernel = fakeKernel({ failOn: (argv) => argv[2] === "squashfs" });
    const result = Image.mountImage({ ...setup, privileged: kernel.privileged });
    NodeAssert.equal(result.mounted, false);
    NodeAssert.match(result.reason, /mounting the image failed/);
    NodeAssert.deepEqual(
      kernel.calls.filter((argv) => argv[0] === "umount"),
      [],
    );
  });

  NodeTest.test("a missing or different embedded manifest is corruption and falls back", () => {
    for (const embedded of [null, { ...MANIFEST, key: "someone else" }]) {
      const setup = mountSetup();
      const kernel = fakeKernel({
        embedded: embedded === null ? null : { ...embedded, workspace: setup.workspace },
      });
      const result = Image.mountImage({
        ...setup,
        privileged: kernel.privileged,
        verify: () => [],
      });
      NodeAssert.equal(result.mounted, false);
      NodeAssert.match(result.reason, /manifest/);
      NodeAssert.ok(
        kernel.calls.some((argv) => argv[0] === "umount"),
        "the image is unmounted again",
      );
    }
  });

  NodeTest.test("a tree that fails verification is unmounted and falls back", () => {
    const setup = mountSetup();
    const kernel = fakeKernel({ embedded: setup.manifest });
    const result = Image.mountImage({
      ...setup,
      privileged: kernel.privileged,
      verify: () => ["node_modules has 1 entries, expected 4"],
    });
    NodeAssert.equal(result.mounted, false);
    NodeAssert.match(result.reason, /failed verification/);
    NodeAssert.equal(kernel.calls.filter((argv) => argv[0] === "umount").length, 4);
  });

  NodeTest.test("a busy mount is detached lazily so teardown still completes", () => {
    const setup = mountSetup();
    const kernel = fakeKernel({ embedded: setup.manifest, failUnmount: true });
    const result = Image.mountImage({
      ...setup,
      privileged: kernel.privileged,
      verify: () => ["bad"],
    });
    NodeAssert.equal(result.mounted, false);
    NodeAssert.ok(kernel.calls.some((argv) => argv.includes("-l")));
  });

  NodeTest.test(
    "teardown is idempotent, tolerates a missing state file and only removes its own directory",
    () => {
      const setup = mountSetup();
      const kernel = fakeKernel();
      NodeAssert.deepEqual(
        Image.teardown({
          stateDir: setup.stateDir,
          runnerTemp: setup.runnerTemp,
          privileged: kernel.privileged,
        }),
        { unmounted: [], failed: [] },
      );
      NodeFS.mkdirSync(setup.stateDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(setup.stateDir, "mounts.json"),
        JSON.stringify({ mounts: ["/a", "/b"] }),
      );
      const result = Image.teardown({
        stateDir: setup.stateDir,
        runnerTemp: setup.runnerTemp,
        privileged: kernel.privileged,
      });
      NodeAssert.deepEqual(result.unmounted, ["/b", "/a"]);
      NodeAssert.deepEqual(
        Image.teardown({
          stateDir: setup.stateDir,
          runnerTemp: setup.runnerTemp,
          privileged: kernel.privileged,
        }),
        { unmounted: [], failed: [] },
      );

      for (const stateDir of [
        setup.runnerTemp,
        "/",
        NodePath.join(setup.runnerTemp, "not-ours"),
        NodePath.join(setup.runnerTemp, "..", "jones-node-modules"),
      ]) {
        const probe = fakeKernel();
        Image.teardown({ stateDir, runnerTemp: setup.runnerTemp, privileged: probe.privileged });
        NodeAssert.deepEqual(
          probe.calls.filter((argv) => argv[0] === "rm"),
          [],
          `must not remove ${stateDir}`,
        );
      }
    },
  );

  NodeTest.test("teardown keeps the state when an unmount cannot complete", () => {
    const setup = mountSetup();
    NodeFS.mkdirSync(setup.stateDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(setup.stateDir, "mounts.json"),
      JSON.stringify({ mounts: ["/a"] }),
    );
    const privileged = (argv) => ({
      status: argv[0] === "umount" ? 1 : 0,
      stdout: "",
      stderr: "busy",
    });
    const result = Image.teardown({
      stateDir: setup.stateDir,
      runnerTemp: setup.runnerTemp,
      privileged,
    });
    NodeAssert.deepEqual(result.failed, ["/a"]);
    NodeAssert.equal(NodeFS.existsSync(setup.stateDir), true);
  });
});

NodeTest.describe("verification of a merged tree", () => {
  NodeTest.test("accepts the installed tree and reports counts and links that differ", () => {
    const root = installedWorkspace();
    const env = { ...hosted, GITHUB_WORKSPACE: root };
    const manifest = Image.createManifest({
      root,
      key: "k",
      env,
      nodeVersion: "26.15.1",
      dirs: Image.discoverNodeModules({ root }),
      uid: 1,
      gid: 1,
    });
    const plan = Image.planMount({
      manifest,
      workspace: root,
      stateDir: NodePath.join(root, "s"),
      imagePath: "i",
      exists: NodeFS.existsSync,
    });
    NodeAssert.deepEqual(Image.verifyMounted({ manifest, workspace: root, plan }), []);

    write(root, "apps/web/node_modules/extra", "x");
    NodeAssert.match(
      Image.verifyMounted({ manifest, workspace: root, plan })[0],
      /apps\/web\/node_modules has 4 entries, expected 3/,
    );
    NodeFS.rmSync(NodePath.join(root, "apps/web/node_modules/extra"));

    NodeFS.unlinkSync(NodePath.join(root, "apps/web/node_modules/react"));
    NodeFS.symlinkSync(
      "../../../node_modules/.pnpm/zod@4/node_modules/zod",
      NodePath.join(root, "apps/web/node_modules/react"),
    );
    NodeAssert.match(
      Image.verifyMounted({ manifest, workspace: root, plan })[0],
      /resolves to .*zod/,
    );
  });
});

// Runs a command with a private GITHUB_OUTPUT file and returns what it wrote. Console
// annotations are captured so the test run stays readable.
function runCommand(command, env) {
  const output = NodePath.join(scratch(), "github-output");
  NodeFS.writeFileSync(output, "");
  const written = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    command({ ...env, GITHUB_OUTPUT: output });
  } finally {
    process.stdout.write = original;
  }
  const outputs = Object.fromEntries(
    NodeFS.readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return { outputs, log: written.join("") };
}

NodeTest.describe("commands", () => {
  NodeTest.test(
    "key is disabled, with a notice, on a self-hosted runner and under the kill switch",
    () => {
      const workspace = makeWorkspace();
      for (const [env, reason] of [
        [
          { ...hosted, GITHUB_WORKSPACE: workspace, RUNNER_ENVIRONMENT: "self-hosted" },
          /not github-hosted/,
        ],
        [
          { ...hosted, GITHUB_WORKSPACE: workspace, JONES_CI_SQUASHFS_NM: "off" },
          /JONES_CI_SQUASHFS_NM repository variable is off/,
        ],
        [{}, /not running in GitHub Actions/],
      ]) {
        const { outputs, log } = runCommand(Image.commandKey, {
          ...env,
          JONES_NM_NODE_VERSION: "26.15.1",
        });
        NodeAssert.deepEqual(outputs, { enabled: "false" });
        NodeAssert.match(log, /^::notice::SquashFS node_modules image disabled: /);
        NodeAssert.match(log, reason);
      }
    },
  );

  NodeTest.test("key on a hosted runner publishes the key and enables the image", () => {
    const workspace = makeWorkspace();
    const { outputs } = runCommand(Image.commandKey, {
      ...hosted,
      GITHUB_WORKSPACE: workspace,
      JONES_NM_NODE_VERSION: "26.15.1",
    });
    NodeAssert.equal(outputs.enabled, "true");
    NodeAssert.match(
      outputs.key,
      /^jones-nm-sqsh-v1-linux-x64-ubuntu24-node26\.15\.1-pnpm12\.14\.0-el-unset-[0-9a-f]{32}$/,
    );
  });

  NodeTest.test("key degrades to disabled, not to a failure, when the checkout is unusable", () => {
    const empty = scratch();
    const { outputs, log } = runCommand(Image.commandKey, {
      ...hosted,
      GITHUB_WORKSPACE: empty,
      JONES_NM_NODE_VERSION: "26.15.1",
    });
    NodeAssert.deepEqual(outputs, { enabled: "false" });
    NodeAssert.match(
      log,
      /^::warning::SquashFS node_modules image disabled: could not compute its key/,
    );
  });

  NodeTest.test("mount reports a miss without touching anything", () => {
    for (const hit of ["", "false", undefined]) {
      const { outputs, log } = runCommand(Image.commandMount, {
        ...hosted,
        JONES_NM_KEY: "k",
        JONES_NM_CACHE_HIT: hit,
      });
      NodeAssert.deepEqual(outputs, { mounted: "false" });
      NodeAssert.match(log, /No SquashFS node_modules image for k/);
    }
  });

  NodeTest.test(
    "mount never reaches sudo on a self-hosted runner, a local host or under the kill switch",
    () => {
      const common = {
        JONES_NM_KEY: "k",
        JONES_NM_CACHE_HIT: "true",
        JONES_NM_NODE_VERSION: "26.15.1",
      };
      for (const env of [
        { ...hosted, ...common, RUNNER_ENVIRONMENT: "self-hosted" },
        { ...hosted, ...common, JONES_CI_SQUASHFS_NM: "off" },
        { ...common },
      ]) {
        const { outputs, log } = runCommand(Image.commandMount, env);
        NodeAssert.deepEqual(outputs, { mounted: "false" });
        NodeAssert.match(log, /^::warning::SquashFS node_modules image not used: /);
      }
    },
  );

  NodeTest.test(
    "mount falls back on a missing, corrupt or mismatched manifest before any mount",
    () => {
      const workspace = makeWorkspace();
      const temp = scratch();
      const imageDir = NodePath.join(temp, "jones-node-modules-image");
      NodeFS.mkdirSync(imageDir);
      const env = {
        ...hosted,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: temp,
        JONES_NM_KEY: "k",
        JONES_NM_CACHE_HIT: "true",
        JONES_NM_NODE_VERSION: "26.15.1",
      };

      let result = runCommand(Image.commandMount, env);
      NodeAssert.equal(result.outputs.mounted, "false");
      NodeAssert.match(result.log, /manifest|ENOENT/i, "no sidecar manifest");

      NodeFS.writeFileSync(NodePath.join(imageDir, Image.IMAGE_FILE), "not an image");
      NodeFS.writeFileSync(NodePath.join(imageDir, Image.MANIFEST_FILE), "{ not json");
      result = runCommand(Image.commandMount, env);
      NodeAssert.equal(result.outputs.mounted, "false");

      NodeFS.writeFileSync(
        NodePath.join(imageDir, Image.MANIFEST_FILE),
        JSON.stringify({ ...MANIFEST, workspace: "/somewhere/else" }),
      );
      result = runCommand(Image.commandMount, env);
      NodeAssert.equal(result.outputs.mounted, "false");
      NodeAssert.match(result.log, /manifest rejected: .*workspace/);
    },
  );

  NodeTest.test(
    "the CLI reports usage for an unknown command and writes nothing for teardown without state",
    () => {
      const run = (...args) =>
        NodeChildProcess.spawnSync(
          process.execPath,
          [NodePath.join(import.meta.dirname, "squashfs-node-modules.mjs"), ...args],
          {
            encoding: "utf8",
            env: { PATH: process.env.PATH },
          },
        );
      const unknown = run("frobnicate");
      NodeAssert.equal(unknown.status, 2);
      NodeAssert.match(
        unknown.stderr,
        /Usage: .*<key\|mount\|build\|verify-mount\|teardown\|prune>/,
      );
      const refused = run("verify-mount");
      NodeAssert.equal(refused.status, 1, "verifying a mount is refused outside a hosted runner");
      NodeAssert.match(refused.stdout, /^::error::cannot verify a mount here/);
    },
  );
});

NodeTest.describe("retention", () => {
  const cache = (id, key, created, ref = "refs/heads/main") => ({
    id,
    key,
    ref,
    created_at: created,
    size_in_bytes: 1,
  });

  NodeTest.test("keeps the newest images on main and lists older ones", () => {
    const listed = Image.selectPrunable([
      cache(1, `${Image.KEY_PREFIX}a`, "2026-12-01T00:00:00Z"),
      cache(2, `${Image.KEY_PREFIX}b`, "2026-12-03T00:00:00Z"),
      cache(3, `${Image.KEY_PREFIX}c`, "2026-12-02T00:00:00Z"),
      cache(4, `${Image.KEY_PREFIX}d`, "2026-12-04T00:00:00Z"),
    ]);
    NodeAssert.deepEqual(
      listed.map((entry) => entry.id),
      [3, 1],
    );
  });

  NodeTest.test("never lists the current key, other prefixes or pull request caches", () => {
    const listed = Image.selectPrunable(
      [
        cache(1, `${Image.KEY_PREFIX}old`, "2026-11-01T00:00:00Z"),
        cache(2, `${Image.KEY_PREFIX}mid`, "2026-11-02T00:00:00Z"),
        cache(3, `${Image.KEY_PREFIX}new`, "2026-11-03T00:00:00Z"),
        cache(4, `${Image.KEY_PREFIX}pr`, "2026-11-04T00:00:00Z", "refs/pull/7/merge"),
        cache(5, "vite-plus-Linux-x64-pnpm-abc", "2026-10-01T00:00:00Z"),
      ],
      { current: `${Image.KEY_PREFIX}old` },
    );
    NodeAssert.deepEqual(listed, []);
    NodeAssert.deepEqual(Image.selectPrunable([], {}), []);
  });
});

const action = readRepository(".github/actions/jones-setup-vp/action.yml");
const builder = readRepository(".github/workflows/jones-node-modules-image.yml");
const canary = readRepository(".github/workflows/jones-squashfs-canary.yml");
const ci = readRepository(".github/workflows/ci.yml");
const SETUP_VP = "voidzero-dev/setup-vp@250f29ce396baf5e8f24498e17c0dfdebabc26eb";

const usesOf = (text) =>
  [...text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)].map((match) => match[1]);

NodeTest.describe("workflow contract", () => {
  NodeTest.test(
    "uses only first-party cache actions, the repository's pinned Vite+ setup and local actions",
    () => {
      const allowed = new Set([
        "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
        "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
        SETUP_VP,
        "./.github/actions/jones-setup-vp",
      ]);
      for (const [name, text] of [
        ["action", action],
        ["builder", builder],
        ["canary", canary],
      ]) {
        for (const reference of usesOf(text))
          NodeAssert.ok(allowed.has(reference), `${name}: ${reference}`);
      }
      for (const text of [action, builder, canary]) {
        NodeAssert.doesNotMatch(
          text.replace(/^\s*#.*$/gm, ""),
          /curl|wget|add-apt-repository|ppa:|apt-key/,
        );
      }
    },
  );

  NodeTest.test(
    "the setup action restores an exact image key and keeps PR pnpm fallback restore-only",
    () => {
      const steps = action.split(/^    - /m);
      const imageKey = steps.find((step) => step.includes("name: Resolve node_modules image key"));
      const imageRestore = steps.find((step) => step.includes("name: Restore node_modules image"));
      const setupVp = steps.find((step) => step.includes("name: Setup Vite+"));
      const pnpmRestore = steps.find((step) => step.includes("name: Restore pnpm store"));
      const install = steps.find((step) => step.includes("name: Install dependencies"));
      NodeAssert.ok(imageKey && imageRestore && setupVp && pnpmRestore && install);
      NodeAssert.match(
        imageKey,
        /\n {6}if: inputs\.image == 'true' && inputs\.install-args == ''\n/,
        "the image holds a full install, so it never replaces a filtered one",
      );
      NodeAssert.match(imageRestore, /uses: actions\/cache\/restore@/);
      NodeAssert.doesNotMatch(
        imageRestore,
        /restore-keys/,
        "an approximate key would restore a stale install",
      );
      NodeAssert.match(imageRestore, /key: \$\{\{ steps\.key\.outputs\.key \}\}/);
      NodeAssert.match(imageRestore, /if: steps\.key\.outputs\.enabled == 'true'/);
      NodeAssert.match(action, /continue-on-error: true/);
      NodeAssert.match(
        setupVp,
        /cache: \$\{\{ steps\.mount\.outputs\.mounted != 'true' && runner\.os != 'macOS' && github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main' \}\}/,
      );
      NodeAssert.match(setupVp, /run-install: false\n/);
      NodeAssert.match(
        setupVp,
        new RegExp(`uses: ${SETUP_VP.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`),
      );
      NodeAssert.match(pnpmRestore, /uses: actions\/cache\/restore@/);
      NodeAssert.match(
        pnpmRestore,
        /key: vite-plus-\$\{\{ runner\.os \}\}-\$\{\{ steps\.pnpm_cache\.outputs\.arch \}\}-pnpm-\$\{\{ hashFiles\('pnpm-lock\.yaml'\) \}\}/,
      );
      NodeAssert.match(
        pnpmRestore,
        /restore-keys: \|\n\s+vite-plus-\$\{\{ runner\.os \}\}-\$\{\{ steps\.pnpm_cache\.outputs\.arch \}\}-pnpm-/,
      );
      NodeAssert.match(
        install,
        /\n {6}if: steps\.mount\.outputs\.mounted != 'true'\n {6}shell: bash\n {6}run: vp install \$\{\{ inputs\.install-args \}\}\n/,
      );
      NodeAssert.doesNotMatch(action, /uses: actions\/cache(?:\/save)?@/);
    },
  );

  NodeTest.test(
    "one Node.js version across the action, the builder, the canary, package.json and ci.yml",
    () => {
      const engines = JSON.parse(readRepository("package.json")).engines.node;
      const escaped = engines.replace(/\./g, "\\.");
      NodeAssert.match(action, new RegExp(`default: "${escaped}"`));
      NodeAssert.match(builder, new RegExp(`JONES_NM_NODE_VERSION: "${escaped}"`));
      NodeAssert.match(builder, new RegExp(`node-version: ${escaped}`));
      NodeAssert.match(canary, new RegExp(`JONES_NM_NODE_VERSION: "${escaped}"`));
      NodeAssert.match(canary, new RegExp(`node-version: "${escaped}"`));
      for (const match of ci.matchAll(/node-version: (\d+\.\d+\.\d+)/g))
        NodeAssert.equal(match[1], engines);
    },
  );

  NodeTest.test("ci.yml hooks only the listed full-install Linux jobs", () => {
    const fullInstallJobs = [
      "lint",
      "typecheck",
      "build",
      "test",
      "test_swap_cli",
      "test_desktop",
      "test_mobile",
      "test_client_runtime",
      "test_web",
      "test_server",
    ];
    const hooked = [...ci.matchAll(/uses: \.\/\.github\/actions\/jones-setup-vp/g)].length;
    NodeAssert.equal(hooked, fullInstallJobs.length);
    NodeAssert.match(
      ci,
      /\n# [^\n]*JONES_CI_SQUASHFS_NM[^\n]*\nenv:\n {2}JONES_CI_SQUASHFS_NM: \$\{\{ vars\.JONES_CI_SQUASHFS_NM \}\}\n/,
    );
    // What stays on setup-vp: filtered installs, macOS and the native matrix.
    NodeAssert.equal([...ci.matchAll(/uses: voidzero-dev\/setup-vp@/g)].length, 4);
    for (const jobName of fullInstallJobs) {
      const block = ci.split(new RegExp(`^  ${jobName}:\\n`, "m"))[1].split(/^  [a-z_]+:\n/m)[0];
      NodeAssert.match(block, /runs-on: ubuntu-24\.04/, jobName);
      NodeAssert.match(block, /uses: \.\/\.github\/actions\/jones-setup-vp/, jobName);
      NodeAssert.doesNotMatch(block, /^ +install-args:/m, jobName);
    }
  });

  NodeTest.test("the nightly oracle keeps its fresh install", () => {
    const oracle = readRepository(".github/workflows/jones-nightly-oracle.yml");
    NodeAssert.doesNotMatch(oracle, /jones-setup-vp|squashfs-node-modules/);
    NodeAssert.match(oracle, /cache: false\n\s+run-install: true/);
  });

  NodeTest.test(
    "the builder publishes from main only, once, and holds only the permissions it needs",
    () => {
      NodeAssert.match(builder, /github\.ref == 'refs\/heads\/main'/);
      NodeAssert.match(builder, /vars\.JONES_CI_SQUASHFS_NM != 'off'/);
      NodeAssert.match(
        builder,
        /concurrency:\n {2}group: jones-node-modules-image\n {2}cancel-in-progress: false/,
      );
      NodeAssert.match(builder, /^permissions:\n {2}contents: read\n/m);
      NodeAssert.doesNotMatch(builder, /secrets\./);
      const [image, prune] = builder.split(/^ {2}prune:\n/m);
      NodeAssert.doesNotMatch(image, /actions: write/);
      NodeAssert.match(prune, /actions: write/);
      NodeAssert.match(image, /uses: actions\/cache\/restore@/);
      NodeAssert.match(image, /steps\.restore\.outputs\.cache-hit != 'true'/);
      NodeAssert.ok(
        image.indexOf("verify-mount") < image.indexOf("actions/cache/save"),
        "the mount is proved before publishing",
      );
      NodeAssert.match(image, /apt-setup\.mjs --no-install-recommends squashfs-tools/);
    },
  );

  NodeTest.test("the builder's push paths cover every key input", () => {
    for (const path of [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      '"**/package.json"',
      ".pnpmfile.cjs",
      "patches/**",
      "apps/mobile/modules/**",
      "scripts/jones/ci/squashfs-node-modules.mjs",
      ".github/actions/jones-setup-vp/action.yml",
    ]) {
      NodeAssert.ok(builder.includes(path), path);
    }
  });

  NodeTest.test(
    "the mounted SquashFS canary is path-filtered, fork-guarded, cache-write-free and proves mount, Qualification.test.ts and teardown",
    () => {
      const code = canary.replace(/^\s*#.*$/gm, "");
      const triggerBlock = code.split(/^on:\n/m)[1].split(/^\S/m)[0];
      NodeAssert.match(triggerBlock, /^ {2}pull_request:\n/m);
      for (const forbidden of [
        /^ {2}push:/m,
        /^ {2}schedule:/m,
        /^ {2}workflow_dispatch:/m,
        /^ {2}pull_request_target:/m,
        /^ {2}workflow_run:/m,
      ]) {
        NodeAssert.doesNotMatch(triggerBlock, forbidden);
      }
      for (const path of [
        "scripts/jones/ci/squashfs-node-modules.mjs",
        "scripts/jones/ci/squashfs-node-modules.node-test.mjs",
        ".github/actions/jones-setup-vp/**",
        ".github/workflows/jones-node-modules-image.yml",
        ".github/workflows/jones-squashfs-canary.yml",
      ]) {
        NodeAssert.match(
          triggerBlock,
          new RegExp(`^ {6}- ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"),
          path,
        );
      }

      NodeAssert.match(code, /^permissions:\n {2}contents: read\n/m);
      NodeAssert.doesNotMatch(
        code,
        /\b(?:actions|contents|id-token|packages|pull-requests): write\b/,
      );
      NodeAssert.doesNotMatch(code, /secrets\./);
      NodeAssert.doesNotMatch(code, /uses: actions\/cache(?:\/save)?@/);
      NodeAssert.doesNotMatch(code, /\bcache:\s*true\b/);
      NodeAssert.deepEqual(usesOf(code), ["./.github/actions/jones-setup-vp"]);
      NodeAssert.match(code, /runs-on: ubuntu-24\.04/);
      NodeAssert.match(code, /github\.repository == 'Jones-Systems\/Jones-Code'/);
      NodeAssert.match(code, /github\.event_name == 'pull_request'/);
      NodeAssert.match(
        code,
        /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
      );
      NodeAssert.match(
        code,
        /github\.event\.pull_request\.head\.repo\.id == github\.event\.repository\.id/,
      );
      NodeAssert.match(code, /github\.event\.pull_request\.head\.repo\.fork == false/);

      const qualificationTest = "apps/server/src/jones/workspaceRetirement/Qualification.test.ts";
      NodeAssert.ok(
        NodeFS.existsSync(NodePath.join(repository, qualificationTest)),
        `canary target test must exist: ${qualificationTest}`,
      );
      NodeAssert.match(code, /apt-setup\.mjs --no-install-recommends squashfs-tools/);
      NodeAssert.match(code, /JONES_CI_SQUASHFS_NM: off/);
      NodeAssert.match(code, /node scripts\/jones\/ci\/squashfs-node-modules\.mjs key/);
      NodeAssert.match(code, /node scripts\/jones\/ci\/squashfs-node-modules\.mjs build/);
      NodeAssert.match(
        code,
        /JONES_NM_CACHE_HIT: "true"\n {8}run: node scripts\/jones\/ci\/squashfs-node-modules\.mjs mount/,
      );
      NodeAssert.match(code, /\/proc\/self\/mountinfo/);
      NodeAssert.match(code, /"squashfs"/);
      NodeAssert.match(code, /"overlay"/);
      NodeAssert.match(code, /st_dev/);
      NodeAssert.match(code, new RegExp(`vp test run ${qualificationTest.replace(/\./g, "\\.")}`));
      NodeAssert.match(code, /if: always\(\) && steps\.mount\.outputs\.mounted == 'true'/);
      NodeAssert.match(code, /\["scripts\/jones\/ci\/squashfs-node-modules\.mjs", "teardown"\]/);

      const order = [
        "squashfs-node-modules.mjs key",
        "squashfs-node-modules.mjs build",
        "squashfs-node-modules.mjs mount",
        qualificationTest,
        '"teardown"',
      ].map((marker) => code.indexOf(marker));
      for (let i = 0; i < order.length; i++) {
        NodeAssert.ok(order[i] >= 0, `missing marker at index ${i}`);
        if (i > 0) NodeAssert.ok(order[i - 1] < order[i], `wrong order at index ${i}`);
      }
    },
  );
});

const hasTool = (name) =>
  NodeChildProcess.spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;

NodeTest.describe(
  "real image",
  { skip: !(hasTool("sqfstar") && hasTool("unsquashfs") && hasTool("tar")) },
  () => {
    NodeTest.test("builds an image that preserves paths, links and the embedded manifest", () => {
      const root = installedWorkspace();
      const outDir = NodePath.join(scratch(), "out");
      const env = { ...hosted, GITHUB_WORKSPACE: root };
      const built = Image.buildImage({ root, outDir, env, nodeVersion: "26.15.1", key: "k" });
      NodeAssert.equal(built.manifest.dirs.length, 4);
      NodeAssert.equal(NodeFS.statSync(built.image).size, built.imageBytes);
      NodeAssert.deepEqual(Image.validateManifest(built.manifest, { ...built.manifest }), []);
      NodeAssert.deepEqual(
        NodeFS.readdirSync(outDir).sort(),
        [Image.IMAGE_FILE, Image.MANIFEST_FILE].sort(),
      );

      const listing = NodeChildProcess.execFileSync("unsquashfs", ["-ll", built.image], {
        encoding: "utf8",
      });
      NodeAssert.match(listing, /squashfs-root\/\.jones-node-modules-image\.json/);
      NodeAssert.match(
        listing,
        /squashfs-root\/apps\/web\/node_modules\/react -> \.\.\/\.\.\/\.\.\/node_modules\/\.pnpm\/react@19\/node_modules\/react/,
      );
      NodeAssert.match(
        listing,
        /squashfs-root\/apps\/mobile-nitro\/Modules\/Terminal\/node_modules/,
      );
      NodeAssert.doesNotMatch(listing, /\.repos|apps\/web\/src/);

      const sidecar = JSON.parse(
        NodeFS.readFileSync(NodePath.join(outDir, Image.MANIFEST_FILE), "utf8"),
      );
      const { imageBytes, ...core } = sidecar;
      NodeAssert.equal(imageBytes, built.imageBytes);
      const embedded = JSON.parse(
        NodeChildProcess.execFileSync(
          "unsquashfs",
          ["-cat", built.image, Image.EMBEDDED_MANIFEST],
          { encoding: "utf8" },
        ),
      );
      NodeAssert.deepEqual(
        embedded,
        core,
        "the manifest inside the image matches the one beside it",
      );
    });

    NodeTest.test("a failing archiver surfaces as an error and leaves no image behind", () => {
      const root = installedWorkspace();
      const outDir = NodePath.join(scratch(), "out");
      NodeAssert.throws(
        () =>
          Image.buildImage({
            root,
            outDir,
            env: { ...hosted, GITHUB_WORKSPACE: root },
            nodeVersion: "26.15.1",
            key: "k",
            spawn: () => ({ status: 2, stdout: "", stderr: "sqfstar: no space left" }),
          }),
        /no space left/,
      );
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(outDir, Image.MANIFEST_FILE)), false);
    });
  },
);
