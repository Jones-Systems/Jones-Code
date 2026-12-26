import type {
  WorkDiffInput,
  WorkDiffResult,
  WorkReadInput,
  WorkReadResult,
  WorkStatusResult,
} from "@t3tools/contracts/jones/workspaceInspection";
import { createTwoFilesPatch } from "diff";

import {
  blobText,
  createOmissions,
  type Disclosure,
  makeDisclosure,
  MAX_PATHS,
  PAGE_BYTES,
  pathReason,
  workingText,
} from "./disclosure.ts";
import { type Git, nul, oid, resolveBase, workingStatus } from "./git.ts";
import type { Checkout } from "./worktrees.ts";

const MAX_LINES = 200;
const MAX_PATCH_BYTES = 12 * 1024;
const HISTORY_LIMIT = 500;
const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class InspectionInputError extends Error {}

export async function status(
  git: Git,
  checkout: Checkout,
  denied: readonly string[],
): Promise<WorkStatusResult["checkouts"][number]> {
  const { checkoutId, threadIds, branch, head, root } = checkout;
  const fields = { checkoutId, threadIds, branch, head };
  if (checkout.detached) return { ...fields, status: "detached" };
  try {
    const omissions = createOmissions();
    const disclosure = await makeDisclosure(git, root, denied);
    const changes = await disclosedChanges(git, root, disclosure, omissions);
    const base = head === null ? null : await resolveBase(git, root, undefined);
    const divergence =
      base === null
        ? null
        : (
            await git.text(root, ["rev-list", "--left-right", "--count", `${head}...${base}`], {
              limit: 128,
            })
          )
            .trim()
            .split(/\s+/)
            .map(Number);
    return {
      ...fields,
      status: "available",
      ahead: divergence?.[0] ?? null,
      behind: divergence?.[1] ?? null,
      staged: changes.filter((change) => change.staged).length,
      unstaged: changes.filter((change) => change.unstaged).length,
      untracked: changes.filter((change) => change.untracked).length,
      ...omissions.result(),
    };
  } catch {
    return { ...fields, status: "unavailable" };
  }
}

async function disclosedChanges(
  git: Git,
  root: string,
  disclosure: Disclosure,
  omissions: ReturnType<typeof createOmissions>,
) {
  const changes = await workingStatus(git, root, disclosure.excludes);
  const visible = await disclosure.filter(
    changes.map((change) => change.path),
    omissions,
  );
  return changes.filter((change) => !change.ignored && visible.has(change.path));
}

type Patch = WorkDiffResult["patches"][number];
async function commitPaths(git: Git, root: string, ...commits: string[]) {
  return nul(
    await git.text(root, [
      "diff-tree",
      "-r",
      "--no-ext-diff",
      "--no-textconv",
      "--root",
      "-m",
      "--first-parent",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "-z",
      ...commits,
      "--",
    ]),
  );
}

function boundedPatch(path: string, before: string, after: string) {
  const patch = createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, "", "", {
    context: 3,
    timeout: 75,
  });
  if (patch === undefined) return { patch: "", truncated: true };
  const lines = patch.split("\n");
  let bytes = 0;
  const selected: string[] = [];
  for (const line of lines) {
    bytes += byteSize(line) + 2;
    if (selected.length >= MAX_LINES || bytes > MAX_PATCH_BYTES) break;
    selected.push(line);
  }
  return { patch: selected.join("\n"), truncated: selected.length < lines.length };
}

