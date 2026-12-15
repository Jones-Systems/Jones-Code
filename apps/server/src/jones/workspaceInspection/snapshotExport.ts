// oxlint-disable effecttsgo/node-builtin-import -- Snapshot files are opened via the no-follow adapter.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import {
  MAX_WORKSPACE_BUNDLE_BYTES,
  WORKSPACE_FETCH_VERSION,
  type WorkspaceSnapshotManifest,
} from "@t3tools/contracts/jones/workspaceInspection";

import { readBounded, snapshot } from "../workspaceRetirement/Filesystem.ts";
import { makeDisclosure, MAX_PATHS } from "./disclosure.ts";
import { type Git, nul, oid, workingStatus } from "./git.ts";
import { InspectionInputError } from "./inspect.ts";
import {
  blobSizes,
  type Entry,
  indexEntries,
  lfsPointer,
  MAX_TREE_BYTES,
  repositoryFingerprint,
  safePath,
  safeSymlink,
  SNAPSHOT_REF,
  treeEntries,
  visitBlobs,
  withSnapshotGit,
} from "./snapshotGit.ts";
import type { Checkout } from "./worktrees.ts";

const MAX_COMMITS = 256;
const MAX_COMMIT_ENTRIES = MAX_PATHS * 32;
type Reason = WorkspaceSnapshotManifest["omissions"][number]["reason"];

export interface SnapshotPackage {
  readonly manifest: WorkspaceSnapshotManifest;
  readonly bundle: Buffer;
}

export const bundleDigest = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const treeMap = (entries: readonly Entry[]) => new Map(entries.map((entry) => [entry.path, entry]));
const sameEntry = (left?: Entry, right?: Entry) =>
  left?.id === right?.id && left?.mode === right?.mode;
const changed = (left: ReadonlyMap<string, Entry>, right: ReadonlyMap<string, Entry>) =>
  [...new Set([...left.keys(), ...right.keys()])].filter(
    (path) => !sameEntry(left.get(path), right.get(path)),
  );

const indexRecords = (git: Git, root: string) => git.text(root, ["ls-files", "--stage", "-z"]);

async function snapshotIndex(git: Git, root: string) {
  const records = await indexRecords(git, root);
  const flags = nul(await git.text(root, ["ls-files", "-v", "-z"]));
  const cached = ["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-only", "-z"];
  if (
    flags.some((entry) => /^[Sa-z]/u.test(entry)) ||
    (await git.text(root, [...cached, "--ita-visible-in-index"])) !==
      (await git.text(root, [...cached, "--ita-invisible-in-index"]))
  )
    throw new InspectionInputError(
      "Sparse, assumed-unchanged, and intent-to-add entries are unsupported.",
    );
  return records;
}

