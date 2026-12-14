// oxlint-disable effecttsgo/node-builtin-import -- Materialize raw Git blobs in a newly allocated worktree.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  MAX_WORKSPACE_BUNDLE_BYTES,
  type WorkFetchResult,
} from "@t3tools/contracts/jones/workspaceInspection";

import { MAX_PATHS } from "./disclosure.ts";
import { type Git, makeBoundedGit } from "./git.ts";
import { InspectionInputError } from "./inspect.ts";
import { bundleDigest, type SnapshotPackage } from "./snapshotExport.ts";
import {
  blobSizes,
  type Entry,
  lfsPointer,
  MAX_TREE_BYTES,
  safePath,
  safeSymlink,
  SNAPSHOT_REF,
  treeEntries,
  visitBlobs,
  withSnapshotGit,
} from "./snapshotGit.ts";

const verifyError = () =>
  new InspectionInputError("The linked workspace snapshot failed Git verification.");

function validateTree(root: string, entries: readonly Entry[], blocked: readonly string[]) {
  if (entries.length > MAX_PATHS) throw verifyError();
  const names = new Map<string, { readonly path: string; readonly leaf: boolean }>();
  for (const entry of entries) {
    if (
      safePath(root, entry.path, blocked) !== null ||
      !["100644", "100755", "120000"].includes(entry.mode)
    )
      throw verifyError();
    const parts = entry.path.split("/");
    let path = "";
    for (const [index, part] of parts.entries()) {
      path += (index === 0 ? "" : "/") + part;
      const key = path.normalize("NFD").toLowerCase();
      const leaf = index === parts.length - 1;
      const existing = names.get(key);
      if (existing !== undefined && (existing.path !== path || existing.leaf || leaf))
        throw verifyError();
      names.set(key, { path, leaf });
    }
  }
}

function sizesForTree(entries: readonly Entry[], sizes: ReadonlyMap<string, number>) {
  const selected = new Map<string, number>();
  let total = 0;
  for (const entry of entries) {
    const length = sizes.get(entry.id);
    if (length === undefined || length > MAX_WORKSPACE_BUNDLE_BYTES) throw verifyError();
    selected.set(entry.id, length);
    total += length;
  }
  if (total > MAX_TREE_BYTES)
    throw new InspectionInputError("The expanded snapshot tree exceeds the local restore limit.");
  return selected;
}

async function verifyPackage(
  git: Git,
  bare: string,
  bundlePath: string,
  snapshot: SnapshotPackage,
  root: string,
  blocked: readonly string[],
) {
  const { manifest, bundle } = snapshot;
  const { baseCommit, snapshotHead, stagedCommit, workingCommit } = manifest;
  if (
    bundle.length !== manifest.bundleBytes ||
    bundleDigest(bundle) !== manifest.bundleSha256 ||
    manifest.redactedCount !== manifest.omissions.length
  )
    throw verifyError();
  if (
    (await git.text(bare, ["bundle", "list-heads", bundlePath])).trim() !==
    workingCommit + " " + SNAPSHOT_REF
  )
    throw verifyError();
  const localBase = (
    await git.text(bare, ["rev-parse", "--quiet", "--verify", baseCommit + "^{commit}"], {
      allowMissing: true,
      limit: 128,
    })
  ).trim();
  if (localBase !== baseCommit)
    throw new InspectionInputError(
      "The local project lacks the snapshot's base commit. Update its origin refs and retry.",
    );
  const headerEnd = bundle.subarray(0, 128 * 1024).indexOf("\n\n");
  if (
    headerEnd === -1 ||
    !bundle
      .subarray(0, headerEnd)
      .toString("utf8")
      .split("\n")
      .some((line) => line === "-" + baseCommit || line.startsWith("-" + baseCommit + " "))
  )
    throw verifyError();
  await git.bytes(bare, ["bundle", "verify", bundlePath]);
  await git.bytes(bare, ["bundle", "unbundle", bundlePath]);
  for (const [commit, parent] of [
    [stagedCommit, snapshotHead],
    [workingCommit, stagedCommit],
  ] as const) {
    const actual = (
      await git.text(bare, ["rev-list", "--parents", "-n", "1", commit], { limit: 256 })
    ).trim();
    if (actual !== commit + " " + parent) throw verifyError();
  }
  await git.bytes(bare, ["merge-base", "--is-ancestor", baseCommit, snapshotHead]);
  const staged = await treeEntries(git, bare, stagedCommit);
  const working = await treeEntries(git, bare, workingCommit);
  validateTree(root, staged, blocked);
  validateTree(root, working, blocked);
  const sizes = await blobSizes(git, bare, [...staged, ...working]);
  sizesForTree(staged, sizes);
  const workingSizes = sizesForTree(working, sizes);
  const links = [...staged, ...working].filter((entry) => entry.mode === "120000");
  const small = new Map([...sizes].filter(([, length]) => length <= 4096));
  const targets = new Map<string, Buffer>();
  const linkIds = new Set(links.map((entry) => entry.id));
  await visitBlobs(git, bare, small, (id, bytes) => {
    if (lfsPointer(bytes) && !linkIds.has(id)) throw verifyError();
    if (linkIds.has(id)) targets.set(id, bytes);
  });
  for (const link of links) {
    const target = targets.get(link.id);
    if (!target || safeSymlink(root, link.path, target, blocked) === null) throw verifyError();
  }
  return { working, workingSizes };
}

