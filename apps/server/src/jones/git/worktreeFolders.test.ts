// oxlint-disable effecttsgo/node-builtin-import -- Exercise junctions and writes through descriptors retained across Git moves.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CheckoutCloner from "../../vcs/CheckoutCloner.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "../../vcs/GitVcsDriverCore.ts";
import { makeWorktreeCheckoutCache } from "../../vcs/worktreeCheckoutCache.ts";
import { makeClassifyManagedWorktreePath } from "../../worktreesDirectory.ts";
import { allocateManagedWorktree } from "./managedWorktreeDestination.ts";
import { readManagedRegistration } from "./managedWorktreeRollback.ts";
import { worktreeBranchFolder, worktreeProjectFolder } from "./worktreeFolders.ts";

let sharedSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined;
const nodeLayer = () =>
  sharedSpawner === undefined
    ? Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)
    : Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sharedSpawner),
      );

beforeAll(() =>
  Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Linux-only fork page-table offload for test subprocesses.
    if (process.platform !== "linux") return;
    const spawners: Array<ChildProcessSpawner.ChildProcessSpawner["Service"]> = [];
    for (let i = 0; i < 4; i++) {
      const ctx = yield* Layer.build(
        Layer.fresh(
          NodeChildProcessSpawner.layerProxyProcess({
            executable: process.execPath,
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: "1",
              NODE_OPTIONS: undefined,
              WATCH_REPORT_DEPENDENCIES: undefined,
            },
          }),
        ).pipe(Layer.provide(NodeServices.layer)),
      );
      spawners.push(Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner));
    }
    let cursor = 0;
    sharedSpawner = ChildProcessSpawner.make((command) =>
      spawners[cursor++ % spawners.length]!.spawn(command),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedSpawner = undefined;
      }),
    );
  }),
);