export async function diff(
  git: Git,
  checkout: Checkout,
  input: WorkDiffInput,
  denied: readonly string[],
): Promise<WorkDiffResult> {
  const { root, head } = checkout;
  if (head === null) throw new InspectionInputError("This checkout has no commit yet.");
  const wantsCommitted = input.mode === "committed" || input.mode === "all";
  const base = wantsCommitted || input.log ? await resolveBase(git, root, input.base) : null;
  if (base === null && (input.base !== undefined || input.mode === "committed" || input.log)) {
    throw new InspectionInputError(
      "Supply an existing base ref or commit, or configure the branch upstream.",
    );
  }
  const disclosure = await makeDisclosure(git, root, denied);
  const omissions = createOmissions();
  const changes: { path: string; mode: Patch["mode"] }[] = [];
  let forkPoint = base;
  if (wantsCommitted && base !== null) {
    // An inferred upstream shows branch contributions. A supplied base asks for a direct comparison.
    if (input.base === undefined) {
      forkPoint =
        (
          await git.text(root, ["merge-base", base, head], { allowMissing: true, limit: 1024 })
        ).trim() || base;
    }
    const visible = await disclosure.filter(
      await commitPaths(git, root, forkPoint ?? base, head),
      omissions,
    );
    for (const path of visible) changes.push({ mode: "committed", path });
  }
  if (input.mode !== "committed") {
    for (const change of await disclosedChanges(git, root, disclosure, omissions)) {
      if (change.staged && input.mode !== "unstaged")
        changes.push({ mode: "staged", path: change.path });
      if (change.unstaged && input.mode !== "staged")
        changes.push({ mode: "unstaged", path: change.path });
      if (change.untracked && input.mode === "all")
        changes.push({ mode: "untracked", path: change.path });
    }
  }
  const patches: Patch[] = [];
  let next = input.offset ?? 0;
  let bytes = 0;
  const limit = Math.min(input.limit ?? 8, 20);
  const patchBudget = input.log ? PAGE_BYTES / 2 : PAGE_BYTES - 2048;
  for (let scanned = 0; next < changes.length && scanned < limit; scanned++, next++) {
    const { path, mode } = changes[next]!;
    const before =
      mode === "untracked"
        ? { text: "" }
        : await blobText(
            git,
            root,
            mode === "committed" ? forkPoint : mode === "staged" ? head : null,
            path,
          );
    const after =
      mode === "staged" || mode === "committed"
        ? await blobText(git, root, mode === "staged" ? null : head, path)
        : await workingText(root, path, disclosure);
    if ("reason" in before || "reason" in after) {
      omissions.add(
        "reason" in before ? before.reason : "reason" in after ? after.reason : "unsafe_type",
      );
      continue;
    }
    const patch = { path, mode, ...boundedPatch(path, before.text, after.text) };
    const size = byteSize(patch);
    if (bytes + size > patchBudget) break;
    if (patch.truncated) omissions.add("size_limit");
    patches.push(patch);
    bytes += size;
  }

  const commits: WorkDiffResult["commits"][number][] = [];
  let nextLogOffset: number | null = null;
  if (input.log && base !== null) {
    const ids = (
      await git.text(root, ["rev-list", `--max-count=${HISTORY_LIMIT + 1}`, `${base}..${head}`], {
        limit: (HISTORY_LIMIT + 1) * 66,
      })
    )
      .trim()
      .split("\n")
      .filter((id) => oid.test(id));
    if (ids.length > HISTORY_LIMIT) omissions.add("entry_limit");
    let offset = input.logOffset ?? 0;
    let used = 0;
    for (
      let scanned = 0;
      offset < Math.min(ids.length, HISTORY_LIMIT) && scanned < limit;
      scanned++, offset++
    ) {
      const id = ids[offset]!;
      const paths = await disclosure.filter(await commitPaths(git, root, id), omissions);
      if (paths.size === 0) continue;
      const commit = { id, paths: [] as string[] };
      let size = byteSize(commit);
      // Commit messages can contain arbitrary filenames and secrets. Return
      // only the commit ID and the same filtered paths as the patch view.
      for (const path of paths) {
        const pathSize = byteSize(path) + 1;
        if (size + pathSize > 4096) {
          omissions.add("size_limit", paths.size - commit.paths.length);
          break;
        }
        size += pathSize;
        commit.paths.push(path);
      }
      if (used + size > PAGE_BYTES / 2 - 2048) break;
      commits.push(commit);
      used += size;
    }
    nextLogOffset = offset < Math.min(ids.length, HISTORY_LIMIT) ? offset : null;
  }
  return {
    head,
    base,
    patches,
    commits,
    nextOffset: next < changes.length ? next : null,
    nextLogOffset,
    ...omissions.result(),
  };
}

