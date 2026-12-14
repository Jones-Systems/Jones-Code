// oxlint-disable effecttsgo/node-builtin-import -- Disposable repositories shaped like a Jones project whose root is a linked worktree.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { command } from "../workspaceRetirement/Conformance.testkit.ts";

export interface Repos {
  /** A shared origin, as GitHub is for Jones projects. */
  readonly origin: string;
  /** A bare repository holding the project root as a linked worktree, as Lift's does. */
  readonly bare: string;
  readonly root: string;
  readonly base: string;
}

export async function acquireRepos(): Promise<Repos> {
  const base = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-project-root-")),
  );
  try {
    const seed = NodePath.join(base, "seed");
    const origin = NodePath.join(base, "origin.git");
    const bare = NodePath.join(base, "source.git");
    const root = NodePath.join(base, "worktrees", "project", "adoption");
    await NodeFSP.mkdir(seed);
    await command(seed, ["init", "-q", "-b", "main"]);
    await NodeFSP.writeFile(NodePath.join(seed, "README.md"), "base\n");
    await command(seed, ["add", "."]);
    await command(seed, ["commit", "-qm", "base"]);
    await command(seed, ["checkout", "-q", "-b", "work/adoption"]);
    await NodeFSP.writeFile(NodePath.join(seed, "README.md"), "adoption\n");
    await command(seed, ["commit", "-qam", "adoption"]);
    await command(seed, ["checkout", "-q", "main"]);
    await command(base, ["clone", "-q", "--bare", seed, origin]);
    await command(base, ["clone", "-q", "--bare", origin, bare]);
    await NodeFSP.mkdir(NodePath.dirname(root), { recursive: true });
    await command(bare, ["worktree", "add", "-q", root, "work/adoption"]);
    return { origin, bare, root, base };
  } catch (cause) {
    await NodeFSP.rm(base, { recursive: true, force: true });
    throw cause;
  }
}

export const releaseRepos = (repos: Repos) =>
  NodeFSP.rm(repos.base, { recursive: true, force: true });

export async function withRepos<T>(run: (repos: Repos) => Promise<T>): Promise<T> {
  const repos = await acquireRepos();
  try {
    return await run(repos);
  } finally {
    await releaseRepos(repos);
  }
}
