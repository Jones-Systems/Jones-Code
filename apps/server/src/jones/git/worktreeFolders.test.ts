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
  it.effect("gives same-named projects separate folders and keeps earlier checkouts managed", () =>
    Effect.gen(function* () {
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