async function materialize(
  git: Git,
  bare: string,
  worktree: string,
  entries: readonly Entry[],
  sizes: ReadonlyMap<string, number>,
  blocked: readonly string[],
) {
  const byId = new Map<string, Entry[]>();
  for (const entry of entries) {
    const group = byId.get(entry.id) ?? [];
    group.push(entry);
    byId.set(entry.id, group);
  }
  const directories = new Set<string>();
  // Git tree paths were verified as disjoint leaves with no case or normalization
  // collisions. Symlinks can't serve as parents for any of these writes.
  await visitBlobs(git, bare, sizes, async (id, bytes) => {
    for (const entry of byId.get(id)!) {
      const path = NodePath.join(worktree, entry.path);
      const parent = NodePath.dirname(path);
      if (!directories.has(parent)) {
        await NodeFSP.mkdir(parent, { recursive: true });
        directories.add(parent);
      }
      if (entry.mode === "120000") {
        const target = safeSymlink(worktree, entry.path, bytes, blocked);
        if (target === null) throw verifyError();
        await NodeFSP.symlink(target, path);
      } else {
        await NodeFSP.writeFile(path, bytes, {
          flag: "wx",
          mode: entry.mode === "100755" ? 0o755 : 0o644,
        });
      }
    }
  });
}

export async function applySnapshot(
  git: Git,
  root: string,
  parent: string,
  branch: string,
  snapshot: SnapshotPackage,
  blocked: readonly string[],
): Promise<WorkFetchResult> {
  const branchRef = "refs/heads/" + branch;
  const valid = (
    await git
      .text(root, ["check-ref-format", "--branch", branch], {
        allowMissing: true,
        limit: 1024,
      })
      .catch(() => "")
  ).trim();
  if (branch.length === 0 || branch !== valid || branch.startsWith("-"))
    throw new InspectionInputError("Choose a valid local Git branch name.");
  if (
    await git.text(root, ["rev-parse", "--verify", "--quiet", branchRef], {
      allowMissing: true,
      limit: 128,
    })
  )
    throw new InspectionInputError("This local branch already exists. Choose a new branch name.");
  const { manifest, bundle } = snapshot;
  const {
    baseCommit,
    snapshotHead,
    stagedCommit,
    stagedRestored,
    workingTreeRestored,
    redactedCount,
    omissions,
  } = manifest;
  return withSnapshotGit(git, root, blocked, async (bare, scratch) => {
    const bundlePath = NodePath.join(scratch, "snapshot.bundle");
    await NodeFSP.writeFile(bundlePath, bundle, { flag: "wx" });
    const { working, workingSizes } = await verifyPackage(
      git,
      bare,
      bundlePath,
      snapshot,
      parent,
      blocked,
    );
    await NodeFSP.mkdir(parent, { recursive: true });
    if ((await NodeFSP.realpath(parent)) !== parent)
      throw new InspectionInputError(
        "The local worktree directory must resolve to its configured location.",
      );
    const worktreePath = await NodeFSP.mkdtemp(NodePath.join(parent, "fetch-"));
    let createdBranch = false;
    try {
      await git.bytes(root, ["bundle", "unbundle", bundlePath]);
      await git.bytes(root, [
        "worktree",
        "add",
        "--detach",
        "--no-checkout",
        worktreePath,
        snapshotHead,
      ]);
      await materialize(git, bare, worktreePath, working, workingSizes, blocked);
      const fullIndex = ["-c", "core.sparseCheckout=false", "-c", "index.sparse=false"];
      await git.bytes(worktreePath, [...fullIndex, "read-tree", "--reset", stagedCommit]);
      const expected = (
        await git.text(bare, ["rev-parse", stagedCommit + "^{tree}"], { limit: 128 })
      ).trim();
      const actual = (
        await git.text(worktreePath, [...fullIndex, "write-tree"], { limit: 128 })
      ).trim();
      if (expected !== actual) throw verifyError();
      // Compare-and-swap protects existing or concurrently created branches.
      await git.bytes(root, ["update-ref", branchRef, snapshotHead, ""]);
      createdBranch = true;
      await git.bytes(worktreePath, ["symbolic-ref", "HEAD", branchRef]);
      if (
        (await git.text(worktreePath, ["rev-parse", "HEAD"], { limit: 128 })).trim() !==
        snapshotHead
      )
        throw verifyError();
      return {
        worktreePath,
        branch,
        localCopy: true,
        baseCommit,
        snapshotHead,
        stagedRestored,
        workingTreeRestored,
        redactedCount,
        omissions,
      };
    } catch (cause) {
      // Use an independent budget so the operation's deadline can't block its rollback.
      const cleanup = makeBoundedGit(
        performance.now() + 15_000,
        new AbortController().signal,
        5000,
      );
      try {
        await cleanup
          .bytes(root, ["worktree", "remove", "--force", worktreePath])
          .catch(async (removeCause) => {
            const registered = await cleanup.text(root, ["worktree", "list", "--porcelain", "-z"]);
            if (registered.split("\0").includes("worktree " + worktreePath)) throw removeCause;
            await NodeFSP.rm(worktreePath, { force: true, recursive: true });
          });
        if (createdBranch) await cleanup.bytes(root, ["update-ref", "-d", branchRef, snapshotHead]);
      } catch (rollbackCause) {
        throw new InspectionInputError(
          "Local snapshot restore failed and rollback requires attention at " + worktreePath + ".",
          { cause: rollbackCause },
        );
      }
      throw cause;
    }
  });
}
