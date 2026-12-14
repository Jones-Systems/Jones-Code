// oxlint-disable effecttsgo/node-builtin-import -- A synchronous digest keeps folder naming a pure function of its inputs.
import * as NodeCrypto from "node:crypto";
import type * as Path from "effect/Path";

const sha256Hex = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

// UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
const boundedPrefix = (name: string, maxBytes: number) => {
  let prefix = "";
  for (const character of name) {
    if (Buffer.byteLength(prefix + character) > maxBytes) break;
    prefix += character;
  }
  return prefix;
};

/**
 * One project's folder under a managed worktree root, as one path segment: its name plus a
 * digest of its resolved root, so `/a/app` and `/b/app` stay apart. A repository identity key
 * would not: a checkout without a recognized remote has none, and two checkouts of one remote
 * share it. Checkouts created under the earlier bare-name folder keep their recorded paths.
 */
export const worktreeProjectFolder = (projectRoot: string, path: Path.Path): string => {
  const resolved = path.resolve(projectRoot);
  const name = boundedPrefix(path.basename(resolved), 64) || "project";
  return `${name}-${sha256Hex(resolved).slice(0, 8)}`;
};

/**
 * Names one branch's checkout folder inside a project's folder. Branches whose names differ only
 * by `/` and `-` still get different folders, and the name stays within 40 bytes.
 */
export const worktreeBranchFolder = (
  projectRoot: string,
  branch: string,
  path: Path.Path,
): string =>
  `${boundedPrefix(branch.replace(/\//g, "-"), 23)}-${sha256Hex(
    `${path.resolve(projectRoot)}\0${branch}`,
  ).slice(0, 16)}`;
