// oxlint-disable effecttsgo/node-builtin-import -- Canonical checkout identity is evaluated on the receiving host.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkStatusResult } from "@t3tools/contracts/jones/workspaceInspection";

import { checkoutProtected, protectedLocation } from "./disclosure.ts";
import { type Git, type NativeCheckout, nativeCheckouts } from "./git.ts";

export interface ThreadCheckout {
  readonly id: ThreadId;
  readonly worktreePath: string | null;
}
export type ExcludedCheckout = WorkStatusResult["excluded"][number];
export interface Checkout extends NativeCheckout {
  readonly checkoutId: string;
  readonly threadIds: ThreadId[];
}

async function canonicalRoot(path: string) {
  try {
    if (!NodePath.isAbsolute(path) || !(await NodeFSP.lstat(path)).isDirectory()) return null;
    return await NodeFSP.realpath(path);
  } catch {
    return null;
  }
}

async function repoIdentity(git: Git, root: string) {
  const [top, common] = (
    await git.text(
      root,
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      { limit: 8192 },
    )
  )
    .trimEnd()
    .split("\n");
  return top !== root || common === undefined ? null : await NodeFSP.realpath(common);
}

export async function resolveWorktrees(
  git: Git,
  projectId: ProjectId,
  projectRoot: string,
  threads: readonly ThreadCheckout[],
  denied: readonly string[],
) {
  const checkouts = new Map<string, Checkout>();
  const excluded: ExcludedCheckout[] = [];
  const roots = new Map<string, string | null>();
  const projectPath = await canonicalRoot(projectRoot);
  const projectUnavailable = projectPath === null || checkoutProtected(projectPath, denied);
  const discovered = projectUnavailable
    ? null
    : await repoIdentity(git, projectPath).catch(() => null);
  const common = discovered !== null && !protectedLocation(discovered, denied) ? discovered : null;
  const native = common === null ? [] : await nativeCheckouts(git, projectPath!);
  const byRoot = new Map(native.map((record) => [record.root, record]));

  for (const thread of threads) {
    git.assertActive();
    const registered = thread.worktreePath ?? projectRoot;
    if (!roots.has(registered)) roots.set(registered, await canonicalRoot(registered));
    const root = roots.get(registered)!;
    if (root === null) {
      excluded.push({ threadId: thread.id, reason: "missing_worktree" });
      continue;
    }
    if (checkoutProtected(root, denied) || (projectPath !== null && projectUnavailable)) {
      excluded.push({ threadId: thread.id, reason: "protected_checkout" });
      continue;
    }
    const known = checkouts.get(root);
    if (known !== undefined) {
      known.threadIds.push(thread.id);
      continue;
    }
    const record = byRoot.get(root);
    const identity =
      root === projectPath ? common : await repoIdentity(git, root).catch(() => null);
    if (common === null || identity !== common || record === undefined) {
      excluded.push({
        threadId: thread.id,
        reason:
          identity !== null && common !== null && identity !== common
            ? "cross_project"
            : "unattributed",
      });
      continue;
    }
    checkouts.set(root, {
      ...record,
      checkoutId: NodeCrypto.createHash("sha256")
        .update(projectId)
        .update("\0")
        .update(root)
        .digest("hex"),
      threadIds: [thread.id],
    });
  }
  return {
    checkouts: [...checkouts.values()],
    excluded,
    unattributedWorktreeCount: native.filter((record) => !checkouts.has(record.root)).length,
  };
}
