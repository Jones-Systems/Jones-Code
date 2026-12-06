import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

const conversationWorktreeName =
  /^conversation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const matchManagedConversationWorktree = Effect.fn(
  "ConversationWorkspace.matchManagedWorktree",
)(function* (input: {
  readonly worktreePath: string;
  readonly realWorktreePath: string;
  readonly roots: ReadonlyArray<{ readonly configuredRoot: string; readonly root: string }>;
  readonly path: Path.Path;
  readonly fileSystem: FileSystem.FileSystem;
}) {
  const { path, fileSystem, worktreePath, realWorktreePath, roots } = input;
  const parent = path.dirname(worktreePath);
  const name = path.basename(worktreePath);
  const directRoot = roots.find(
    ({ configuredRoot, root }) => parent === configuredRoot || parent === root,
  );
  if (directRoot === undefined) return undefined;
  if (realWorktreePath !== path.join(directRoot.root, name)) return false;
  if (!conversationWorktreeName.test(name)) return undefined;
  // A dangling symlink can look missing to realPath. Never recreate through it.
  return yield* fileSystem.lstat(worktreePath).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
  );
});