describe("worktreeProjectFolder", () => {
  it.effect("separates projects whose folders share a name and keeps each one stable", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const a = worktreeProjectFolder("/a/app", path);
      const b = worktreeProjectFolder("/b/app", path);
      assert.notStrictEqual(a, b);
      assert.match(a, /^app-[0-9a-f]{8}$/);
      assert.match(b, /^app-[0-9a-f]{8}$/);
      // The same root spelled with a trailing slash or `..` is the same project.
      assert.strictEqual(worktreeProjectFolder("/a/app/", path), a);
      assert.strictEqual(worktreeProjectFolder("/a/app/sub/..", path), a);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stays one bounded path segment for long, unicode and root names", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      for (const root of [`/x/${"a".repeat(200)}`, `/x/${"界".repeat(60)}`, "/"]) {
        const folder = worktreeProjectFolder(root, path);
        assert.notInclude(folder, path.sep);
        assert.isAtMost(Buffer.byteLength(folder), 73);
        assert.match(folder, /-[0-9a-f]{8}$/);
      }
      assert.match(worktreeProjectFolder("/", path), /^project-[0-9a-f]{8}$/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("worktreeBranchFolder", () => {
  it.effect("keeps branches that differ only by slash and dash apart within 40 bytes", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const slash = worktreeBranchFolder("/a/app", "feature/login", path);
      const dash = worktreeBranchFolder("/a/app", "feature-login", path);
      assert.notStrictEqual(slash, dash);
      assert.match(slash, /^feature-login-[0-9a-f]{16}$/);
      assert.notStrictEqual(slash, worktreeBranchFolder("/b/app", "feature/login", path));
      for (const branch of [`feature/${"a".repeat(90)}`, "😀".repeat(60), "界".repeat(80)]) {
        assert.isAtMost(Buffer.byteLength(worktreeBranchFolder("/a/app", branch, path)), 40);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe.concurrent("managed worktree folders on disk", () => {
  let repositoryTemplate: string;
  let templateStartCommit: string;
  let templateTree: string;
  const fsHooks = {
    afterReaddir: new Set<(target: unknown) => void>(),
    afterLstat: new Set<(target: unknown) => void>(),
    beforeLinkSync: new Set<(from: unknown, to: unknown) => void>(),
    afterLinkSync: new Set<(from: unknown, to: unknown) => void>(),
    afterUnlinkSync: new Set<(target: unknown) => void>(),
    beforeRmdirSync: new Set<(dir: unknown) => void>(),
    afterRmdirSync: new Set<(dir: unknown) => void>(),
  };
  const registerHook = <T extends (...args: never[]) => void>(set: Set<T>, listener: T) => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
  const fixture = Effect.fn("worktreeFolders.test.fixture")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "jones-worktree-folders-" }),
    );
    const configLayer = ServerConfig.layerTest(root, path.join(root, "state"));
    const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
    const driver = yield* GitVcsDriver.GitVcsDriver.pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(Layer.provide(configLayer), Layer.provide(nodeLayer())),
      ),
    );
    const classify = yield* makeClassifyManagedWorktreePath.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provide(ServerSettings.layerTest()),
    );
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "worktreeFolders.test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const repository = Effect.fn("worktreeFolders.test.repository")(function* (cwd: string) {
      yield* fs.makeDirectory(path.dirname(cwd), { recursive: true });
      yield* fs.copy(repositoryTemplate, cwd);
      return cwd;
    });
    const sparse = Effect.fn("worktreeFolders.test.sparse")(function* (cwd: string) {
      yield* fs.writeFileString(
        path.join(cwd, "t3.json"),
        '{"worktreeSparsePatternsPath":"patterns"}',
      );
      yield* fs.writeFileString(path.join(cwd, "patterns"), "/*\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-qm", "sparse fixture"]);
    });
    return { fs, path, root, config, driver, classify, git, repository, sparse };
  });

  // The seed has no linked worktrees. Each case copies its own objects, config and refs.
  beforeAll(() =>
    Effect.gen(function* () {
      const { fs, path, root, git } = yield* fixture();
      repositoryTemplate = path.join(root, "seed");
      yield* fs.makeDirectory(repositoryTemplate, { recursive: true });
      yield* git(repositoryTemplate, ["init", "-q", "-b", "main"]);
      yield* git(repositoryTemplate, ["config", "user.name", "Synthetic Fixture"]);
      yield* git(repositoryTemplate, ["config", "user.email", "fixture@example.invalid"]);
      yield* git(repositoryTemplate, ["config", "commit.gpgsign", "false"]);
      yield* fs.writeFileString(path.join(repositoryTemplate, "README.md"), "synthetic\n");
      yield* git(repositoryTemplate, ["add", "."]);
      yield* git(repositoryTemplate, ["commit", "-qm", "synthetic base"]);
      templateStartCommit = yield* git(repositoryTemplate, ["rev-parse", "HEAD"]);
      templateTree = yield* git(repositoryTemplate, ["ls-tree", "-rtz", "HEAD"]);

      // Install path-scoped FS interception dispatchers once so tests with isolated temp dirs
      // can run concurrently without racing on global spies or ESM export sync.
      const { readdir, lstat } = NodeFS.promises;
      const builtins = process.getBuiltinModule("node:fs");
      const { linkSync, unlinkSync, rmdirSync } = builtins;
      const spies = [
        vi.spyOn(NodeFS.promises, "readdir").mockImplementation(async (...args) => {
          const names = await readdir(...args);
          for (const listener of fsHooks.afterReaddir) listener(args[0]);
          return names;
        }),
        vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
          const stat = await lstat(...args);
          for (const listener of fsHooks.afterLstat) listener(args[0]);
          return stat;
        }),
        vi.spyOn(builtins, "linkSync").mockImplementation((from, to) => {
          for (const listener of fsHooks.beforeLinkSync) listener(from, to);
          linkSync(from, to);
          for (const listener of fsHooks.afterLinkSync) listener(from, to);
        }),
        vi.spyOn(builtins, "unlinkSync").mockImplementation((target) => {
          unlinkSync(target);
          for (const listener of fsHooks.afterUnlinkSync) listener(target);
        }),
        vi.spyOn(builtins, "rmdirSync").mockImplementation((dir, options) => {
          for (const listener of fsHooks.beforeRmdirSync) listener(dir);
          rmdirSync(dir, options);
          for (const listener of fsHooks.afterRmdirSync) listener(dir);
        }),
      ];
      NodeModule.syncBuiltinESMExports();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const spy of spies) spy.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }),
      );
    }).pipe(Effect.provide(nodeLayer())),
  );

  it.effect.each(["ordinary", "observed"] as const)(
    "uses Git's physical path for %s creation through an aliased root",
    (mode) =>
      Effect.gen(function* () {
        const { fs, path, root, driver, git, repository } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        const disk = path.join(root, "disk");
        const alias = path.join(root, "alias");
        yield* fs.makeDirectory(disk);
        NodeFS.symlinkSync(disk, alias, "junction");
        const missing = mode === "ordinary" ? ["missing", "managed"] : [];
        const claimed: string[] = [];
        const journal: string[] = [];
        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: "main", newRefName: "feature" },
          {
            worktreesDirectory: path.join(alias, ...missing),
            progress: { onWorktreeClaimed: (value) => Effect.sync(() => void claimed.push(value)) },
            ...(mode === "observed"
              ? {
                  legacyPreparation: {
                    beforeEffect: (step) => Effect.sync(() => void journal.push(step.worktreePath)),
                    afterEffect: (_step, outcome, material) =>
                      Effect.sync(() => {
                        journal.push(outcome);
                        if (material)
                          journal.push(material.path, material.realPath, material.registeredPath);
                      }),
                  },
                }
              : {}),
          },
        );
        const physical = yield* fs.realPath(created.worktree.path);
        assert.equal(
          path.dirname(physical),
          path.join(disk, ...missing, worktreeProjectFolder(cwd, path)),
        );
        const registration = yield* git(cwd, ["worktree", "list", "--porcelain", "-z"]);
        assert.include(registration.split("\0"), `worktree ${physical}`);
        assert.equal(created.worktree.path, physical);
        assert.deepEqual(claimed, [physical]);
        if (mode === "observed")
          assert.deepEqual(journal, [physical, "settled_success", physical, physical, physical]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect(
    "refuses unverified roots and redirected generated folders before creating a branch",
    () =>
      Effect.gen(function* () {
        const { fs, path, root, driver, git, repository } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        const disk = path.join(root, "disk");
        const outside = path.join(root, "outside");
        const dangling = path.join(root, "dangling");
        const drive = path.join(root, "drive");
        yield* fs.makeDirectory(disk);
        yield* fs.makeDirectory(outside);
        NodeFS.symlinkSync(path.parse(root).root, drive, "junction");
        NodeFS.symlinkSync(path.join(root, "absent"), dangling, "junction");
        NodeFS.symlinkSync(outside, path.join(disk, worktreeProjectFolder(cwd, path)), "junction");

        // Even a regression here must never ask Git to write to an actual filesystem root.
        const commonDir = path.join(cwd, ".git");
        const refused = yield* allocateManagedWorktree(
          cwd,
          drive,
          "project",
          "branch",
          path,
          commonDir,
          Effect.succeed(commonDir),
        ).pipe(Effect.flip);
        assert.equal(refused.operation, "GitVcsDriver.createWorktree.destination");
        const slot = path.join(disk, "project");
        yield* fs.makeDirectory(slot);
        NodeFS.symlinkSync(path.join(root, "absent"), path.join(slot, "branch"), "junction");
        yield* allocateManagedWorktree(
          cwd,
          disk,
          "project",
          "branch",
          path,
          commonDir,
          Effect.succeed(commonDir),
        ).pipe(Effect.flip);

        for (const worktreesDirectory of [
          disk,
          path.join(dangling, "missing"),
          path.join(cwd, "README.md"),
        ]) {
          const error = yield* driver
            .createWorktree(
              { cwd, path: null, refName: "main", newRefName: "unsafe" },
              { worktreesDirectory },
            )
            .pipe(Effect.flip);
          assert.equal(error.operation, "GitVcsDriver.createWorktree.destination");
        }
        assert.equal(yield* git(cwd, ["branch", "--list", "unsafe"]), "");
        assert.deepEqual(yield* fs.readDirectory(outside), []);
        assert.isFalse(yield* fs.exists(path.join(root, "absent")));

        const alias = path.join(root, "explicit");
        NodeFS.symlinkSync(outside, alias, "junction");
        const requested = path.join(alias, "reserved");
        const created = yield* driver.createWorktree(
          { cwd, path: requested, refName: "main", newRefName: "reserved" },
          { worktreesDirectory: dangling },
        );
        assert.equal(created.worktree.path, requested);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect("rejects a root replaced at the same path during the observed add intent", () =>
    Effect.gen(function* () {
      const { fs, path, root, driver, git, repository } = yield* fixture();
      const cwd = yield* repository(path.join(root, "project"));
      const disk = path.join(root, "disk");
      yield* fs.makeDirectory(disk);
      const error = yield* driver
        .createWorktree(
          { cwd, path: null, refName: "main", newRefName: "swapped" },
          {
            worktreesDirectory: disk,
            legacyPreparation: {
              beforeEffect: () =>
                Effect.sync(() => {
                  NodeFS.renameSync(disk, path.join(root, "retained"));
                  NodeFS.mkdirSync(disk);
                }),
              afterEffect: () => Effect.die("Git must not have run"),
            },
          },
        )
        .pipe(Effect.flip);
      assert.equal(error.operation, "GitVcsDriver.createWorktree.preparationJournal");
      assert.deepEqual(yield* fs.readDirectory(disk), []);
      assert.equal(yield* git(cwd, ["branch", "--list", "swapped"]), "");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each(["ordinary", "failed-hook", "sparse", "observed"] as const)(
    "retains an uncertain %s checkout without handing it to caller cleanup",
    (mode) =>
      Effect.gen(function* () {
        const { fs, path, root, driver, git, repository, sparse } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        const disk = path.join(root, "disk");
        const alias = path.join(root, "alias");
        yield* fs.makeDirectory(disk);
        NodeFS.symlinkSync(disk, alias, "junction");
        if (mode === "sparse") yield* sparse(cwd);
        const hook = path.join(cwd, ".git", "hooks", "post-checkout");
        yield* fs.writeFileString(
          hook,
          `#!/usr/bin/env node
require("node:fs").renameSync(${JSON.stringify(alias)}, ${JSON.stringify(path.join(root, "old-alias"))});
process.exitCode = ${mode === "failed-hook" ? 1 : 0};
`,
        );
        yield* fs.chmod(hook, 0o755);
        const outcomes: string[] = [];
        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: "main", newRefName: "retained" },
            {
              worktreesDirectory: alias,
              progress: { onWorktreeClaimed: () => Effect.die("Unexpected claim") },
              ...(mode === "observed"
                ? {
                    legacyPreparation: {
                      beforeEffect: () => Effect.void,
                      afterEffect: (_step, outcome, claim) =>
                        Effect.sync(() => {
                          outcomes.push(outcome);
                          assert.isDefined(claim);
                        }),
                    },
                  }
                : {}),
            },
          )
          .pipe(Effect.flip);
        const [checkout] = (yield* driver.listWorktreePaths(cwd)).filter((value) => value !== cwd);
        assert.isDefined(checkout);
        assert.equal(yield* git(checkout, ["branch", "--show-current"]), "retained");
        if (mode === "observed") {
          assert.deepEqual(outcomes, ["failed_or_unknown"]);
        } else {
          if (mode === "failed-hook") {
            assert.equal(error.operation, "GitVcsDriver.createWorktree");
          } else {
            assert.equal(error.operation, "GitVcsDriver.createWorktree.registration");
            assert.include(error.detail, checkout);
          }
          assert.match(yield* git(cwd, ["worktree", "list", "--porcelain"]), /locked t3-create-/);
        }
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  const rollbackFixture = Effect.fn("worktreeFolders.test.rollback")(function* () {
    const { path, root, git, repository, fs } = yield* fixture();
    const cwd = yield* repository(path.join(root, "project"));
    const startCommit = templateStartCommit;
    const add = (name: string) =>
      Effect.gen(function* () {
        const checkout = path.join(root, name);
        yield* git(cwd, [
          "worktree",
          "add",
          "--lock",
          "--reason",
          name,
          "-b",
          name,
          checkout,
          "main",
        ]);
        const admin = yield* git(checkout, ["rev-parse", "--absolute-git-dir"]);
        return { checkout, admin };
      });
    const { checkout, admin } = yield* add("paused");
    const prepare = yield* Effect.promise(() =>
      readManagedRegistration(admin, checkout, { name: "paused", startCommit }, "paused"),
    );
    const tree = templateTree;
    const lock = NodeFS.lstatSync(path.join(admin, "locked"), { bigint: true });
    const rollback = prepare(
      checkout,
      tree,
      NodeFS.readFileSync(path.join(checkout, ".git")),
      (file) => {
        const current = NodeFS.lstatSync(file, { bigint: true });
        assert.equal(current.ino, lock.ino);
        assert.equal(current.ctimeNs, lock.ctimeNs);
      },
    );
    const snapshot = (dir: string) =>
      Object.fromEntries(
        NodeFS.readdirSync(dir, { recursive: true, encoding: "utf8" }).flatMap((name) => {
          const file = path.join(dir, name);
          const stat = NodeFS.lstatSync(file, { bigint: true });
          return stat.isFile() ? [[name, [stat.ino, NodeFS.readFileSync(file)]]] : [];
        }),
      );
    return { path, root, git, fs, cwd, startCommit, add, checkout, admin, rollback, snapshot };
  });

  const afterEnumeration = (directory: string, replace: () => void) =>
    registerHook(fsHooks.afterReaddir, (target) => {
      if (target === directory) replace();
    });
  const afterStage = (target: () => string, replace: () => void) => {
    let staged = false;
    return registerHook(fsHooks.afterLstat, (arg) => {
      if (!staged && arg === target()) {
        staged = true;
        replace();
      }
    });
  };
  const withInterception = async (dispose: () => void, action: () => Promise<void>) => {
    try {
      await action();
    } finally {
      dispose();
    }
  };

  it.effect.each(["backup", "recreated logs", "conflicting reflog", "redirected logs"] as const)(
    "restores the registration after a late arrival (%s)",
    (mode) =>
      Effect.gen(function* () {
        const { path, root, git, fs, cwd, checkout, admin, rollback } = yield* rollbackFixture();
        const list = git(cwd, ["worktree", "list", "--porcelain", "-z"]);
        const before = yield* list;
        const logs = path.join(admin, "logs");
        const outside = path.join(root, "outside");
        yield* fs.makeDirectory(outside);
        const reflog = yield* fs.readFileString(path.join(logs, "HEAD"));
        const backup = path.join(
          mode === "backup" ? admin : mode === "redirected logs" ? outside : logs,
          mode === "conflicting reflog" ? "HEAD" : "local-backup.patch",
        );
        const conflict = mode === "conflicting reflog" || mode === "redirected logs";
        yield* Effect.promise(() =>
          expect(
            withInterception(
              afterStage(
                () => path.join(rollback.registration.saved, "locked"),
                () => {
                  if (mode === "redirected logs") NodeFS.symlinkSync(outside, logs, "junction");
                  else if (mode !== "backup") NodeFS.mkdirSync(logs);
                  NodeFS.writeFileSync(backup, "only copy", { flag: "wx" });
                },
              ),
              () => rollback.registration.drain().finally(rollback.restore),
            ),
          ).rejects.toThrow(conflict ? /retained.*\.t3-files-/i : /ENOTEMPTY|EEXIST/),
        );
        assert.equal(yield* fs.readFileString(backup), "only copy");
        assert.equal(yield* list, before);
        assert.equal(yield* git(checkout, ["rev-parse", "--absolute-git-dir"]), admin);
        assert.equal(yield* git(checkout, ["ls-files"]), "README.md");
        assert.equal(yield* git(checkout, ["status", "--porcelain"]), "");
        const common = path.join(cwd, ".git");
        const saved = (yield* fs.readDirectory(common)).filter((name) =>
          name.startsWith(".t3-files-"),
        );
        assert.lengthOf(saved, conflict ? 1 : 0);
        if (mode === "redirected logs")
          assert.deepEqual(yield* fs.readDirectory(outside), ["local-backup.patch"]);
        const retained = conflict ? path.join(common, saved[0]!) : admin;
        assert.equal(yield* fs.readFileString(path.join(retained, "logs", "HEAD")), reflog);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each([
    "admin enumerated",
    "admin partially staged",
    "checkout enumerated",
    "checkout partially staged",
  ] as const)("leaves a replacement worktree intact (%s)", (mode) =>
    Effect.gen(function* () {
      const { path, root, git, cwd, startCommit, add, checkout, admin, rollback, snapshot } =
        yield* rollbackFixture();
      const peer = yield* add("peer");
      const registration = mode.startsWith("admin");
      const first = registration ? "HEAD" : "README.md";
      const partial = mode.endsWith("partially staged");
      const source = registration ? admin : checkout;
      const displaced = path.join(root, "original");
      const peerCheckout = registration ? peer.checkout : checkout;
      const peerAdmin = registration ? admin : peer.admin;
      NodeFS.writeFileSync(path.join(peer.checkout, "README.md"), "peer work\n");
      NodeFS.writeFileSync(path.join(peer.checkout, ".git"), `gitdir: ${peerAdmin}\n`);
      NodeFS.writeFileSync(path.join(peer.admin, "gitdir"), `${path.join(peerCheckout, ".git")}\n`);
      const original = snapshot(source);
      const peerFiles = snapshot(peer.checkout);
      const peerRegistration = snapshot(peer.admin);
      if (registration) yield* Effect.promise(() => rollback.files.drain());
      const tree = registration ? rollback.registration : rollback.files;
      let replaced = false;
      const replace = () => {
        NodeFS.renameSync(source, displaced);
        NodeFS.renameSync(registration ? peer.admin : peer.checkout, source);
        replaced = true;
      };
      // Return the old names or the stat of the first staged file after the swap.
      yield* Effect.promise(() =>
        expect(
          withInterception(
            partial
              ? afterStage(() => path.join(tree.saved, first), replace)
              : afterEnumeration(source, replace),
            () => tree.drain().finally(rollback.restore),
          ),
        ).rejects.toThrow(/retained.*\.t3-files-/i),
      );
      assert.isTrue(replaced);
      assert.deepEqual(snapshot(peerAdmin), peerRegistration);
      assert.deepEqual(snapshot(peerCheckout), peerFiles);
      assert.equal(yield* git(peerCheckout, ["branch", "--show-current"]), "peer");
      assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/paused"]), startCommit);
      assert.deepEqual(Object.keys(snapshot(tree.saved)), partial ? [first] : []);
      assert.deepEqual({ ...snapshot(displaced), ...snapshot(tree.saved) }, original);
      if (registration) assert.isFalse(NodeFS.existsSync(checkout));
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each([
    { change: "admin swap", boundary: "enumeration" },
    { change: "admin swap", boundary: "README.md" },
    { change: "relock", boundary: "enumeration" },
    { change: "relock", boundary: "README.md" },
    { change: "relock", boundary: ".git" },
    { change: "checkout reuse", boundary: "enumeration" },
    { change: "checkout reuse", boundary: "HEAD" },
    { change: "checkout reuse", boundary: "logs" },
    { change: "checkout reuse", boundary: "refs" },
    { change: "checkout reuse", boundary: "locked" },
  ] as const)("stops draining on counterpart $change after $boundary", ({ change, boundary }) =>
    Effect.gen(function* () {
      const { path, root, git, cwd, startCommit, add, checkout, admin, rollback, snapshot } =
        yield* rollbackFixture();
      const registration = change === "checkout reuse";
      const tree = registration ? rollback.registration : rollback.files;
      const source = registration ? admin : checkout;
      const peer = registration ? yield* add("peer") : undefined;
      if (peer) {
        NodeFS.writeFileSync(path.join(peer.admin, "gitdir"), `${path.join(checkout, ".git")}\n`);
        NodeFS.writeFileSync(path.join(peer.checkout, "README.md"), "peer work\n");
        yield* Effect.promise(() => rollback.files.drain());
      }
      const state = () => ({
        source: NodeFS.lstatSync(source, { bigint: true }).ino,
        remaining: NodeFS.readdirSync(source, { recursive: true }).sort(),
        checkout: snapshot(checkout),
        admin: snapshot(admin),
        staged: snapshot(rollback.files.saved),
        registration: registration ? snapshot(tree.saved) : undefined,
        peer: peer && snapshot(peer.admin),
      });
      let interrupted: ReturnType<typeof state> | undefined;
      const replace = () => {
        const original = path.join(root, "original");
        if (peer) NodeFS.renameSync(peer.checkout, checkout);
        else if (change === "admin swap") {
          // Even the backlink, HEAD and creation lock have the expected bytes.
          NodeFS.renameSync(admin, original);
          NodeFS.cpSync(original, admin, { recursive: true });
        } else {
          const lock = path.join(admin, "locked");
          NodeFS.renameSync(lock, original);
          NodeFS.writeFileSync(lock, "user-kept\n", { flag: "wx" });
        }
        interrupted = state();
      };
      yield* Effect.promise(() =>
        expect(
          withInterception(
            boundary === "enumeration" || boundary === "logs" || boundary === "refs"
              ? afterEnumeration(
                  boundary === "enumeration" ? source : path.join(source, boundary),
                  replace,
                )
              : afterStage(() => path.join(tree.saved, boundary), replace),
            () => tree.drain().finally(rollback.restore),
          ),
        ).rejects.toThrow(/retained.*\.t3-files-/i),
      );
      assert.isDefined(interrupted);
      assert.deepEqual(state(), interrupted);
      assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/paused"]), startCommit);
      if (peer) assert.equal(yield* git(checkout, ["branch", "--show-current"]), "peer");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each(["restore", "release"] as const)(
    "stops registration %s when the reserved checkout is replaced",
    (phase) =>
      Effect.gen(function* () {
        const { path, root, checkout, admin, rollback, snapshot } = yield* rollbackFixture();
        const { registration, files } = rollback;
        yield* Effect.promise(() => files.drain());
        yield* Effect.promise(() => registration.drain());
        const state = () => [snapshot(admin), snapshot(registration.saved), snapshot(files.saved)];
        let interrupted: ReturnType<typeof state> | undefined;
        const replace = () => {
          if (interrupted) return;
          NodeFS.renameSync(checkout, path.join(root, "original"));
          NodeFS.mkdirSync(checkout);
          NodeFS.writeFileSync(path.join(checkout, "foreign"), "only copy");
          interrupted = state();
        };
        yield* Effect.promise(() =>
          expect(
            withInterception(
              phase === "restore"
                ? registerHook(fsHooks.afterLinkSync, (_from, to) => {
                    if (to === path.join(admin, "HEAD")) replace();
                  })
                : registerHook(fsHooks.afterUnlinkSync, (target) => {
                    if (target === path.join(registration.saved, "HEAD")) replace();
                  }),
              rollback.restore,
            ),
          ).rejects.toThrow(/retained.*\.t3-files-/i),
        );
        assert.isDefined(interrupted);
        assert.deepEqual(state(), interrupted);
        assert.deepEqual(NodeFS.readdirSync(checkout), ["foreign"]);
        assert.equal(NodeFS.readFileSync(path.join(checkout, "foreign"), "utf8"), "only copy");
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each(["logs", "refs", "index", "staging root", "staged logs", "staged lock"] as const)(
    "refuses a replacement while staging the registration (%s)",
    (mode) =>
      Effect.gen(function* () {
        const { path, root, git, checkout, admin, rollback } = yield* rollbackFixture();
        const { registration } = rollback;
        const original = path.join(root, "original");
        const logs = path.join(admin, "logs");
        const enumerated =
          mode === "logs" || mode === "staged logs"
            ? logs
            : mode === "refs"
              ? path.join(admin, "refs")
              : admin;
        const index = NodeFS.readFileSync(path.join(admin, "index"));
        const log = NodeFS.readFileSync(path.join(logs, "HEAD"));
        let replacement = "";
        let inode: bigint | undefined;
        const replace = () => {
          switch (mode) {
            case "staged lock":
              replacement = path.join(registration.saved, "locked");
              NodeFS.writeFileSync(replacement, "peer lock", { flag: "wx" });
              break;
            case "index":
              replacement = path.join(admin, "index");
              NodeFS.renameSync(replacement, original);
              NodeFS.copyFileSync(original, replacement);
              break;
            default:
              replacement =
                mode === "staging root"
                  ? registration.saved
                  : mode === "staged logs"
                    ? path.join(registration.saved, "logs")
                    : enumerated;
              NodeFS.renameSync(replacement, original);
              NodeFS.mkdirSync(replacement);
              if (mode === "logs")
                NodeFS.writeFileSync(path.join(replacement, "HEAD"), "peer history");
          }
          inode = NodeFS.lstatSync(replacement, { bigint: true }).ino;
        };
        yield* Effect.promise(() =>
          expect(
            withInterception(afterEnumeration(enumerated, replace), () =>
              registration.drain().finally(rollback.restore),
            ),
          ).rejects.toThrow(/Replaced rollback|retained.*\.t3-files-/i),
        );
        assert.isDefined(inode);
        assert.equal(NodeFS.lstatSync(replacement, { bigint: true }).ino, inode);
        if (mode === "staged lock")
          assert.equal(NodeFS.readFileSync(replacement, "utf8"), "peer lock");
        else if (mode === "index") assert.deepEqual(NodeFS.readFileSync(original), index);
        else if (mode === "logs")
          assert.equal(NodeFS.readFileSync(path.join(logs, "HEAD"), "utf8"), "peer history");
        else assert.deepEqual(NodeFS.readdirSync(replacement), []);
        assert.deepEqual(NodeFS.readFileSync(path.join(admin, "index")), index);
        assert.deepEqual(
          NodeFS.readFileSync(path.join(mode === "logs" ? original : logs, "HEAD")),
          log,
        );
        assert.equal(NodeFS.readFileSync(path.join(admin, "locked"), "utf8"), "paused\n");
        assert.equal(yield* git(checkout, ["branch", "--show-current"]), "paused");
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  const cancellationCases = [
    "moved",
    "dirty",
    "committed",
    "relocked",
    "late-tip",
    "adopted",
    "linked-adoption",
    "moving",
    "late-write",
    "relative-write",
    "ignored-write",
    "tracked-write",
    "descriptor-write",
    "descriptor-after-drain",
    "admin-reused",
    "checkout-reused",
    "checkout-reused-during-drain",
    "admin-swapped",
    "admin-before-drain",
    "backlink-failure",
    "admin-backup",
    "admin-late",
    "admin-reflog",
    "unchanged",
  ] as const;
  const rmdirInterceptionModes = new Set<(typeof cancellationCases)[number]>([
    "descriptor-after-drain",
    "admin-reused",
    "admin-swapped",
    "checkout-reused",
    "backlink-failure",
  ]);
  const cancellation = {
    title: "cancels a paused hook with a %s managed registration",
    run: (mode: (typeof cancellationCases)[number]) =>
      Effect.gen(function* () {
        const { fs, path, root, config, git, repository } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        if (mode === "ignored-write") {
          yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "notes.txt\n");
          yield* fs.makeDirectory(path.join(cwd, "docs"));
          yield* fs.writeFileString(path.join(cwd, "docs", "nested"), "original");
          yield* git(cwd, ["add", "docs/nested"]);
          yield* git(cwd, ["commit", "-qm", "nested fixture"]);
        }
        const peer = path.join(root, "peer");
        if (mode === "linked-adoption")
          yield* git(cwd, ["worktree", "add", "-b", "peer", peer, "main"]);
        const start = yield* git(cwd, ["rev-parse", "HEAD"]);
        const hook = path.join(cwd, ".git", "hooks", "post-checkout");
        // Keep the hook alive until cancellation, with no handle on the directory being moved.
        yield* fs.writeFileString(
          hook,
          `#!/usr/bin/env node
if (${mode === "admin-backup"}) {
  const fs = require("node:fs");
  const admin = fs.readFileSync(".git", "utf8").trim().slice("gitdir: ".length);
  fs.writeFileSync(require("node:path").join(admin, "local-backup.patch"), "only copy", { flag: "wx" });
}
process.chdir(${JSON.stringify(root)});
const gate = require("node:fs").watch(__filename, () => gate.close());
process.stderr.write("Updating files:  50% (1/1000)\\n");
`,
        );
        yield* fs.chmod(hook, 0o755);
        const started = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let checkout = "";
        let relocked = false;
        let lateTip = "";
        let isolated = "";
        let originalInode: bigint | undefined;
        let arrival = "";
        let admin = "";
        const replaceAdmin = () => {
          NodeFS.mkdirSync(admin);
          NodeFS.mkdirSync(peer);
          NodeFS.writeFileSync(path.join(peer, ".git"), `gitdir: ${admin}\n`);
          NodeFS.writeFileSync(path.join(admin, "gitdir"), `${path.join(peer, ".git")}\n`);
          NodeFS.writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/peer\n");
          NodeFS.writeFileSync(path.join(admin, "commondir"), "../..\n");
        };
        let adopted = false;
        let descriptor: number | undefined;
        const descriptorWrite = mode === "descriptor-write" || mode === "descriptor-after-drain";
        const writeThroughDescriptor = () => {
          assert.isDefined(descriptor);
          assert.isNotEmpty(isolated);
          assert.isFalse(NodeFS.existsSync(isolated));
          arrival = path.join(isolated, "README.md");
          NodeFS.writeSync(descriptor, "late work\n", 0);
        };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (ChildProcess.isStandardCommand(command)) {
              const args = command.args.map(String);
              if (args.includes("move")) {
                originalInode = NodeFS.statSync(checkout, { bigint: true }).ino;
                isolated = args[args.length - 1]!;
              }
              if (mode === "moving" && args.includes("move")) {
                NodeFS.writeFileSync(path.join(checkout, "keep"), "during move", { flag: "wx" });
              }
              const removing =
                args.includes("__remove-worktree-contents") ||
                (args.includes("ls-tree") && args.includes("--full-tree"));
              if (mode === "late-write" && removing) {
                NodeFS.mkdirSync(checkout, { recursive: true });
                NodeFS.writeFileSync(path.join(checkout, "keep"), "new files", { flag: "wx" });
              }
              if (
                removing &&
                (mode === "relative-write" || mode === "ignored-write" || mode === "tracked-write")
              ) {
                // A writer with a retained cwd follows the directory across Git's move.
                assert.equal(NodeFS.statSync(isolated, { bigint: true }).ino, originalInode);
                arrival = path.join(isolated, mode === "tracked-write" ? "README.md" : "notes.txt");
                NodeFS.writeFileSync(arrival, "late work\n", {
                  flag: mode === "tracked-write" ? "r+" : "wx",
                });
              }
              if (mode === "relocked" && !relocked && args.includes("--ignored")) {
                yield* git(cwd, ["worktree", "unlock", checkout]).pipe(Effect.orDie);
                yield* git(cwd, ["worktree", "lock", "--reason", "user-kept", checkout]).pipe(
                  Effect.orDie,
                );
                relocked = true;
              }
              if (mode === "late-tip" && (args.includes("-D") || args.includes("update-ref"))) {
                lateTip = yield* git(cwd, [
                  "commit-tree",
                  "HEAD^{tree}",
                  "-p",
                  "HEAD",
                  "-m",
                  "late",
                ]).pipe(Effect.orDie);
                yield* git(cwd, ["update-ref", "refs/heads/paused", lateTip]).pipe(Effect.orDie);
              }
              if (mode === "admin-late" && args.includes("update-ref")) {
                arrival = path.join(admin, "logs", "local-backup.patch");
                NodeFS.writeFileSync(arrival, "only copy", { flag: "wx" });
              }
              if (mode === "admin-before-drain" && args.includes("update-ref")) {
                NodeFS.renameSync(admin, path.join(root, "original-admin"));
                replaceAdmin();
              }
              if (mode === "descriptor-write" && args.includes("update-ref"))
                writeThroughDescriptor();
              if (
                (mode === "adopted" && args.includes("update-ref")) ||
                (mode === "linked-adoption" &&
                  !adopted &&
                  isolated &&
                  !NodeFS.existsSync(isolated) &&
                  args.includes("--git-common-dir"))
              ) {
                // The peer adopts after the last worktree list, while rechecking the
                // repository. Both branches point at the same commit. Only HEAD changes.
                yield* git(mode === "adopted" ? cwd : peer, [
                  "symbolic-ref",
                  "HEAD",
                  "refs/heads/paused",
                ]).pipe(Effect.orDie);
                adopted = true;
              }
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(CheckoutCloner.CheckoutCloner, undefined),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const creation = yield* driver
          .createWorktree(
            { cwd, path: null, refName: "main", newRefName: "paused" },
            {
              progress: {
                onCheckoutProgress: ({ total }) =>
                  total === 1000 ? Deferred.succeed(started, undefined) : Effect.void,
                onWorktreeClaimed: () => Effect.die("Unexpected claim"),
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const [original] = (yield* driver.listWorktreePaths(cwd)).filter(
          (value) => value !== cwd && value !== peer,
        );
        assert.isDefined(original);
        const moved = path.join(root, "moved");
        if (mode === "moved") {
          yield* fs.rename(original, moved);
          yield* git(cwd, ["worktree", "repair", moved]);
        }
        checkout = mode === "moved" ? moved : original;
        admin = yield* git(checkout, ["rev-parse", "--absolute-git-dir"]);
        if (mode === "admin-backup") {
          arrival = path.join(admin, "local-backup.patch");
          assert.equal(yield* fs.readFileString(arrival), "only copy");
        }
        if (mode === "admin-reflog") {
          arrival = path.join(admin, "logs", "HEAD");
          yield* fs.writeFileString(arrival, "only copy");
        }
        if (mode === "dirty" || mode === "moved" || mode === "committed")
          yield* fs.writeFileString(path.join(checkout, "keep"), "local work");
        if (mode === "committed") {
          yield* git(checkout, ["add", "keep"]);
          yield* git(checkout, ["commit", "-qm", "local commit"]);
          assert.equal(yield* git(checkout, ["status", "--porcelain"]), "");
        }
        const list = git(cwd, ["worktree", "list", "--porcelain", "-z"]);
        const before = yield* list;
        assert.include(before.split("\0"), `worktree ${checkout}`);
        assert.match(before, /locked t3-create-/);
        if (descriptorWrite || mode === "backlink-failure") {
          descriptor = yield* Effect.acquireRelease(
            Effect.sync(() => NodeFS.openSync(path.join(checkout, "README.md"), "r+")),
            (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
          );
        }
        const replacedAdmin =
          mode === "admin-reused" || mode === "admin-swapped" || mode === "admin-before-drain";
        const reusedCheckout =
          mode === "checkout-reused" || mode === "checkout-reused-during-drain";
        const reuseCheckout = () => {
          NodeFS.mkdirSync(isolated);
          NodeFS.writeFileSync(path.join(isolated, "foreign"), "only copy");
        };
        if (mode === "checkout-reused-during-drain") {
          // The branch transaction is prepared, but the admin files are still in place.
          const dispose = afterEnumeration(admin, () => {
            if (isolated && !NodeFS.existsSync(isolated)) reuseCheckout();
          });
          yield* Effect.addFinalizer(() => Effect.sync(dispose));
        }
        let backlinkFailed = false;
        if (rmdirInterceptionModes.has(mode)) {
          // Git is waiting for commit or abort. A new physical root can take the
          // same name either side of rmdir, even if the replacement has no lock.
          const disposeBeforeRmdir = registerHook(fsHooks.beforeRmdirSync, (dir) => {
            if (dir === admin && mode === "admin-swapped") {
              NodeFS.renameSync(admin, path.join(root, "original-admin"));
              replaceAdmin();
            }
          });
          const disposeAfterRmdir = registerHook(fsHooks.afterRmdirSync, (dir) => {
            if (dir !== admin) return;
            if (mode === "admin-reused") replaceAdmin();
            else if (mode === "checkout-reused") reuseCheckout();
            else writeThroughDescriptor();
          });
          const disposeLink =
            mode === "backlink-failure"
              ? registerHook(fsHooks.beforeLinkSync, (_from, to) => {
                  if (to === path.join(admin, "gitdir")) {
                    backlinkFailed = true;
                    throw new Error("Cannot restore backlink");
                  }
                })
              : undefined;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              disposeBeforeRmdir();
              disposeAfterRmdir();
              disposeLink?.();
            }),
          );
        }
        yield* Fiber.interrupt(creation);
        if (replacedAdmin || reusedCheckout || mode === "backlink-failure") {
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/paused"]), start);
          assert.isNotEmpty(isolated);
          assert.deepEqual(
            {
              attached: yield* fs.exists(path.join(isolated, ".git")),
              foreignLock: replacedAdmin && (yield* fs.exists(path.join(admin, "locked"))),
            },
            { attached: false, foreignLock: false },
          );
          if (replacedAdmin) {
            assert.deepEqual((yield* fs.readDirectory(admin)).sort(), [
              "HEAD",
              "commondir",
              "gitdir",
            ]);
            assert.equal(
              yield* fs.readFileString(path.join(admin, "HEAD")),
              "ref: refs/heads/peer\n",
            );
            assert.equal(
              yield* fs.readFileString(path.join(admin, "gitdir")),
              `${path.join(peer, ".git")}\n`,
            );
            assert.equal(yield* fs.readFileString(path.join(admin, "commondir")), "../..\n");
            assert.equal(yield* fs.readFileString(path.join(peer, ".git")), `gitdir: ${admin}\n`);
          } else if (reusedCheckout) {
            assert.deepEqual(yield* fs.readDirectory(isolated), ["foreign"]);
            assert.equal(yield* fs.readFileString(path.join(isolated, "foreign")), "only copy");
          } else {
            assert.isTrue(backlinkFailed);
          }
          const saved = (parent: string) => {
            const dirs = NodeFS.readdirSync(parent).filter((name) => name.startsWith(".t3-files-"));
            assert.lengthOf(dirs, 1);
            return path.join(parent, dirs[0]!);
          };
          const files = saved(path.dirname(isolated));
          assert.equal(yield* fs.readFileString(path.join(files, ".git")), `gitdir: ${admin}\n`);
          assert.equal(
            yield* fs.readFileString(path.join(files, "README.md")),
            mode === "backlink-failure" ? "late work\n" : "synthetic\n",
          );
          const registration =
            mode === "admin-before-drain"
              ? path.join(root, "original-admin")
              : mode === "checkout-reused-during-drain"
                ? admin
                : saved(path.join(cwd, ".git"));
          assert.equal(
            yield* fs.readFileString(path.join(registration, "gitdir")),
            `${path.join(isolated, ".git")}\n`,
          );
          assert.equal(
            yield* fs.readFileString(path.join(registration, "HEAD")),
            "ref: refs/heads/paused\n",
          );
          assert.match(yield* fs.readFileString(path.join(registration, "locked")), /^t3-create-/);
          assert.isTrue(yield* fs.exists(path.join(registration, "index")));
          assert.isTrue(yield* fs.exists(path.join(registration, "logs", "HEAD")));
        } else if (mode === "admin-backup" || mode === "admin-late" || mode === "admin-reflog") {
          assert.isNotEmpty(arrival);
          assert.equal(yield* fs.readFileString(arrival), "only copy");
          assert.include(yield* list, "branch refs/heads/paused");
          assert.match(yield* list, /locked t3-create-/);
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/paused"]), start);
          const retained = mode === "admin-late" ? isolated : original;
          assert.equal(yield* git(retained, ["rev-parse", "--absolute-git-dir"]), admin);
          assert.equal(yield* fs.readFileString(path.join(retained, "README.md")), "synthetic\n");
        } else if (mode === "relocked") {
          assert.isTrue(relocked);
          assert.include(yield* list, "locked user-kept");
          assert.equal(yield* git(checkout, ["branch", "--show-current"]), "paused");
        } else if (mode === "late-tip") {
          assert.isNotEmpty(lateTip);
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/paused"]), lateTip);
        } else if (mode === "adopted" || mode === "linked-adoption") {
          assert.isTrue(adopted);
          const adopter = mode === "adopted" ? cwd : peer;
          assert.equal(yield* git(adopter, ["symbolic-ref", "HEAD"]), "refs/heads/paused");
          assert.equal(yield* git(adopter, ["rev-parse", "--verify", "HEAD"]), start);
        } else if (
          mode === "relative-write" ||
          mode === "ignored-write" ||
          descriptorWrite ||
          mode === "tracked-write"
        ) {
          assert.isNotEmpty(arrival);
          if (descriptorWrite) {
            assert.deepEqual(
              {
                branch: yield* git(cwd, ["branch", "--list", "paused", "--format=%(objectname)"]),
                registration: yield* fs.exists(admin),
                checkout: yield* fs.exists(arrival),
              },
              { branch: start, registration: true, checkout: true },
            );
            assert.equal(yield* git(isolated, ["rev-parse", "--absolute-git-dir"]), admin);
            assert.match(yield* list, /locked t3-create-/);
            assert.equal(yield* git(isolated, ["status", "--porcelain"]), "M README.md");
            assert.equal(NodeFS.statSync(arrival).ino, NodeFS.fstatSync(descriptor!).ino);
          }
          assert.equal(yield* fs.readFileString(arrival), "late work\n");
          if (mode === "ignored-write") {
            assert.equal(yield* fs.readFileString(path.join(isolated, "README.md")), "synthetic\n");
            assert.equal(
              yield* fs.readFileString(path.join(isolated, "docs", "nested")),
              "original",
            );
          }
          assert.include((yield* list).split("\0"), `worktree ${isolated}`);
          assert.equal(yield* git(isolated, ["branch", "--show-current"]), "paused");
          assert.equal(yield* git(isolated, ["rev-parse", "HEAD"]), start);
        } else if (mode === "moving") {
          const [retained] = (yield* driver.listWorktreePaths(cwd)).filter(
            (value) => value !== cwd,
          );
          assert.isDefined(retained);
          assert.equal(yield* git(retained, ["branch", "--show-current"]), "paused");
          assert.equal(yield* fs.readFileString(path.join(retained, "keep")), "during move");
        } else if (mode === "late-write") {
          assert.equal(yield* fs.readFileString(path.join(checkout, "keep")), "new files");
          assert.include(yield* git(cwd, ["branch", "--list", "paused"]), "paused");
        } else if (mode !== "unchanged") {
          assert.equal(yield* fs.exists(original), mode !== "moved");
          assert.equal(yield* list, before);
          assert.equal(yield* fs.readFileString(path.join(checkout, "keep")), "local work");
          assert.equal(yield* git(checkout, ["branch", "--show-current"]), "paused");
        } else {
          assert.isFalse(yield* fs.exists(original));
          assert.isFalse(yield* fs.exists(admin));
          assert.isFalse(yield* fs.exists(path.dirname(isolated)));
          assert.isEmpty(
            (yield* fs.readDirectory(path.join(cwd, ".git"))).filter((name) =>
              name.startsWith(".t3-files-"),
            ),
          );
          assert.notInclude(yield* list, original);
          assert.equal(yield* git(cwd, ["branch", "--list", "paused"]), "");
        }
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  };

  it.effect.each(cancellationCases)(cancellation.title, cancellation.run);

  it.effect.each(["ordinary", "failed-hook", "sparse", "observed"] as const)(
    "withholds custody when the %s checkout points at another registration",
    (mode) =>
      Effect.gen(function* () {
        const { fs, path, root, driver, git, repository, sparse } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        if (mode === "sparse") yield* sparse(cwd);
        const other = path.join(root, "other");
        yield* git(cwd, ["worktree", "add", "-b", "other", other, "main"]);
        const pointer = yield* fs.readFileString(path.join(other, ".git"));
        const hook = path.join(cwd, ".git", "hooks", "post-checkout");
        yield* fs.writeFileString(
          hook,
          `#!/usr/bin/env node
require("node:fs").writeFileSync(".git", ${JSON.stringify(pointer)});
process.exitCode = ${mode === "failed-hook" ? 1 : 0};
`,
        );
        yield* fs.chmod(hook, 0o755);
        const claimed: string[] = [];
        const outcomes: string[] = [];
        const result = yield* driver
          .createWorktree(
            { cwd, path: null, refName: "main", newRefName: "retained" },
            {
              progress: {
                onWorktreeClaimed: (value) => Effect.sync(() => void claimed.push(value)),
              },
              ...(mode === "observed"
                ? {
                    legacyPreparation: {
                      beforeEffect: () => Effect.void,
                      afterEffect: (_step, outcome) =>
                        Effect.sync(() => void outcomes.push(outcome)),
                    },
                  }
                : {}),
            },
          )
          .pipe(Effect.result);
        assert.deepEqual(claimed, []);
        assert.equal(result._tag, "Failure");
        const list = yield* git(cwd, ["worktree", "list", "--porcelain", "-z"]);
        const retained = list
          .split("\0\0")
          .find((row) => row.includes("branch refs/heads/retained"));
        assert.isDefined(retained);
        const target = retained.split("\0")[0]!.slice("worktree ".length);
        assert.equal(yield* fs.readFileString(path.join(target, ".git")), pointer);
        assert.equal(yield* git(other, ["branch", "--show-current"]), "other");
        if (mode === "observed") assert.deepEqual(outcomes, ["failed_or_unknown"]);
        else assert.match(retained, /locked t3-create-/);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each(["journal", "claim"] as const)(
    "stops if the Git link changes during the %s callback",
    (mode) =>
      Effect.gen(function* () {
        const { path, root, driver, git, repository } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        const other = path.join(root, "other");
        yield* git(cwd, ["worktree", "add", "-b", "other", other, "main"]);
        const replace = (checkout: string) =>
          Effect.sync(() =>
            NodeFS.copyFileSync(path.join(other, ".git"), path.join(checkout, ".git")),
          );
        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: "main", newRefName: "retained" },
            {
              progress: {
                onWorktreeClaimed:
                  mode === "claim" ? replace : () => Effect.die("Unexpected claim"),
              },
              ...(mode === "journal"
                ? {
                    legacyPreparation: {
                      beforeEffect: () => Effect.void,
                      afterEffect: (step) => replace(step.worktreePath),
                    },
                  }
                : {}),
            },
          )
          .pipe(Effect.flip);
        const list = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.include(list, "branch refs/heads/retained");
        if (mode === "claim") {
          assert.equal(error.operation, "GitVcsDriver.createWorktree.registration");
          assert.match(list, /locked t3-create-/);
        } else {
          assert.equal(error.operation, "GitVcsDriver.createWorktree.preparationJournal");
        }
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each([
    "success",
    "clean",
    "lock",
    "relocked",
    "files",
    "late-file",
    "late-index",
    "admin-backup",
    "staged-backup",
    "index",
    "moved",
    "interrupt",
  ] as const)("guards managed cache rollback during population (%s)", (mode) =>
    Effect.gen(function* () {
      const { fs, path, root, config, driver, git, repository } = yield* fixture();
      const cwd = yield* repository(path.join(root, "repo"));
      const moved = path.join(root, "moved");
      const hookReceipt = path.join(root, "post-checkout-runs");
      if (mode === "clean") {
        yield* git(cwd, ["remote", "add", "origin", "."]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        const hook = path.join(cwd, ".git", "hooks", "post-checkout");
        yield* fs.writeFileString(
          hook,
          `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(hookReceipt)}, process.argv[3] + "\\n");
`,
        );
        yield* fs.chmod(hook, 0o755);
      }
      const list = git(cwd, ["worktree", "list", "--porcelain", "-z"]);
      let before = "";
      let checkout = "";
      let backup = "";
      const cancelFallback = mode === "admin-backup" || mode === "staged-backup";
      const clone = (source: string, destination: string) =>
        Effect.gen(function* () {
          checkout = path.dirname(destination);
          if (mode === "lock" || mode === "relocked") {
            const reason = (yield* list)
              .split("\0")
              .find((field) => field.startsWith("locked t3-create-"));
            assert.isDefined(reason);
            yield* git(cwd, ["worktree", "unlock", checkout]);
            yield* git(cwd, [
              "worktree",
              "lock",
              "--reason",
              mode === "lock" ? "user-kept" : reason.slice(7),
              checkout,
            ]);
          }
          if (mode === "moved") {
            yield* fs.rename(checkout, moved);
            yield* git(cwd, ["worktree", "repair", moved]);
            checkout = moved;
          }
          if (mode === "index") yield* git(checkout, ["read-tree", "HEAD"]);
          if (mode === "admin-backup") {
            backup = path.join(
              yield* git(checkout, ["rev-parse", "--absolute-git-dir"]),
              "local-backup.patch",
            );
            yield* fs.writeFileString(backup, "only copy");
          }
          if (mode === "files" || mode === "moved" || mode === "interrupt")
            yield* fs.writeFileString(path.join(checkout, "keep"), "local work");
          before = yield* list;
          // The synthetic file stays read-only. Linking preserves nanosecond mtimes for the index.
          if (mode === "success") return yield* fs.link(source, destination);
          if (mode === "interrupt") return yield* Effect.interrupt;
          return yield* new CheckoutCloner.CheckoutCloneError({ source, destination });
        }).pipe(
          Effect.mapError(
            (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
          ),
        );
      const cache = yield* makeWorktreeCheckoutCache({
        cacheDir: config.worktreeCheckoutCacheDir,
        execute: driver.execute,
      }).pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, clone));
      assert.isDefined(cache);
      yield* cache.build(cwd, 0, "0");
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const attempts: string[] = [];
      let arrival: string | undefined;
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          const args = command.args.map(String);
          const index = args.indexOf("worktree");
          if (mode === "staged-backup" && !backup && args.includes("--ignored")) {
            const admin = NodeFS.readFileSync(path.join(checkout, ".git"), "utf8")
              .trim()
              .slice("gitdir: ".length);
            const dir = path.resolve(checkout, admin);
            const staging = NodeFS.readdirSync(dir).find((name) => name.startsWith("t3-index-"));
            assert.isDefined(staging);
            backup = path.join(dir, staging, "index");
            NodeFS.writeFileSync(backup + ".new", "only copy", { flag: "wx" });
            NodeFS.renameSync(backup + ".new", backup);
          }
          if (
            (mode === "late-file" || mode === "late-index") &&
            !arrival &&
            (args.includes("remove") || args.includes("checkout-index"))
          ) {
            const admin = NodeFS.readFileSync(path.join(checkout, ".git"), "utf8")
              .trim()
              .slice("gitdir: ".length);
            arrival =
              mode === "late-file"
                ? path.join(checkout, "README.md")
                : path.resolve(checkout, admin, "index");
            NodeFS.writeFileSync(arrival, "late arrival", { flag: "wx" });
          }
          if (
            index >= 0 &&
            !args.includes("-h") &&
            ["add", "remove", "unlock"].includes(args[index + 1]!)
          )
            attempts.push(args[index + 1]!);
        }
        return delegate.spawn(command);
      });
      const fast = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const result = yield* fast
        .createWorktree(
          {
            cwd,
            path: null,
            refName: mode === "clean" ? "origin/main" : "main",
            newRefName: "cached",
          },
          {
            fastCheckout: true,
            ...(cancelFallback ? { progress: { onWorktreeClaimed: () => Effect.interrupt } } : {}),
          },
        )
        .pipe(Effect.exit);
      // A cold cache or an unsupported cloner must never silently pass this test.
      assert.include(before, "branch refs/heads/cached");
      if (cancelFallback) {
        assert.equal(yield* fs.readFileString(backup), "only copy");
        assert.equal(yield* git(checkout, ["branch", "--show-current"]), "cached");
        assert.equal(yield* fs.readFileString(path.join(checkout, "README.md")), "synthetic\n");
      }
      if (mode === "late-file" || mode === "late-index") {
        assert.isDefined(arrival);
        assert.equal(yield* fs.readFileString(arrival), "late arrival");
      }
      if (mode === "clean") {
        assert.equal(
          yield* git(checkout, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
          "origin/main",
        );
        assert.equal(
          yield* fs.readFileString(hookReceipt),
          `${yield* git(cwd, ["rev-parse", "main"])}\n`,
        );
      }
      if (mode === "clean" || mode === "success") {
        assert.isTrue(Exit.isSuccess(result));
        assert.deepEqual(attempts, ["add"]);
        assert.equal(yield* fs.readFileString(path.join(checkout, "README.md")), "synthetic\n");
        assert.equal(yield* git(checkout, ["status", "--porcelain"]), "");
        assert.notInclude(yield* list, "locked");
        return;
      }
      assert.equal(yield* list, before);
      assert.isTrue(Exit.isFailure(result));
      assert.deepEqual(attempts, ["add"]);
      if (mode === "lock") assert.include(before, "locked user-kept");
      else assert.match(before, /locked t3-create-/);
      if (mode === "index") assert.equal(yield* git(checkout, ["ls-files"]), "README.md");
      if (mode === "files" || mode === "moved" || mode === "interrupt")
        assert.equal(yield* fs.readFileString(path.join(checkout, "keep")), "local work");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect.each(["unchanged", "foreign", "switched"] as const)(
    "rechecks an existing branch after an asynchronous claim (%s)",
    (mode) =>
      Effect.gen(function* () {
        const { fs, path, root, driver, git, repository } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        yield* fs.writeFileString(path.join(cwd, ".gitmodules"), "");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-qm", "submodule probe"]);
        yield* git(cwd, ["branch", "existing"]);
        const other = path.join(root, "other");
        yield* git(cwd, ["worktree", "add", "-b", "other", other, "main"]);
        let setup = false;
        let claimed = "";
        const result = yield* driver
          .createWorktree(
            { cwd, path: null, refName: "existing" },
            {
              submodules: "none",
              progress: {
                onWorktreeClaimed: (checkout) =>
                  Effect.gen(function* () {
                    claimed = checkout;
                    yield* Effect.yieldNow;
                    if (mode === "foreign")
                      yield* fs.copyFile(path.join(other, ".git"), path.join(checkout, ".git"));
                    if (mode === "switched") yield* git(checkout, ["switch", "-c", "switched"]);
                  }).pipe(Effect.orDie),
                onSubmodulesDisabled: () =>
                  Effect.sync(() => {
                    setup = true;
                  }),
              },
            },
          )
          .pipe(Effect.result);
        assert.isNotEmpty(claimed);
        assert.equal(setup, mode === "unchanged");
        assert.equal(result._tag, mode === "unchanged" ? "Success" : "Failure");
        assert.equal(yield* git(other, ["branch", "--show-current"]), "other");
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), claimed);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect("preserves both branches when a failed add redirects the project cwd", () =>
    Effect.gen(function* () {
      const { fs, path, root, driver, git, repository } = yield* fixture();
      const a = yield* repository(path.join(root, "a"));
      const b = yield* repository(path.join(root, "b"));
      const alias = path.join(root, "project");
      NodeFS.symlinkSync(a, alias, "junction");
      yield* git(b, ["branch", "canary"]);
      const before = yield* git(b, ["show-ref"]);
      const moved = path.join(root, "moved");
      const hook = path.join(a, ".git", "hooks", "post-checkout");
      yield* fs.writeFileString(
        hook,
        `#!/usr/bin/env node
const fs = require("node:fs");
const checkout = process.cwd();
process.chdir(${JSON.stringify(root)});
fs.renameSync(checkout, ${JSON.stringify(moved)});
fs.renameSync(${JSON.stringify(alias)}, "old-alias");
fs.symlinkSync(${JSON.stringify(b)}, ${JSON.stringify(alias)}, "junction");
process.exitCode = 1;
`,
      );
      yield* fs.chmod(hook, 0o755);
      yield* driver
        .createWorktree({
          cwd: alias,
          path: null,
          refName: "main",
          newRefName: "canary",
        })
        .pipe(Effect.flip);
      assert.equal(yield* fs.realPath(alias), b);
      assert.equal(yield* git(b, ["show-ref"]), before);
      assert.match(yield* git(a, ["worktree", "list", "--porcelain"]), /locked t3-create-/);
      assert.equal(yield* fs.readFileString(path.join(moved, "README.md")), "synthetic\n");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect("gives same-named projects separate folders and keeps earlier checkouts managed", () =>
    Effect.gen(function* () {
      const { path, root, config, driver, classify, git, repository } = yield* fixture();
      const a = yield* repository(path.join(root, "a", "app"));
      const b = yield* repository(path.join(root, "b", "app"));

      // A checkout made by the earlier layout, directly under the bare project name.
      const legacy = path.join(config.worktreesDir, "app", "legacy");
      yield* git(a, ["worktree", "add", "-q", "-b", "legacy", legacy, "main"]);

      const create = (cwd: string, branch: string) =>
        driver
          .createWorktree({ cwd, path: null, refName: "main", newRefName: branch })
          .pipe(Effect.map((created) => created.worktree.path));
      const fromA = yield* create(a, "feature/same");
      const fromB = yield* create(b, "feature/same");
      const againFromA = yield* create(a, "feature/other");

      assert.notStrictEqual(path.dirname(fromA), path.dirname(fromB));
      assert.strictEqual(
        path.dirname(fromA),
        path.join(config.worktreesDir, worktreeProjectFolder(a, path)),
      );
      assert.strictEqual(
        path.dirname(fromB),
        path.join(config.worktreesDir, worktreeProjectFolder(b, path)),
      );
      assert.strictEqual(path.dirname(againFromA), path.dirname(fromA));
      assert.strictEqual(yield* git(fromA, ["branch", "--show-current"]), "feature/same");
      assert.strictEqual(yield* git(fromB, ["branch", "--show-current"]), "feature/same");

      // Earlier and new checkouts resolve through Git and stay inside the managed layout.
      assert.includeMembers(yield* driver.listWorktreePaths(a), [legacy, fromA, againFromA]);
      assert.include(yield* driver.listWorktreePaths(b), fromB);
      assert.strictEqual(yield* git(legacy, ["branch", "--show-current"]), "legacy");
      for (const checkout of [legacy, fromA, fromB, againFromA]) {
        assert.strictEqual(yield* classify(checkout), "ordinary", checkout);
      }
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );

  it.effect("populates a managed worktree from cache in place using a real recursive clone", () =>
    Effect.gen(function* () {
      const { fs, path, root, config, driver, git, repository } = yield* fixture();
      const cwd = yield* repository(path.join(root, "repo"));
      yield* fs.makeDirectory(path.join(cwd, "nested", "dir"), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "nested", "dir", "file.txt"), "nested content\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-qm", "nested files"]);
      const cloneCalls: Array<readonly [string, string]> = [];
      const recursiveClone = (source: string, destination: string) =>
        Effect.try({
          try: () => {
            cloneCalls.push([source, destination]);
            // `cp -a` preserves nanosecond mtimes like APFS clonefile(2) does.
            NodeChildProcess.execFileSync("cp", ["-a", source, destination]);
          },
          catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
        });
      const cache = yield* makeWorktreeCheckoutCache({
        cacheDir: config.worktreeCheckoutCacheDir,
        execute: driver.execute,
      }).pipe(Effect.provideService(CheckoutCloner.CheckoutCloner, recursiveClone));
      assert.isDefined(cache);
      yield* cache.build(cwd, 0, "0");

      const fast = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(CheckoutCloner.CheckoutCloner, recursiveClone),
      );
      const created = yield* fast.createWorktree(
        { cwd, path: null, refName: "main", newRefName: "cached-real" },
        { fastCheckout: true },
      );
      assert.isNotEmpty(cloneCalls);
      assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), "cached-real");
      assert.equal(yield* git(created.worktree.path, ["status", "--porcelain"]), "");
      assert.equal(
        yield* fs.readFileString(path.join(created.worktree.path, "nested", "dir", "file.txt")),
        "nested content\n",
      );
      assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain", "-z"]), "locked");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer())),
  );
});

describe.skipIf(!symlinksSupported).concurrent("managed worktree checkout cache recovery", () => {
  const layerTest = Layer.suspend(() =>
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-worktree-checkout-cache-test-",
    }).pipe(Layer.provideMerge(nodeLayer())),
  );

  // macOS clones for real; elsewhere `cp -a` stands in, keeping mtimes like a clone does.
  const testCloner = Effect.gen(function* () {
    const native = yield* CheckoutCloner.CheckoutCloner.pipe(Effect.provide(CheckoutCloner.layer));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return (
      native ??
      ((source: string, destination: string) =>
        spawner.exitCode(ChildProcess.make("cp", ["-a", source, destination])).pipe(
          Effect.mapError(
            (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
          ),
          Effect.flatMap((code) =>
            code === 0
              ? Effect.void
              : Effect.fail(
                  new CheckoutCloner.CheckoutCloneError({
                    source,
                    destination,
                    cause: `cp -a exited with status ${String(code)}`,
                  }),
                ),
          ),
        ))
    );
  });

  const sh = (cwd: string, args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).replace(/\r?\n$/u, "");

  let cacheRepoTemplate: string;
  beforeAll(() =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "worktree-checkout-cache-seed-",
      });
      cacheRepoTemplate = NodePath.join(root, "repo");
      NodeFS.mkdirSync(cacheRepoTemplate);
      sh(cacheRepoTemplate, ["init", "-q", "-b", "main"]);
      sh(cacheRepoTemplate, ["config", "user.name", "Test"]);
      sh(cacheRepoTemplate, ["config", "user.email", "test@test.com"]);
      sh(cacheRepoTemplate, ["config", "filter.probe.smudge", "cat"]);
      sh(cacheRepoTemplate, ["config", "filter.probe.clean", "cat"]);
      NodeFS.writeFileSync(
        NodePath.join(cacheRepoTemplate, ".gitattributes"),
        "*.bat text eol=crlf\n*.gen filter=probe\n",
      );
      NodeFS.writeFileSync(NodePath.join(cacheRepoTemplate, "README.md"), "# test\n");
      NodeFS.writeFileSync(NodePath.join(cacheRepoTemplate, "run.bat"), "echo hi\r\n");
      NodeFS.mkdirSync(NodePath.join(cacheRepoTemplate, "src"));
      NodeFS.writeFileSync(NodePath.join(cacheRepoTemplate, "src", "tool.sh"), "#!/bin/sh\n", {
        mode: 0o755,
      });
      NodeFS.symlinkSync("README.md", NodePath.join(cacheRepoTemplate, "readme-link"));
      sh(cacheRepoTemplate, ["add", "."]);
      sh(cacheRepoTemplate, ["commit", "-qm", "initial"]);
    }).pipe(Effect.provide(nodeLayer())),
  );

  const setup = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-checkout-cache-" });
    const repo = NodePath.join(root, "repo");
    yield* fileSystem.copy(cacheRepoTemplate, repo);

    const spawnHooks = {
      before: undefined as ((args: ReadonlyArray<string>) => void) | undefined,
    };
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) {
        const args = command.args.map(String);
        spawnHooks.before?.(args);
      }
      return delegate.spawn(command);
    });
    const cloner = yield* testCloner;
    const cloneHooks = {
      count: 0,
      before: Effect.void as Effect.Effect<void, CheckoutCloner.CheckoutCloneError>,
      override: undefined as
        | ((
            source: string,
            destination: string,
            callIndex: number,
            fallback: typeof cloner,
          ) => Effect.Effect<void, CheckoutCloner.CheckoutCloneError>)
        | undefined,
    };
    const clone: typeof cloner = (source, destination) =>
      Effect.suspend(() => {
        const callIndex = ++cloneHooks.count;
        if (cloneHooks.override !== undefined) {
          return cloneHooks.override(source, destination, callIndex, cloner);
        }
        return cloneHooks.before.pipe(Effect.andThen(cloner(source, destination)));
      });
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        }),
      );
    const driver = yield* provide(makeGitVcsDriverCore());
    const { worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
    const cache = (yield* provide(
      makeWorktreeCheckoutCache({ cacheDir: worktreeCheckoutCacheDir, execute: driver.execute }),
    ))!;
    const create = (name: string, refName = "main", fastCheckout = true) =>
      provide(
        driver.createWorktree(
          { cwd: repo, refName, newRefName: name, path: NodePath.join(root, name) },
          { fastCheckout },
        ),
      ).pipe(Effect.map(({ worktree }) => worktree.path));
    return {
      root,
      repo,
      create,
      cache,
      provide,
      spawnHooks,
      cloneHooks,
      cacheDir: worktreeCheckoutCacheDir,
      build: (worktreePath: string) => provide(cache.build(worktreePath, 0, "0")),
    };
  });

  // Every tracked file and its type, mode and contents, so two checkouts can be compared.
  const snapshot = (worktreePath: string) =>
    sh(worktreePath, ["ls-files", "-z"])
      .split("\0")
      .filter(Boolean)
      .map((name) => {
        const file = NodePath.join(worktreePath, name);
        const stat = NodeFS.lstatSync(file);
        return [
          name,
          stat.mode,
          stat.isSymbolicLink() ? NodeFS.readlinkSync(file) : NodeFS.readFileSync(file, "utf8"),
        ];
      });

  // Git's recorded stat data matches each file, so status will not re-read them.
  const indexMatchesFiles = (worktreePath: string) => {
    const debug = sh(worktreePath, ["ls-files", "--debug"]);
    for (const block of debug.split(/\n(?=\S)/)) {
      const name = block.split("\n")[0]!;
      const ino = Number(block.match(/ino: (\d+)/)![1]);
      const size = Number(block.match(/size: (\d+)/)![1]);
      const stat = NodeFS.lstatSync(NodePath.join(worktreePath, name), { bigint: true });
      if (ino !== Number(stat.ino & 0xffff_ffffn) || size !== Number(stat.size)) return false;
    }
    return true;
  };

  // Closing the fixture's scope finishes background deletions; the cache folder outlives it.
  const expectNoLeftoverClones = (cacheDir: string) =>
    assert.deepStrictEqual(
      NodeFS.readdirSync(cacheDir, { recursive: true, encoding: "utf8" }).filter((file) =>
        /(?:^|[\\/])\.(?:staging|trash-managed|managed-index)-/.test(file),
      ),
      [],
    );

  const cacheEntry = (fixture: { cacheDir: string }) => {
    const [bucket] = NodeFS.readdirSync(fixture.cacheDir);
    const [entry] = NodeFS.readdirSync(NodePath.join(fixture.cacheDir, bucket!));
    return NodePath.join(fixture.cacheDir, bucket!, entry!, "files");
  };

  // Mirrors `managedWorktreeDestination.ts`'s `emptyCheckout` + `checkoutEmpty` + `preserve` contract.
  const makeManagedHarness = (
    repo: string,
    worktreePath: string,
    commit: string,
    options?: { readonly onVerifyCreated?: (callCount: number) => void },
  ) => {
    let directoryInode: bigint | undefined;
    let verifyCreatedCalls = 0;
    let checkoutEmptyCalls = 0;
    let preserved = false;
    const readAdminDir = () => {
      const pointer = NodeFS.readFileSync(NodePath.join(worktreePath, ".git"), "utf8").trim();
      assert.isTrue(pointer.startsWith("gitdir: "));
      return NodePath.resolve(worktreePath, pointer.slice("gitdir: ".length));
    };
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree.managedTest",
        command: "git worktree add",
        cwd: repo,
        detail,
      });
    const managed = {
      beforeAdd: Effect.void,
      verifyCreated: Effect.try({
        try: () => {
          verifyCreatedCalls++;
          const stat = NodeFS.lstatSync(worktreePath, { bigint: true });
          if (directoryInode === undefined) {
            directoryInode = stat.ino;
          } else if (stat.ino !== directoryInode) {
            throw new Error("Replaced managed worktree directory");
          }
          options?.onVerifyCreated?.(verifyCreatedCalls);
        },
        catch: (cause) => failure(String(cause)),
      }),
      verifyAbsent: Effect.void,
      checkoutEmpty: Effect.try({
        try: () => {
          checkoutEmptyCalls++;
          if (preserved) {
            throw new Error("No owned worktree lock");
          }
          const admin = readAdminDir();
          const entries = NodeFS.readdirSync(worktreePath);
          if (
            entries.length !== 1 ||
            entries[0] !== ".git" ||
            NodeFS.existsSync(NodePath.join(admin, "index")) ||
            NodeFS.existsSync(NodePath.join(admin, "index.lock"))
          ) {
            throw new Error("Cannot populate a nonempty checkout");
          }
          const env = {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_DIR: admin,
            GIT_WORK_TREE: worktreePath,
            GIT_INDEX_FILE: NodePath.join(admin, "index"),
          };
          NodeChildProcess.execFileSync("git", ["read-tree", commit], { cwd: worktreePath, env });
          NodeChildProcess.execFileSync("git", ["checkout-index", "--all", "--index"], {
            cwd: worktreePath,
            env,
          });
          return { commit };
        },
        catch: (cause) => {
          preserved = true;
          return failure(String(cause));
        },
      }),
      preserve: Effect.sync(() => {
        preserved = true;
      }),
    };
    return {
      managed,
      readAdminDir,
      get directoryInode() {
        return directoryInode;
      },
      get checkoutEmptyCalls() {
        return checkoutEmptyCalls;
      },
      get preserved() {
        return preserved;
      },
    };
  };

  it.effect("preserves the managed worktree folder inode on exact and moved fast checkouts", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const stockExact = yield* fixture.create("stock-exact", "main", false);
      yield* fixture.build(stockExact);
      const exactCommit = sh(fixture.repo, ["rev-parse", "main"]);
      sh(fixture.repo, ["branch", "managed-exact", "main"]);

      const exactPath = NodePath.join(fixture.root, "managed-exact");
      const exactHarness = makeManagedHarness(fixture.repo, exactPath, exactCommit);
      const exactResult = yield* fixture.provide(
        fixture.cache.create({
          cwd: fixture.repo,
          worktreePath: exactPath,
          refName: "managed-exact",
          checkoutWorkers: "0",
          lockReason: "test-lock",
          managed: exactHarness.managed,
        }),
      );
      assert.deepStrictEqual(exactResult, { wroteFiles: false });
      assert.equal(exactHarness.checkoutEmptyCalls, 0);
      assert.isFalse(exactHarness.preserved);
      assert.equal(NodeFS.lstatSync(exactPath, { bigint: true }).ino, exactHarness.directoryInode);
      assert.deepStrictEqual(snapshot(exactPath), snapshot(stockExact));
      assert.equal(sh(exactPath, ["status", "--porcelain"]), "");
      assert.isTrue(indexMatchesFiles(exactPath));

      // Now advance `main` and verify a moved managed checkout too.
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# moved\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "added.txt"), "added\n");
      NodeFS.rmSync(NodePath.join(fixture.repo, "run.bat"));
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "moved"]);
      const movedCommit = sh(fixture.repo, ["rev-parse", "main"]);
      sh(fixture.repo, ["branch", "managed-moved", "main"]);

      const movedPath = NodePath.join(fixture.root, "managed-moved");
      const movedHarness = makeManagedHarness(fixture.repo, movedPath, movedCommit);
      const movedResult = yield* fixture.provide(
        fixture.cache.create({
          cwd: fixture.repo,
          worktreePath: movedPath,
          refName: "managed-moved",
          checkoutWorkers: "0",
          lockReason: "test-lock",
          managed: movedHarness.managed,
        }),
      );
      assert.deepStrictEqual(movedResult, { wroteFiles: true });
      assert.equal(movedHarness.checkoutEmptyCalls, 0);
      assert.isFalse(movedHarness.preserved);
      assert.equal(NodeFS.lstatSync(movedPath, { bigint: true }).ino, movedHarness.directoryInode);
      const stockMoved = yield* fixture.create("stock-moved", "main", false);
      assert.deepStrictEqual(snapshot(movedPath), snapshot(stockMoved));
      assert.equal(sh(movedPath, ["status", "--porcelain"]), "");
      assert.isTrue(indexMatchesFiles(movedPath));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "falls back cleanly to managed.checkoutEmpty when a managed fast copy fails partway during clone",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          const stock = yield* fixture.create("stock", "main", false);
          yield* fixture.build(stock);
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", "managed-partial", "main"]);

          // Clone entry #1 cleanly into worktreePath, leave a partial entry #2 matching its type, then fail.
          fixture.cloneHooks.override = (source, destination, callIndex, fallback) => {
            if (callIndex === 2) {
              return Effect.suspend(() => {
                const sourceStat = NodeFS.lstatSync(source);
                if (sourceStat.isDirectory()) {
                  NodeFS.mkdirSync(destination);
                  NodeFS.writeFileSync(NodePath.join(destination, "tool.sh"), "#!/bin/");
                } else if (sourceStat.isSymbolicLink()) {
                  NodeFS.symlinkSync(NodeFS.readlinkSync(source), destination);
                } else {
                  NodeFS.writeFileSync(destination, NodeFS.readFileSync(source).subarray(0, 4));
                }
                return Effect.fail(
                  new CheckoutCloner.CheckoutCloneError({
                    source,
                    destination,
                    cause: new Error("simulated second entry clone failure"),
                  }),
                );
              });
            }
            return fallback(source, destination);
          };

          const worktreePath = NodePath.join(fixture.root, "managed-partial");
          const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
          const result = yield* fixture.provide(
            fixture.cache.create({
              cwd: fixture.repo,
              worktreePath,
              refName: "managed-partial",
              checkoutWorkers: "0",
              lockReason: "test-lock",
              managed: harness.managed,
            }),
          );
          assert.deepStrictEqual(result, { wroteFiles: true });
          assert.equal(harness.checkoutEmptyCalls, 1);
          assert.isFalse(harness.preserved);
          assert.deepStrictEqual(snapshot(worktreePath), snapshot(stock));
          assert.equal(sh(worktreePath, ["status", "--porcelain"]), "");
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      name: "a cached file changed before restate",
      change: (fixture: { cacheDir: string; repo: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "README.md"), "tampered\n"),
    },
    {
      name: "a tracked post-index-change hook exists",
      change: (fixture: { cacheDir: string; repo: string }) => {
        sh(fixture.repo, ["config", "core.hooksPath", ".githooks"]);
        NodeFS.mkdirSync(NodePath.join(fixture.repo, ".githooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(fixture.repo, ".githooks", "post-index-change"),
          "#!/bin/sh\nexit 0\n",
          { mode: 0o755 },
        );
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "tracked index hook"]);
      },
    },
    {
      name: "the move adds a file that uses a filter",
      change: (fixture: { cacheDir: string; repo: string }) => {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.gen"), "generated\n");
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "filtered asset"]);
      },
    },
  ])(
    "falls back cleanly to managed.checkoutEmpty without dirtying the worktree when $name",
    ({ change }) =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("base", "main", false));
        change(fixture);
        const commit = sh(fixture.repo, ["rev-parse", "main"]);
        sh(fixture.repo, ["branch", "managed-fallback", "main"]);

        const worktreePath = NodePath.join(fixture.root, "managed-fallback");
        const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
        const result = yield* fixture.provide(
          fixture.cache.create({
            cwd: fixture.repo,
            worktreePath,
            refName: "managed-fallback",
            checkoutWorkers: "0",
            lockReason: "test-lock",
            managed: harness.managed,
          }),
        );
        assert.deepStrictEqual(result, { wroteFiles: true });
        assert.equal(fixture.cloneHooks.count, 0);
        assert.equal(harness.checkoutEmptyCalls, 1);
        assert.isFalse(harness.preserved);
        const stock = yield* fixture.create("stock", "main", false);
        assert.deepStrictEqual(snapshot(worktreePath), snapshot(stock));
        assert.equal(sh(worktreePath, ["status", "--porcelain"]), "");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "removes cloned entries and falls back to managed.checkoutEmpty if the cache mutates during clone",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const stock = yield* fixture.create("stock", "main", false);
        yield* fixture.build(stock);
        const commit = sh(fixture.repo, ["rev-parse", "main"]);
        sh(fixture.repo, ["branch", "managed-cache-mutated", "main"]);

        // Mutate the cached directory mid-clone after entry #1 has entered worktreePath so the
        // post-clone directoriesUnchanged check rejects the clone and must clean up worktreePath.
        fixture.cloneHooks.override = (source, destination, callIndex, fallback) =>
          fallback(source, destination).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (callIndex === 2) {
                  NodeFS.writeFileSync(
                    NodePath.join(cacheEntry(fixture), "src", "mid-clone-extra.txt"),
                    "mutated during clone\n",
                  );
                }
              }),
            ),
          );

        const worktreePath = NodePath.join(fixture.root, "managed-cache-mutated");
        const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
        const result = yield* fixture.provide(
          fixture.cache.create({
            cwd: fixture.repo,
            worktreePath,
            refName: "managed-cache-mutated",
            checkoutWorkers: "0",
            lockReason: "test-lock",
            managed: harness.managed,
          }),
        );

        assert.deepStrictEqual(result, { wroteFiles: true });
        assert.equal(harness.checkoutEmptyCalls, 1);
        assert.isFalse(harness.preserved);
        assert.deepStrictEqual(snapshot(worktreePath), snapshot(stock));
        assert.equal(sh(worktreePath, ["status", "--porcelain"]), "");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "refuses to overwrite an existing index on the managed path and leaves no temporary index files",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("stock", "main", false));
        const commit = sh(fixture.repo, ["rev-parse", "main"]);
        sh(fixture.repo, ["branch", "managed-index-race", "main"]);

        const worktreePath = NodePath.join(fixture.root, "managed-index-race");
        const sentinel = Buffer.from("concurrent-managed-index-sentinel");
        let adminDir: string | undefined;
        let injected = false;
        const harness = makeManagedHarness(fixture.repo, worktreePath, commit, {
          onVerifyCreated: (count) => {
            if (count === 1) {
              adminDir = harness.readAdminDir();
            }
          },
        });
        // Inject the concurrent index mid-clone after entry #1 enters worktreePath, exercising
        // both writeIndex's non-overwriting publish and cleanup of cloned entries.
        fixture.cloneHooks.override = (source, destination, _callIndex, fallback) =>
          fallback(source, destination).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (
                  !injected &&
                  NodePath.dirname(destination) === worktreePath &&
                  adminDir !== undefined
                ) {
                  injected = true;
                  NodeFS.writeFileSync(NodePath.join(adminDir, "index"), sentinel);
                }
              }),
            ),
          );

        const exit = yield* fixture
          .provide(
            fixture.cache.create({
              cwd: fixture.repo,
              worktreePath,
              refName: "managed-index-race",
              checkoutWorkers: "0",
              lockReason: "test-lock",
              managed: harness.managed,
            }),
          )
          .pipe(Effect.exit);

        assert.isTrue(exit._tag === "Failure");
        assert.isTrue(harness.preserved);
        assert.isDefined(adminDir);
        assert.deepStrictEqual(NodeFS.readFileSync(NodePath.join(adminDir!, "index")), sentinel);
        assert.deepStrictEqual(
          NodeFS.readdirSync(adminDir!).filter((name) => name.includes(".t3-")),
          [],
        );
        // Entries cloned before writeIndex failed were moved back out of worktreePath.
        assert.deepStrictEqual(NodeFS.readdirSync(worktreePath), [".git"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "refuses to overwrite an existing index on the non-managed path and leaves no temporary index files",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("stock", "main", false));
        sh(fixture.repo, ["branch", "unmanaged-index-race", "main"]);

        const worktreePath = NodePath.join(fixture.root, "unmanaged-index-race");
        const sentinel = Buffer.from("concurrent-unmanaged-index-sentinel");
        let adminDir: string | undefined;
        const observedBeforeRollback: Array<{
          readonly indexBytes: Buffer;
          readonly tempFiles: ReadonlyArray<string>;
        }> = [];

        fixture.cloneHooks.before = Effect.sync(() => {
          const pointer = NodeFS.readFileSync(NodePath.join(worktreePath, ".git"), "utf8").trim();
          adminDir = NodePath.resolve(worktreePath, pointer.slice("gitdir: ".length));
          NodeFS.writeFileSync(NodePath.join(adminDir, "index"), sentinel);
        });
        fixture.spawnHooks.before = (args) => {
          if (
            adminDir !== undefined &&
            args.includes("worktree") &&
            args.includes("remove") &&
            NodeFS.existsSync(adminDir)
          ) {
            observedBeforeRollback.push({
              indexBytes: NodeFS.readFileSync(NodePath.join(adminDir, "index")),
              tempFiles: NodeFS.readdirSync(adminDir).filter((name) => name.includes(".t3-")),
            });
          }
        };

        const result = yield* fixture.provide(
          fixture.cache.create({
            cwd: fixture.repo,
            worktreePath,
            refName: "unmanaged-index-race",
            checkoutWorkers: "0",
          }),
        );

        assert.isNull(result);
        assert.equal(observedBeforeRollback.length, 1);
        assert.deepStrictEqual(observedBeforeRollback[0]!.indexBytes, sentinel);
        assert.deepStrictEqual(observedBeforeRollback[0]!.tempFiles, []);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["errno", "cause-code"] as const)(
    "preserves a concurrent foreign file when clone fails with EEXIST (%s)",
    (mode) =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock", "main", false));
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", `managed-eexist-${mode}`, "main"]);

          let foreignPath: string | undefined;
          fixture.cloneHooks.override = (source, destination, callIndex, fallback) => {
            if (callIndex === 2) {
              return Effect.suspend(() => {
                foreignPath = destination;
                NodeFS.writeFileSync(destination, "concurrent-foreign-file\n");
                return Effect.fail(
                  mode === "errno"
                    ? new CheckoutCloner.CheckoutCloneError({
                        source,
                        destination,
                        errno: NodeOS.constants.errno.EEXIST,
                      })
                    : new CheckoutCloner.CheckoutCloneError({
                        source,
                        destination,
                        cause: Object.assign(new Error("EEXIST: file already exists"), {
                          code: "EEXIST",
                        }),
                      }),
                );
              });
            }
            return fallback(source, destination);
          };

          const worktreePath = NodePath.join(fixture.root, `managed-eexist-${mode}`);
          const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: `managed-eexist-${mode}`,
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.isDefined(foreignPath);
          assert.equal(NodeFS.readFileSync(foreignPath!, "utf8"), "concurrent-foreign-file\n");
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves a partial cloned directory if it contains a foreign file on non-EEXIST failure",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock", "main", false));
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", "managed-partial-dir-foreign", "main"]);

          let foreignFile: string | undefined;
          fixture.cloneHooks.override = (source, destination, _callIndex, fallback) => {
            if (NodePath.basename(destination) === "src") {
              return Effect.suspend(() => {
                NodeFS.mkdirSync(destination);
                foreignFile = NodePath.join(destination, "foreign-notes.txt");
                NodeFS.writeFileSync(foreignFile, "foreign-inside-partial-dir\n");
                return Effect.fail(
                  new CheckoutCloner.CheckoutCloneError({
                    source,
                    destination,
                    cause: new Error("simulated partial directory failure"),
                  }),
                );
              });
            }
            return fallback(source, destination);
          };

          const worktreePath = NodePath.join(fixture.root, "managed-partial-dir-foreign");
          const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: "managed-partial-dir-foreign",
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.isDefined(foreignFile);
          assert.equal(NodeFS.readFileSync(foreignFile!, "utf8"), "foreign-inside-partial-dir\n");
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["untracked-added", "edited-placed"] as const)(
    "preserves user files when managed read-tree -m -u fails (%s)",
    (mode) =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock-base", "main", false));

          NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# updated\n");
          NodeFS.mkdirSync(NodePath.join(fixture.repo, "added-dir"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(fixture.repo, "added-dir", "new-file.txt"),
            "tracked new file\n",
          );
          sh(fixture.repo, ["add", "-A"]);
          sh(fixture.repo, ["commit", "-qm", "advance main"]);
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", `managed-read-tree-${mode}`, "main"]);

          const worktreePath = NodePath.join(fixture.root, `managed-read-tree-${mode}`);
          const userFile =
            mode === "untracked-added"
              ? NodePath.join(worktreePath, "added-dir", "new-file.txt")
              : NodePath.join(worktreePath, "README.md");
          const expectedContent =
            mode === "untracked-added" ? "user-untracked-work\n" : "user-local-edit\n";
          let injected = false;
          fixture.spawnHooks.before = (args) => {
            if (!injected && args.includes("read-tree") && args.includes("-m")) {
              injected = true;
              NodeFS.mkdirSync(NodePath.dirname(userFile), { recursive: true });
              NodeFS.writeFileSync(userFile, expectedContent);
            }
          };

          const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: `managed-read-tree-${mode}`,
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(injected);
          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.equal(NodeFS.readFileSync(userFile, "utf8"), expectedContent);
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves an in-place edited placed file without discarding a healthy cache entry",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock", "main", false));
          const cacheEntryDir = NodePath.dirname(cacheEntry(fixture));
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", "managed-in-place-edit", "main"]);

          const worktreePath = NodePath.join(fixture.root, "managed-in-place-edit");
          const editedPath = NodePath.join(worktreePath, "README.md");
          const editedContent = "# edited in place preserving dev and ino\n";
          let edited = false;
          let sameInode = false;
          const harness = makeManagedHarness(fixture.repo, worktreePath, commit, {
            onVerifyCreated: (count) => {
              // Call 3 runs after all clones and snapshots finish, right before post-clone restate.
              if (count === 3 && !edited) {
                edited = true;
                const before = NodeFS.lstatSync(editedPath, { bigint: true });
                NodeFS.writeFileSync(editedPath, editedContent);
                const after = NodeFS.lstatSync(editedPath, { bigint: true });
                sameInode = before.dev === after.dev && before.ino === after.ino;
              }
            },
          });
          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: "managed-in-place-edit",
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(edited);
          assert.isTrue(sameInode);
          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.equal(NodeFS.readFileSync(editedPath, "utf8"), editedContent);
          assert.isTrue(NodeFS.existsSync(cacheEntryDir));
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves a new file added inside a placed subdirectory when a later failure occurs",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock", "main", false));
          const cacheEntryDir = NodePath.dirname(cacheEntry(fixture));
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", "managed-nested-user-file", "main"]);

          const worktreePath = NodePath.join(fixture.root, "managed-nested-user-file");
          const nestedUserFile = NodePath.join(worktreePath, "src", "user-notes.txt");
          let adminDir: string | undefined;
          let injected = false;
          const harness = makeManagedHarness(fixture.repo, worktreePath, commit, {
            onVerifyCreated: (count) => {
              if (count === 1) {
                adminDir = harness.readAdminDir();
              }
              // Call 3 runs after all clones and snapshots finish, before writeIndex.
              if (count === 3 && !injected && adminDir !== undefined) {
                injected = true;
                NodeFS.writeFileSync(nestedUserFile, "precious nested user notes\n");
                // Force writeIndex to fail so cleanupPlaced must verify placed `src/`.
                NodeFS.writeFileSync(NodePath.join(adminDir, "index.lock"), "force-cleanup");
              }
            },
          });

          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: "managed-nested-user-file",
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(injected);
          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.equal(NodeFS.readFileSync(nestedUserFile, "utf8"), "precious nested user notes\n");
          assert.isTrue(NodeFS.existsSync(cacheEntryDir));
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "refuses to publish an index when index.lock exists and cleans up temporary index files",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock", "main", false));
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", "managed-index-lock-race", "main"]);

          const worktreePath = NodePath.join(fixture.root, "managed-index-lock-race");
          const lockSentinel = "concurrent-index-lock-sentinel";
          let adminDir: string | undefined;
          let injected = false;
          const harness = makeManagedHarness(fixture.repo, worktreePath, commit, {
            onVerifyCreated: (count) => {
              if (count === 1) {
                adminDir = harness.readAdminDir();
              }
            },
          });
          fixture.cloneHooks.override = (source, destination, _callIndex, fallback) =>
            fallback(source, destination).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (
                    !injected &&
                    NodePath.dirname(destination) === worktreePath &&
                    adminDir !== undefined
                  ) {
                    injected = true;
                    NodeFS.writeFileSync(NodePath.join(adminDir, "index.lock"), lockSentinel);
                  }
                }),
              ),
            );

          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: "managed-index-lock-race",
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(injected);
          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.isDefined(adminDir);
          assert.isFalse(NodeFS.existsSync(NodePath.join(adminDir!, "index")));
          assert.equal(
            NodeFS.readFileSync(NodePath.join(adminDir!, "index.lock"), "utf8"),
            lockSentinel,
          );
          assert.deepStrictEqual(
            NodeFS.readdirSync(adminDir!).filter((name) => name.includes(".t3-")),
            [],
          );
          assert.deepStrictEqual(NodeFS.readdirSync(worktreePath), [".git"]);
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves an edited file inside a partial directory instead of deleting it on clone failure",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.gen(function* () {
          const fixture = yield* setup;
          yield* fixture.build(yield* fixture.create("stock", "main", false));
          const commit = sh(fixture.repo, ["rev-parse", "main"]);
          sh(fixture.repo, ["branch", "managed-partial-edited-child", "main"]);

          const worktreePath = NodePath.join(fixture.root, "managed-partial-edited-child");
          const editedToolPath = NodePath.join(worktreePath, "src", "tool.sh");
          const editedContent = "#!/bin/sh\necho user-edited-before-cleanup\n";
          fixture.cloneHooks.override = (source, destination, _callIndex, fallback) => {
            if (NodePath.basename(destination) === "src") {
              return Effect.suspend(() => {
                NodeFS.mkdirSync(destination);
                NodeFS.writeFileSync(editedToolPath, editedContent);
                return Effect.fail(
                  new CheckoutCloner.CheckoutCloneError({
                    source,
                    destination,
                    cause: new Error("simulated ENOSPC mid-directory clone"),
                  }),
                );
              });
            }
            return fallback(source, destination);
          };

          const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
          const exit = yield* fixture
            .provide(
              fixture.cache.create({
                cwd: fixture.repo,
                worktreePath,
                refName: "managed-partial-edited-child",
                checkoutWorkers: "0",
                lockReason: "test-lock",
                managed: harness.managed,
              }),
            )
            .pipe(Effect.exit);

          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(harness.preserved);
          assert.equal(NodeFS.readFileSync(editedToolPath, "utf8"), editedContent);
          return fixture.cacheDir;
        }).pipe(Effect.scoped);
        expectNoLeftoverClones(cacheDir);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves a top-level foreign file when clone fails with a non-EEXIST error", () =>
    Effect.gen(function* () {
      const cacheDir = yield* Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.build(yield* fixture.create("stock", "main", false));
        const commit = sh(fixture.repo, ["rev-parse", "main"]);
        sh(fixture.repo, ["branch", "managed-foreign-non-eexist", "main"]);

        const worktreePath = NodePath.join(fixture.root, "managed-foreign-non-eexist");
        const foreignPath = NodePath.join(worktreePath, "README.md");
        const foreignContent = "foreign-user-data-never-delete\n";
        fixture.cloneHooks.override = (source, destination, _callIndex, fallback) => {
          if (NodePath.basename(destination) === "README.md") {
            return Effect.suspend(() => {
              NodeFS.writeFileSync(foreignPath, foreignContent);
              return Effect.fail(
                new CheckoutCloner.CheckoutCloneError({
                  source,
                  destination,
                  cause: new Error("simulated non-EEXIST clone failure"),
                }),
              );
            });
          }
          return fallback(source, destination);
        };

        const harness = makeManagedHarness(fixture.repo, worktreePath, commit);
        const exit = yield* fixture
          .provide(
            fixture.cache.create({
              cwd: fixture.repo,
              worktreePath,
              refName: "managed-foreign-non-eexist",
              checkoutWorkers: "0",
              lockReason: "test-lock",
              managed: harness.managed,
            }),
          )
          .pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit));
        assert.isTrue(harness.preserved);
        assert.equal(NodeFS.readFileSync(foreignPath, "utf8"), foreignContent);
        return fixture.cacheDir;
      }).pipe(Effect.scoped);
      expectNoLeftoverClones(cacheDir);
    }).pipe(Effect.provide(layerTest)),
  );
});