async function commonBase(git: Git, root: string, head: string) {
  const refs = (
    await git.text(
      root,
      ["for-each-ref", "--format=%(objectname)", "--count=1025", "refs/remotes/origin/"],
      { limit: 80 * 1024 },
    )
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  if (!refs.length || refs.length > 1024 || refs.some((ref) => !oid.test(ref)))
    throw new InspectionInputError(
      "Snapshot export requires a bounded set of origin tracking refs.",
    );
  const base = (
    await git.text(root, ["merge-base", head, ...new Set(refs)], {
      allowMissing: true,
      limit: 128,
    })
  ).trim();
  if (!oid.test(base))
    throw new InspectionInputError(
      "The source branch has no shared base with its origin tracking refs.",
    );
  return base;
}

async function writeSnapshotCommit(
  git: Git,
  bare: string,
  scratch: string,
  name: string,
  parent: string,
  entries: ReadonlyMap<string, Entry>,
) {
  const indexFile = NodePath.join(scratch, name + ".index");
  if (entries.size) {
    await git.bytes(bare, ["update-index", "-z", "--index-info"], {
      indexFile,
      input: [...entries.values()]
        .map((entry) => entry.mode + " " + entry.id + "\t" + entry.path + "\0")
        .join(""),
    });
  }
  const tree = (await git.text(bare, ["write-tree"], { indexFile })).trim();
  return (
    await git.text(
      bare,
      [
        "-c",
        "user.name=Jones Code",
        "-c",
        "user.email=snapshot@jones.invalid",
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        name + " workspace snapshot",
      ],
      { limit: 128 },
    )
  ).trim();
}

export async function exportSnapshot(
  git: Git,
  checkout: Checkout,
  blocked: readonly string[],
  includeWorkingTree: boolean,
): Promise<SnapshotPackage> {
  const { root, head } = checkout;
  if (head === null) throw new InspectionInputError("The source checkout has no commit.");
  const readHead = async () => (await git.text(root, ["rev-parse", "HEAD"], { limit: 128 })).trim();
  const moved = () =>
    new InspectionInputError("The source checkout changed during export. Retry the snapshot.");
  if ((await readHead()) !== head) throw moved();
  const repository = await repositoryFingerprint(git, root);
  if (repository === null)
    throw new InspectionInputError("The source checkout has no origin repository.");
  const base = await commonBase(git, root, head);
  const disclosure = await makeDisclosure(git, root, blocked);
  const headTree = await treeEntries(git, root, head);
  const records = includeWorkingTree ? await snapshotIndex(git, root) : null;
  const sourceIndex = records === null ? headTree : indexEntries(records);
  const readStatus = () => workingStatus(git, root, disclosure.excludes);
  const status = includeWorkingTree ? await readStatus() : [];
  const commits = (
    await git.text(root, ["rev-list", "--max-count=" + (MAX_COMMITS + 1), head, "^" + base])
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  if (commits.length > MAX_COMMITS)
    throw new InspectionInputError("Too many commits to export in one snapshot.");
  const history = new Map<string, Entry>();
  if (commits.length) {
    const baseTree = treeMap(await treeEntries(git, root, base));
    let inspected = 0;
    for (const commit of commits) {
      const tree = commit === head ? headTree : await treeEntries(git, root, commit);
      inspected += tree.length;
      if (inspected > MAX_COMMIT_ENTRIES)
        throw new InspectionInputError("Too many commit tree entries to inspect before export.");
      for (const entry of tree)
        if (!sameEntry(entry, baseTree.get(entry.path)))
          history.set(JSON.stringify([entry.path, entry.id, entry.mode]), entry);
    }
  }

  const reasons = new Map<string, Reason>();
  const paths = new Set([
    ...headTree.map((entry) => entry.path),
    ...sourceIndex.map((entry) => entry.path),
    ...status.map((item) => item.path),
    ...[...history.values()].map((entry) => entry.path),
  ]);
  if (paths.size > MAX_PATHS || history.size > MAX_PATHS)
    throw new InspectionInputError("Too many paths to verify before export.");
  const toCheck: string[] = [];
  for (const path of paths) {
    git.assertActive();
    const reason = safePath(root, path, blocked);
    if (reason !== null) reasons.set(path, reason);
    else {
      const state = await disclosure.state(path);
      if (state.kind === "unsafe_path" || state.kind === "unsafe_type")
        reasons.set(path, state.kind);
      else toCheck.push(path);
    }
  }
  const ignored = await disclosure.ignored(toCheck);
  for (const path of ignored) reasons.set(path, "ignored");
  for (const item of status)
    if (item.ignored && !reasons.has(item.path)) reasons.set(item.path, "ignored");

  const inspectable = [...sourceIndex, ...history.values()].filter(
    (entry) => !reasons.has(entry.path),
  );
  const sizes = await blobSizes(git, root, inspectable);
  const small = new Map([...sizes].filter(([, size]) => size <= 4096));
  const smallBlobs = new Map<string, Buffer>();
  await visitBlobs(git, root, small, (id, bytes) => {
    smallBlobs.set(id, bytes);
  });
  const entryReason = (entry: Entry): Reason | undefined => {
    const reason = reasons.get(entry.path);
    if (reason !== undefined) return reason;
    if (entry.mode === "160000") return "submodule";
    if (sizes.get(entry.id)! > MAX_WORKSPACE_BUNDLE_BYTES) return "size_limit";
    const bytes = smallBlobs.get(entry.id);
    if (entry.mode === "120000")
      return bytes && safeSymlink(root, entry.path, bytes, blocked) !== null
        ? undefined
        : "unsafe_type";
    if (entry.mode !== "100644" && entry.mode !== "100755") return "unsafe_type";
    if (bytes && lfsPointer(bytes)) return "lfs_pointer";
    return undefined;
  };
  // An exact commit cannot be redacted. An object at the same path and mode in the
  // prerequisite tree is already shared and is deliberately excluded from the pack.
  for (const entry of history.values()) {
    const reason = entryReason(entry);
    if (reason !== undefined)
      throw new InspectionInputError(
        "An unpushed commit contains an excluded or unsupported entry (" + reason + ").",
      );
  }
  const staged = new Map<string, Entry>();
  for (const entry of sourceIndex) {
    const reason = entryReason(entry);
    if (reason !== undefined) reasons.set(entry.path, reason);
    else staged.set(entry.path, entry);
  }

  // Every write command below runs against the scratch bare repository, never the source.
  return withSnapshotGit(git, root, blocked, async (bare, scratch) => {
    const working = new Map(staged);
    const observed = new Map<string, string>();
    let bytesRead = 0;
    for (const item of status) {
      if (reasons.has(item.path) || !(item.unstaged || item.untracked)) continue;
      const before = await disclosure.state(item.path);
      working.delete(item.path);
      if (before.kind === "missing") continue;
      if (before.kind !== "file" && before.kind !== "symlink") {
        reasons.set(item.path, "unsafe_type");
        continue;
      }
      if (before.stats.size > BigInt(MAX_WORKSPACE_BUNDLE_BYTES)) {
        reasons.set(item.path, "size_limit");
        continue;
      }
      bytesRead += Number(before.stats.size);
      if (bytesRead > MAX_TREE_BYTES)
        throw new InspectionInputError("The working tree exceeds the snapshot inspection limit.");
      let bytes: Buffer;
      try {
        bytes = await readBounded(
          NodePath.join(root, item.path),
          Number(before.stats.size),
          before.kind === "symlink",
        );
      } catch {
        throw moved();
      }
      if (before.kind === "symlink" && safeSymlink(root, item.path, bytes, blocked) === null) {
        reasons.set(item.path, "unsafe_type");
        continue;
      }
      if (before.kind === "file" && lfsPointer(bytes)) {
        reasons.set(item.path, "lfs_pointer");
        continue;
      }
      observed.set(item.path, snapshot(before.stats));
      const mode =
        before.kind === "symlink" ? "120000" : before.stats.mode & 0o100n ? "100755" : "100644";
      const id = (
        await git.text(bare, ["hash-object", "-w", "--no-filters", "--stdin"], {
          input: bytes,
          limit: 128,
        })
      ).trim();
      working.set(item.path, { path: item.path, mode, id });
    }
    const stagedCommit = await writeSnapshotCommit(git, bare, scratch, "staged", head, staged);
    const workingCommit = await writeSnapshotCommit(
      git,
      bare,
      scratch,
      "working",
      stagedCommit,
      working,
    );
    await git.bytes(bare, ["update-ref", SNAPSHOT_REF, workingCommit]);
    let bundle: Buffer;
    try {
      bundle = await git.bytes(
        bare,
        ["-c", "pack.threads=1", "bundle", "create", "-", SNAPSHOT_REF, "^" + base],
        {
          limit: MAX_WORKSPACE_BUNDLE_BYTES,
        },
      );
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        throw new InspectionInputError("The Git bundle exceeds the 50 MiB snapshot limit.");
      throw cause;
    }
    if (
      (await readHead()) !== head ||
      (records !== null &&
        ((await snapshotIndex(git, root)) !== records ||
          JSON.stringify(await readStatus()) !== JSON.stringify(status)))
    )
      throw moved();
    const currentIgnores = await (await makeDisclosure(git, root, blocked)).ignored(toCheck);
    if (
      ignored.size !== currentIgnores.size ||
      [...ignored].some((path) => !currentIgnores.has(path))
    )
      throw moved();
    for (const [path, identity] of observed) {
      const after = await disclosure.state(path);
      if ((after.kind !== "file" && after.kind !== "symlink") || snapshot(after.stats) !== identity)
        throw moved();
    }

    const omissions = [...reasons].map(([path, reason]) => ({
      path: reason === "protected_path" || reason === "unsafe_path" ? null : path,
      reason,
    }));
    const disclosedHead = treeMap(
      headTree.filter((entry) => !reasons.has(entry.path) || staged.has(entry.path)),
    );
    return {
      manifest: {
        version: WORKSPACE_FETCH_VERSION,
        repository,
        baseCommit: base,
        snapshotHead: head,
        stagedCommit,
        workingCommit,
        bundleBytes: bundle.length,
        bundleSha256: bundleDigest(bundle),
        stagedRestored: changed(disclosedHead, staged).length,
        workingTreeRestored: changed(staged, working).filter((path) => !reasons.has(path)).length,
        redactedCount: omissions.length,
        omissions,
      },
      bundle,
    };
  });
}
