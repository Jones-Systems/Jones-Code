// oxlint-disable effecttsgo/node-builtin-import -- Native filesystem checks accompany descriptor-anchored reads.
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { WorkspaceInspectionOmission } from "@t3tools/contracts/jones/workspaceInspection";
import { readBounded, snapshot } from "../workspaceRetirement/Filesystem.ts";
import { globalExcludes, type Git, nul, oid } from "./git.ts";

const MAX_FILE_BYTES = 256 * 1024;
export const MAX_PATHS = 20_000;
export const PAGE_BYTES = 32 * 1024;
const MAX_BATCH_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const protectedName = (name: string) => {
  const n = name.toLowerCase();
  return (
    (n.startsWith(".env") && ![".env.example", ".env.sample", ".env.template"].includes(n)) ||
    /\.(pem|key|p12|pfx)$/.test(n) ||
    n === ".npmrc" ||
    n === ".netrc" ||
    n.startsWith("id_rsa") ||
    n.startsWith("id_ed25519") ||
    n === ".git" ||
    n === "node_modules"
  );
};

const contains = (root: string, target: string) => {
  const relative = NodePath.relative(root, target);
  return (
    relative === "" ||
    (!relative.startsWith(".." + NodePath.sep) &&
      relative !== ".." &&
      !NodePath.isAbsolute(relative))
  );
};

export async function protectedRoots(paths: readonly string[]) {
  return [
    ...new Set(
      (
        await Promise.all(
          [...paths, NodePath.join(NodeOS.homedir(), ".t3", "userdata")].map(async (path) => [
            NodePath.resolve(path),
            await NodeFSP.realpath(path).catch(() => NodePath.resolve(path)),
          ]),
        )
      ).flat(),
    ),
  ];
}

export function protectedLocation(root: string, denied: readonly string[]) {
  return denied.some((path) => contains(path, root));
}

export function checkoutProtected(root: string, denied: readonly string[]) {
  return root.split(NodePath.sep).some(protectedName) || protectedLocation(root, denied);
}

type PathKind = "directory" | "file" | "symlink";
type FileState =
  | { readonly kind: PathKind; readonly stats: Awaited<ReturnType<typeof stat>> }
  | { readonly kind: "missing" | "unsafe_path" | "unsafe_type" };

const stat = (path: string) => NodeFSP.lstat(path, { bigint: true });

export function pathReason(
  root: string,
  path: string,
  denied: readonly string[],
): WorkspaceInspectionOmission | null {
  const segments = path.split("/");
  if (
    path.length > 1024 ||
    !path.isWellFormed() ||
    /[\\\p{Cc}\p{Cf}]/u.test(path) ||
    segments.some((name) => name === "" || name === "." || name === "..")
  )
    return "unsafe_path";
  if (
    segments.some(protectedName) ||
    denied.some((blocked) => contains(blocked, NodePath.join(root, path)))
  ) {
    return "protected_path";
  }
  return null;
}

