// @effect-diagnostics nodeBuiltinImport:off -- Directory junctions allow this fixture without Windows symlink privileges.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { makeClassifyManagedWorktreePath } from "../../worktreesDirectory.ts";
import { allocateManagedWorktree } from "./managedWorktreeDestination.ts";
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

describe("managed worktree folders on disk", () => {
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
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* git(cwd, ["init", "-q", "-b", "main"]);
      yield* git(cwd, ["config", "user.name", "Synthetic Fixture"]);
      yield* git(cwd, ["config", "user.email", "fixture@example.invalid"]);
      yield* git(cwd, ["config", "commit.gpgsign", "false"]);
      yield* fs.writeFileString(path.join(cwd, "README.md"), "synthetic\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-qm", "synthetic base"]);
      return cwd;
    });
    return { fs, path, root, config, driver, classify, git, repository };
  });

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
        const refused = yield* allocateManagedWorktree(cwd, drive, "project", "branch", path).pipe(
          Effect.flip,
        );
        assert.equal(refused.operation, "GitVcsDriver.createWorktree.destination");
        const slot = path.join(disk, "project");
        yield* fs.makeDirectory(slot);
        NodeFS.symlinkSync(path.join(root, "absent"), path.join(slot, "branch"), "junction");
        yield* allocateManagedWorktree(cwd, disk, "project", "branch", path).pipe(Effect.flip);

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
        const { fs, path, root, driver, git, repository } = yield* fixture();
        const cwd = yield* repository(path.join(root, "project"));
        const disk = path.join(root, "disk");
        const alias = path.join(root, "alias");
        yield* fs.makeDirectory(disk);
        NodeFS.symlinkSync(disk, alias, "junction");
        if (mode === "sparse") {
          yield* fs.writeFileString(
            path.join(cwd, "t3.json"),
            '{"worktreeSparsePatternsPath":"patterns"}',
          );
          yield* fs.writeFileString(path.join(cwd, "patterns"), "/*\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-qm", "sparse fixture"]);
        }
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
});