export async function read(
  git: Git,
  checkout: Checkout,
  input: WorkReadInput,
  denied: readonly string[],
): Promise<WorkReadResult> {
  const { root } = checkout;
  const path = input.path;
  const omissions = createOmissions();
  const omitted = (reason: Parameters<typeof omissions.add>[0]): WorkReadResult => {
    omissions.add(reason);
    return { kind: "omitted", path: "", nextOffset: null, ...omissions.result() };
  };
  if (path !== "") {
    const reason = pathReason(root, path, denied);
    if (reason !== null) return omitted(reason);
  }
  const disclosure = await makeDisclosure(git, root, denied);
  const state = await disclosure.state(path);
  if (state.kind === "unsafe_path" || state.kind === "unsafe_type") return omitted(state.kind);
  if (state.kind === "missing")
    throw new InspectionInputError("The requested path is unavailable.");

  // Include ignored entries for omission accounting. Git never follows
  // symlinks during its untracked scan and the explicit pathspec stays literal.
  const pathspec = path === "" ? ["--"] : ["--", path];
  const list = (flags: string[]) =>
    git.text(root, [
      "-c",
      `core.excludesFile=${disclosure.excludes}`,
      "ls-files",
      "-z",
      ...flags,
      ...pathspec,
    ]);
  const files = nul(await list(["--cached", "--others", "--exclude-standard"]));
  const ignored = nul(
    await list(["--others", "--ignored", "--exclude-standard", "--directory"]),
  ).map((name) => name.replace(/\/$/, ""));
  const candidates = [...files, ...ignored];
  const prefix = path === "" ? "" : path + "/";
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 80;
  if (state.kind === "directory") {
    const children = new Map<string, string[]>();
    for (const file of new Set(candidates)) {
      if (file === path || !file.startsWith(prefix)) continue;
      const name = file.slice(prefix.length).split("/", 1)[0]!;
      const files = children.get(name);
      if (files === undefined) children.set(name, [file]);
      else files.push(file);
    }
    // One permitted file shows a name, so the limited checks go to names that are still hidden.
    const shown = new Set<string>();
    let hidden = [...children].sort(([left], [right]) => (left < right ? -1 : 1));
    const checkSelf = path !== "" && candidates.includes(path);
    const self = checkSelf && (await disclosure.filter([path], omissions)).has(path);
    let checks = MAX_PATHS - Number(checkSelf);
    for (let from = 0, count = 1; hidden.length > 0; from += count, count *= 8) {
      const batch = hidden.flatMap(([, files]) => files.slice(from, from + count));
      for (const file of await disclosure.filter(batch.slice(0, checks), omissions))
        shown.add(file.slice(prefix.length).split("/", 1)[0]!);
      hidden = hidden.filter(([name, files]) => !shown.has(name) && files.length > from + count);
      if (batch.length > checks) {
        const later = hidden.reduce((total, [, files]) => total + files.length - from - count, 0);
        omissions.add("entry_limit", batch.length - checks + later);
        break;
      }
      checks -= batch.length;
    }
    if (path !== "" && !self && shown.size === 0) return omitted("ignored");
    const names = [...shown].sort();
    const entries: Extract<WorkReadResult, { kind: "directory" }>["entries"][number][] = [];
    let i = offset;
    let bytes = 0;
    for (; i < names.length && i - offset < limit && i < MAX_PATHS; i++) {
      const name = names[i]!;
      const entry = await disclosure.state(prefix + name);
      if (entry.kind === "directory" || entry.kind === "file" || entry.kind === "symlink") {
        const row = { name, kind: entry.kind };
        bytes += byteSize(row) + 1;
        if (bytes > PAGE_BYTES - 4096) break;
        entries.push(row);
      }
    }
    return {
      kind: "directory",
      path,
      entries,
      nextOffset: i < names.length ? i : null,
      ...omissions.result(),
    };
  }
  const visible = await disclosure.filter(
    candidates.filter((file) => file === path),
    omissions,
  );
  if (!visible.has(path)) {
    return { kind: "omitted", path: "", nextOffset: null, ...omissions.result() };
  }
  if (state.kind === "symlink")
    return { kind: "symlink", path, nextOffset: null, ...omissions.result() };
  const content = await workingText(root, path, disclosure);
  if ("reason" in content) return omitted(content.reason);
  const lines = content.text.split("\n");
  const selected: string[] = [];
  let i = offset;
  let bytes = 0;
  for (; i < lines.length && i - offset < limit; i++) {
    const line = lines[i]!;
    const size = byteSize(line) + 1;
    if (size > PAGE_BYTES - 4096) {
      omissions.add("size_limit");
      selected.push("");
      continue;
    }
    if (bytes + size > PAGE_BYTES - 4096) break;
    selected.push(line);
    bytes += size;
  }
  return {
    kind: "file",
    path,
    lines: selected,
    nextOffset: i < lines.length ? i : null,
    ...omissions.result(),
  };
}