async function fileState(root: string, path: string): Promise<FileState> {
  let current = root;
  const segments = path === "" ? [] : path.split("/");
  try {
    for (const segment of segments.slice(0, -1)) {
      current = NodePath.join(current, segment);
      if (!(await stat(current)).isDirectory()) return { kind: "unsafe_path" };
    }
    current = NodePath.join(root, path);
    const stats = await stat(current);
    if (stats.isSymbolicLink()) return { kind: "symlink", stats };
    const canonical = await NodeFSP.realpath(current);
    if (!contains(root, canonical) || canonical !== current) return { kind: "unsafe_path" };
    if (stats.isDirectory()) return { kind: "directory", stats };
    if (stats.isFile() && stats.nlink === 1n) return { kind: "file", stats };
    return { kind: "unsafe_type" };
  } catch (cause) {
    return { kind: (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe_path" };
  }
}

export function createOmissions() {
  const reasons = new Map<WorkspaceInspectionOmission, number>();
  return {
    add: (reason: WorkspaceInspectionOmission, count = 1) => {
      if (count > 0) reasons.set(reason, (reasons.get(reason) ?? 0) + count);
    },
    result: () => ({
      redactedCount: [...reasons.values()].reduce((total, count) => total + count, 0),
      omissions: [...reasons].map(([reason, count]) => ({ reason, count })),
    }),
  };
}
type Omissions = ReturnType<typeof createOmissions>;

export async function makeDisclosure(git: Git, root: string, denied: readonly string[]) {
  const excludes = await globalExcludes(git, root);
  const local = nul(
    await git.text(root, ["config", "--null", "--path", "--get", "core.excludesFile"], {
      allowMissing: true,
      limit: 4096,
    }),
  )[0];
  const excludeFiles = [...new Set([excludes, ...(local ? [NodePath.resolve(root, local)] : [])])];

  async function ignored(paths: readonly string[]) {
    const matches = new Set<string>();
    for (const file of excludeFiles) {
      let batch: string[] = [];
      let bytes = 0;
      const check = async () => {
        if (batch.length === 0) return;
        for (const match of nul(
          await git.text(
            root,
            ["-c", `core.excludesFile=${file}`, "check-ignore", "--no-index", "-z", "--stdin"],
            {
              input: batch.map((name) => "./" + name).join("\0") + "\0",
              checkIgnore: true,
              allowMissing: true,
            },
          ),
        )) {
          matches.add(match.startsWith("./") ? match.slice(2) : match);
        }
        batch = [];
        bytes = 0;
      };
      for (const path of paths) {
        const size = Buffer.byteLength(path) + 1;
        if (bytes + size > MAX_BATCH_BYTES) await check();
        batch.push(path);
        bytes += size;
      }
      await check();
    }
    return matches;
  }

  // Canonical names alone do not detect a symlink ancestor. Git's check-ignore
  // rejects an entire batch containing one, so drop those paths first.
  async function filter(paths: readonly string[], omissions: Omissions) {
    const eligible: string[] = [];
    const distinct = [...new Set(paths)];
    omissions.add("entry_limit", Math.max(0, distinct.length - MAX_PATHS));
    for (const path of distinct.slice(0, MAX_PATHS)) {
      git.assertActive();
      const reason = pathReason(root, path, denied);
      if (reason !== null) {
        omissions.add(reason);
        continue;
      }
      const state = await fileState(root, path);
      if (state.kind === "unsafe_path" || state.kind === "unsafe_type") {
        omissions.add(state.kind);
        continue;
      }
      eligible.push(path);
    }
    const ignoredPaths = await ignored(eligible);
    omissions.add("ignored", ignoredPaths.size);
    return new Set(eligible.filter((path) => !ignoredPaths.has(path)));
  }

  return { excludes, filter, ignored, state: (path: string) => fileState(root, path) };
}

export type Disclosure = Awaited<ReturnType<typeof makeDisclosure>>;

type Content = { readonly text: string } | { readonly reason: WorkspaceInspectionOmission };

function text(bytes: Uint8Array): Content {
  try {
    const value = utf8.decode(bytes);
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) ? { reason: "binary" } : { text: value };
  } catch {
    return { reason: "binary" };
  }
}

export async function workingText(
  root: string,
  path: string,
  disclosure: Disclosure,
): Promise<Content> {
  const before = await disclosure.state(path);
  if (before.kind === "missing") return { text: "" };
  if (before.kind !== "file") return { reason: "unsafe_type" };
  if (before.stats.size > BigInt(MAX_FILE_BYTES)) return { reason: "size_limit" };
  try {
    const bytes = await readBounded(NodePath.join(root, path), MAX_FILE_BYTES);
    const after = await disclosure.state(path);
    if (after.kind === "file" && snapshot(before.stats) === snapshot(after.stats))
      return text(bytes);
  } catch {
    // A path that changed or could not be opened by the no-follow adapter is withheld.
  }
  return { reason: "changed_during_read" };
}

export async function blobText(
  git: Git,
  root: string,
  ref: string | null,
  path: string,
): Promise<Content> {
  const args =
    ref === null
      ? ["ls-files", "--stage", "-z", "--", path]
      : ["ls-tree", "-r", "-z", "--full-tree", ref, "--", path];
  const records = nul(await git.text(root, args, { limit: 16 * 1024 })).filter(
    (item) => item.slice(item.indexOf("\t") + 1) === path,
  );
  if (records.length === 0) return { text: "" };
  if (records.length !== 1) return { reason: "unsafe_type" };
  const [mode, field, stage] = records[0]!.split("\t")[0]!.split(" ");
  const id = ref === null ? field : stage;
  if (
    (mode !== "100644" && mode !== "100755") ||
    id === undefined ||
    !oid.test(id) ||
    (ref === null ? stage !== "0" : field !== "blob")
  ) {
    return { reason: "unsafe_type" };
  }
  if (
    Number((await git.text(root, ["cat-file", "-s", id], { limit: 64 })).trim()) > MAX_FILE_BYTES
  ) {
    return { reason: "size_limit" };
  }
  return text(await git.bytes(root, ["cat-file", "blob", id], { limit: MAX_FILE_BYTES + 1 }));
}
