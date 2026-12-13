import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, vi } from "vite-plus/test";

// Only the initial fixture is shared. Each case gets a real Git worktree with its
// own objects, index, refs, and primary checkout.
export function useReplayWorkspaceCopies() {
  const checkpointWorkspace = ReplayWorkspace.checkpointWorkspace;
  const reused = new Map<string, string>();
  const scope = Scope.makeUnsafe();
  const template = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* checkpointWorkspace("replay-template"));
    const gitFile = (yield* fs.readFileString(path.join(root, ".git"))).trim();
    const prefix = "gitdir: ";
    if (!gitFile.startsWith(prefix)) return yield* Effect.die("Expected a linked Git worktree");
    const gitDir = path.relative(root, path.resolve(root, gitFile.slice(prefix.length)));
    if (!gitDir.startsWith(path.join(".fixture-primary", ".git", "worktrees") + path.sep))
      return yield* Effect.die("Expected the replay Git directory to be inside the template");
    const commonDir = (yield* fs.readFileString(path.join(root, gitDir, "commondir"))).trim();
    if (
      path.isAbsolute(commonDir) ||
      path.resolve(root, gitDir, commonDir) !== path.join(root, ".fixture-primary", ".git")
    )
      return yield* Effect.die("Expected the Git common directory to relocate with the template");
    return { root, gitDir };
  }).pipe(Scope.provide(scope), Effect.provide(NodeServices.layer));
  let seed: Effect.Success<typeof template>;
  const copy = Effect.fn("ReplayWorkspace.copy")(
    function* (name: string) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3-orchestrator-v2-${name}-` });
      yield* fs.copy(seed.root, root, { overwrite: true });
      const gitFile = path.join(root, ".git");
      const gitDirectory = path.join(root, seed.gitDir);
      // Git writes absolute paths in these two pointers. The common-dir pointer is
      // relative, so it already resolves inside the copy.
      yield* fs.writeFileString(gitFile, `gitdir: ${gitDirectory}\n`);
      yield* fs.writeFileString(path.join(gitDirectory, "gitdir"), `${gitFile}\n`);
      return root;
    },
    // Keep scope cleanup from racing the filesystem copy on interruption.
    Effect.uninterruptible,
    Effect.provide(NodeServices.layer),
  );

  let spy: { mockRestore: () => void } | undefined;
  beforeAll(async () => {
    seed = await Effect.runPromise(template);
    spy = vi.spyOn(ReplayWorkspace, "checkpointWorkspace").mockImplementation((name, files) => {
      if (files !== undefined) return checkpointWorkspace(name, files);
      const root = reused.get(name);
      return root === undefined ? copy(name) : Effect.succeed(root);
    });
  });
  afterAll(async () => {
    spy?.mockRestore();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  // Scenarios with an explicit workspace can keep the harness fallback in that
  // same case-owned checkout, including during a simulated server restart.
  return (name: string, root: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        reused.set(name, root);
      }),
      () => Effect.sync(() => void reused.delete(name)),
    );
}
