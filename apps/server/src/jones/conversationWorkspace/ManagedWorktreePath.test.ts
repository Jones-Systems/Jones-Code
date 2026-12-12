import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../../worktreesDirectory.ts";

it.effect("recognizes only direct, non-symlink conversation checkout paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(root, path.join(root, "state"))),
    );
    const managed = config.worktreesDir;
    const previous = path.join(root, "previous");
    const outside = path.join(root, "outside");
    const ordinaryCheckout = path.join(managed, "repo", "branch");
    yield* fs.makeDirectory(ordinaryCheckout, { recursive: true });
    yield* fs.makeDirectory(previous);
    yield* fs.makeDirectory(outside);
    const isManaged = yield* makeIsManagedWorktreePath.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provide(ServerSettings.layerTest({ previousWorktreesDirectories: [previous] })),
    );
    const name = "conversation-12345678-abcd-4abc-8def-123456789abc";
    const checkout = path.join(managed, name);
    assert.isTrue(yield* isManaged(checkout));
    assert.isTrue(yield* isManaged(path.join(previous, name)));
    assert.isTrue(yield* isManaged(ordinaryCheckout));
    for (const invalid of [
      managed,
      path.join(managed, "other-dir"),
      path.join(managed, name.replace("-4abc-", "-5abc-")),
      path.join(managed, name.replace("-8def-", "-7def-")),
      path.join(outside, name),
      path.join(managed, "repo", "branch", name),
      `${managed}/repo/../${name}`,
    ]) {
      assert.isFalse(yield* isManaged(invalid), invalid);
    }

    // Even a link to another eligible managed checkout cannot claim its place.
    yield* fs.symlink(ordinaryCheckout, checkout);
    yield* fs.symlink(ordinaryCheckout, path.join(managed, "other-dir"));
    const dangling = path.join(managed, name.replace("8def", "9def"));
    yield* fs.symlink(path.join(outside, "absent"), dangling);
    assert.isFalse(yield* isManaged(checkout));
    assert.isFalse(yield* isManaged(path.join(managed, "other-dir")));
    assert.isFalse(yield* isManaged(dangling));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
