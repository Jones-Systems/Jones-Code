// oxlint-disable effecttsgo/node-builtin-import -- Exercise junctions and writes through descriptors retained across Git moves.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, expect, it } from "@effect/vitest";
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
        GitVcsDriver.layer.pipe(
          Layer.provide(configLayer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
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
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  const rollbackFixture = Effect.fn("worktreeFolders.test.rollback")(function* () {
    const { path, root, git, repository, fs } = yield* fixture();
    const cwd = yield* repository(path.join(root, "project"));
    const startCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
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
    const tree = yield* git(cwd, ["ls-tree", "-rtz", "HEAD"]);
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

  const afterEnumeration = (directory: string, replace: () => void) => {
    const { readdir } = NodeFS.promises;
    return vi.spyOn(NodeFS.promises, "readdir").mockImplementation(async (...args) => {
      const names = await readdir(...args);
      if (args[0] === directory) replace();
      return names;
    });
  };
  const afterStage = (target: () => string, replace: () => void) => {
    const { lstat } = NodeFS.promises;
    let staged = false;
    return vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (!staged && args[0] === target()) {
        staged = true;
        replace();
      }
      return stat;
    });
  };
  const withInterception = async (
    spy: { mockRestore: () => void },
    action: () => Promise<void>,
  ) => {
    try {
      NodeModule.syncBuiltinESMExports();
      await action();
    } finally {
      spy.mockRestore();
      NodeModule.syncBuiltinESMExports();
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    { concurrent: false },
  );

  it.effect.each([
    "admin enumerated",
    "admin partially staged",
    "checkout enumerated",
    "checkout partially staged",
  ] as const)(
    "leaves a replacement worktree intact (%s)",
    (mode) =>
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
        NodeFS.writeFileSync(
          path.join(peer.admin, "gitdir"),
          `${path.join(peerCheckout, ".git")}\n`,
        );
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    { concurrent: false },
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
  ] as const)(
    "stops draining on counterpart $change after $boundary",
    ({ change, boundary }) =>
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    { concurrent: false },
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
        const builtins = process.getBuiltinModule("node:fs");
        const { linkSync, unlinkSync } = builtins;
        yield* Effect.promise(() =>
          expect(
            withInterception(
              phase === "restore"
                ? vi.spyOn(builtins, "linkSync").mockImplementation((from, to) => {
                    linkSync(from, to);
                    if (to === path.join(admin, "HEAD")) replace();
                  })
                : vi.spyOn(builtins, "unlinkSync").mockImplementation((target) => {
                    unlinkSync(target);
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    { concurrent: false },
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    { concurrent: false },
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
          const spy = afterEnumeration(admin, () => {
            if (isolated && !NodeFS.existsSync(isolated)) reuseCheckout();
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              spy.mockRestore();
              NodeModule.syncBuiltinESMExports();
            }),
          );
          NodeModule.syncBuiltinESMExports();
        }
        let backlinkFailed = false;
        if (rmdirInterceptionModes.has(mode)) {
          // Git is waiting for commit or abort. A new physical root can take the
          // same name either side of rmdir, even if the replacement has no lock.
          const builtins = process.getBuiltinModule("node:fs");
          const rmdir = builtins.rmdirSync;
          const spy = vi.spyOn(builtins, "rmdirSync").mockImplementation((dir, options) => {
            if (dir === admin && mode === "admin-swapped") {
              NodeFS.renameSync(admin, path.join(root, "original-admin"));
              replaceAdmin();
            }
            rmdir(dir, options);
            if (dir !== admin) return;
            if (mode === "admin-reused") replaceAdmin();
            else if (mode === "checkout-reused") reuseCheckout();
            else writeThroughDescriptor();
          });
          const link = NodeFS.linkSync;
          const failedLink =
            mode === "backlink-failure"
              ? vi.spyOn(builtins, "linkSync").mockImplementation((from, to) => {
                  if (to === path.join(admin, "gitdir")) {
                    backlinkFailed = true;
                    throw new Error("Cannot restore backlink");
                  }
                  link(from, to);
                })
              : undefined;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              spy.mockRestore();
              failedLink?.mockRestore();
              NodeModule.syncBuiltinESMExports();
            }),
          );
          NodeModule.syncBuiltinESMExports();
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  };

  // Built-in spying and export synchronization are process-wide.
  const interceptsFs = (mode: (typeof cancellationCases)[number]) =>
    mode === "checkout-reused-during-drain" || rmdirInterceptionModes.has(mode);
  it.effect.each(cancellationCases.filter((mode) => !interceptsFs(mode)))(
    cancellation.title,
    cancellation.run,
  );
  it.effect.each(cancellationCases.filter(interceptsFs))(cancellation.title, cancellation.run, {
    concurrent: false,
  });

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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
