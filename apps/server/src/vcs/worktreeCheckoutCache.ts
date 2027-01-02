// oxlint-disable effecttsgo/node-builtin-import -- Git index stat data needs bigint lstat, which FileSystem lacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as CheckoutCloner from "./CheckoutCloner.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { indexEntryStat, parseIndex, restatIndex, type IndexEntryStat } from "./gitIndexStat.ts";

const KEEP_PER_REPOSITORY = 3;
// Moving a cached checkout costs about 0.1 ms per changed file when a worktree is created, while
// replacing it means writing and later deleting a whole checkout, which slows the next clone.
const REBUILD_AFTER_CHANGED_FILES = 500;
const UNUSED_REPOSITORY_MS = 30 * 24 * 60 * 60 * 1000;
// Older leftovers came from a crash, not from work in progress. A full build of a huge repository
// can take minutes, and its staging folder's own mtime does not change while files land inside.
const ABANDONED_STAGING_MS = 24 * 60 * 60 * 1000;
const ABANDONED_TRASH_MS = 10 * 60 * 1000;
const STAT_BATCH = 512;
const TREE_ID = /^[0-9a-f]{40}$/;
// `<tree>-<fingerprint>`: checkouts of one tree under different settings never replace each other.
const ENTRY_NAME = /^([0-9a-f]{40})-([0-9a-f]{16})$/;
const GIT_FALSE = new Set(["false", "no", "off", "0"]);
const MAX_LIST_BYTES = 256 * 1024 * 1024;
// 2.42 names its system attributes file, which the fingerprint needs; `git hook run` is from 2.36.
const MIN_GIT = [2, 42] as const;
// Settings that change what a checkout writes. Read in the new worktree, so conditional includes apply.
const CHECKOUT_CONFIG =
  "^(core\\.(autocrlf|eol|symlinks|safecrlf|checkroundtripencoding|precomposeunicode|ignorecase|filemode|attributesfile|sparsecheckout)|filter\\.|lfs\\.|extensions\\.)";
// Keeps cache indexes in the one format the stat rewriter reads.
const CACHE_INDEX_CONFIG = [
  "index.version=2",
  "index.skipHash=false",
  "core.splitIndex=false",
  "core.untrackedCache=false",
  "core.fsmonitor=false",
  "core.sparseCheckout=false",
  // Private builds must not run the repository's hooks.
  "core.hooksPath=/dev/null",
  "submodule.recurse=false",
].flatMap((setting) => ["-c", setting]);

/** Runs the hook as `git worktree add` would. Needs Git 2.36. */
const runPostCheckoutHook = Effect.fn("runPostCheckoutHook")(function* (
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  input: { readonly cwd: string; readonly worktreePath: string; readonly commit: string },
) {
  const nullOid = "0".repeat(input.commit.length);
  const hook = yield* execute({
    operation: "GitVcsDriver.createWorktree.postCheckout",
    cwd: input.worktreePath,
    args: ["hook", "run", "--ignore-missing", "post-checkout", "--", nullOid, input.commit, "1"],
    env: { LANGUAGE: "C" },
    allowNonZeroExit: true,
    // Hooks may print without bound.
    appendTruncationMarker: true,
    timeoutMs: null,
  });
  if (hook.exitCode === 0) return;
  return yield* new GitCommandError({
    operation: "GitVcsDriver.createWorktree",
    command: "git worktree add",
    cwd: input.cwd,
    detail: "git worktree add failed: the post-checkout hook failed",
    exitCode: hook.exitCode,
    stderrLength: hook.stderr.length,
  });
});

// How a case- and normalization-insensitive volume such as default APFS compares names.
const foldCase = (file: string) => file.normalize("NFC").toLowerCase();

// `check-attr --all -z` output: any `filter` attribute counts, as `unset` can also name a driver.
function namesFilter(output: string): boolean {
  const fields = output.split("\0");
  for (let index = 1; index < fields.length; index += 3) {
    if (fields[index] === "filter") return true;
  }
  return false;
}

/** Every folder that holds one of `paths`, including the root as "". */
function parentDirectories(paths: Iterable<string>): Set<string> {
  const directories = new Set([""]);
  for (const entryPath of paths) {
    for (let slash = entryPath.lastIndexOf("/"); slash > 0;) {
      const directory = entryPath.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
      slash = directory.lastIndexOf("/");
    }
  }
  return directories;
}

interface EntryStatStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly birthtimeNs: bigint;
}

type PlacedSnapshot =
  | {
      readonly kind: "file";
      readonly stamp: EntryStatStamp;
    }
  | {
      readonly kind: "symlink";
      readonly stamp: EntryStatStamp;
      readonly linkTarget: string;
    }
  | {
      readonly kind: "directory";
      readonly stamp: EntryStatStamp;
      readonly children: ReadonlyMap<string, PlacedSnapshot>;
    };

const entryStatStamp = (stat: NodeFS.BigIntStats): EntryStatStamp => ({
  dev: stat.dev,
  ino: stat.ino,
  mode: stat.mode,
  size: stat.size,
  mtimeNs: stat.mtimeNs,
  ctimeNs: stat.ctimeNs,
  birthtimeNs: stat.birthtimeNs,
});

const statStampsEqual = (left: EntryStatStamp, right: EntryStatStamp): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mode === right.mode &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs &&
  left.birthtimeNs === right.birthtimeNs;

const isEexistError = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  const pending: Array<unknown> = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object" ||
      seen.has(current)
    ) {
      continue;
    }
    seen.add(current);
    const candidate = current as {
      readonly code?: unknown;
      readonly errno?: unknown;
      readonly reason?: unknown;
      readonly cause?: unknown;
    };
    if (candidate.code === "EEXIST" || candidate.reason === "AlreadyExists") return true;
    if (
      typeof candidate.reason === "object" &&
      candidate.reason !== null &&
      "_tag" in candidate.reason &&
      candidate.reason._tag === "AlreadyExists"
    ) {
      return true;
    }
    if (
      typeof candidate.errno === "number" &&
      (candidate.errno === NodeOS.constants.errno.EEXIST ||
        candidate.errno === -NodeOS.constants.errno.EEXIST)
    ) {
      return true;
    }
    if (candidate.cause !== undefined) pending.push(candidate.cause);
    if (candidate.reason !== undefined) pending.push(candidate.reason);
  }
  return false;
};

class WorktreeCheckoutCacheError extends Schema.TaggedError<WorktreeCheckoutCacheError>()(
  "WorktreeCheckoutCacheError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

interface CacheEntry {
  readonly directory: string;
  readonly tree: string;
  readonly fingerprint: string;
  readonly mtimeMs: number;
}

/** A clone of one cached checkout beside it, with an index that matches the cloned files. */
interface StagedCheckout {
  readonly entry: CacheEntry;
  readonly directory: string;
  readonly files: string;
  readonly index: Uint8Array;
  readonly paths: ReadonlyArray<string>;
  readonly stats: ReadonlyArray<IndexEntryStat | undefined>;
}

/** A clone started before the worktree's commit is known; null when there is none to use. */
export type PreparedCheckout = Effect.Effect<StagedCheckout | null>;

/**
 * Clones a private, Git-written checkout with APFS copy-on-write, then rewrites the index's stat
 * data so Git trusts the clones without re-reading them. An older cached checkout is moved to the
 * requested tree with `read-tree -m -u`. Undefined where the platform cannot clone a folder.
 */
export const makeWorktreeCheckoutCache = Effect.fn("WorktreeCheckoutCache.make")(function* (input: {
  readonly cacheDir: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const clone = yield* CheckoutCloner.CheckoutCloner;
  if (clone === undefined) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const builds = yield* Semaphore.make(1);
  const pendingBuilds = new Set<string>();
  // Bumped by `clear`, so a build that started before it does not publish its result.
  let generation = 0;
  const { cacheDir, execute } = input;

  const completeStdout = (result: GitVcsDriver.ExecuteGitResult) =>
    result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : null;

  const git = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) =>
    execute({
      operation: `WorktreeCheckoutCache.git.${operation}`,
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: null,
      maxOutputBytes: MAX_LIST_BYTES,
      ...(env ? { env } : {}),
    }).pipe(
      Effect.map(completeStdout),
      Effect.orElseSucceed(() => null),
    );

  const gitSupported = yield* Effect.cached(
    git("version", homeDirectory, ["version"]).pipe(
      Effect.map((stdout) => {
        const match = stdout?.match(/git version (\d+)\.(\d+)/);
        if (!match) return false;
        const [major, minor] = [Number(match[1]), Number(match[2])];
        return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
      }),
    ),
  );

  const describe = Effect.fn("WorktreeCheckoutCache.describe")(function* (
    cwd: string,
    rev: string,
  ) {
    const stdout = yield* git("describe", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--show-object-format",
      "--git-path",
      "hooks/post-index-change",
      `${rev}^{commit}`,
      `${rev}^{tree}`,
    ]);
    const [commonDir, objectFormat, indexHook, commit, tree] = stdout?.trim().split("\n") ?? [];
    if (
      !commonDir ||
      objectFormat !== "sha1" ||
      !indexHook ||
      !commit ||
      !tree ||
      !TREE_ID.test(tree)
    ) {
      return null;
    }
    const realCommonDir = yield* fileSystem
      .realPath(commonDir)
      .pipe(Effect.orElseSucceed(() => commonDir));
    const repositoryKey = NodeCrypto.createHash("sha256")
      .update(realCommonDir)
      .digest("hex")
      .slice(0, 16);
    return {
      commonDir,
      commit,
      tree,
      indexHook: path.resolve(cwd, indexHook),
      bucket: path.join(cacheDir, repositoryKey),
    };
  });

  // Empty when `GIT_ATTR_NOSYSTEM` turns the system attributes file off.
  const systemAttributePaths = yield* Effect.cached(
    git("systemAttributes", homeDirectory, ["var", "GIT_ATTR_SYSTEM"]).pipe(
      Effect.map((stdout) => (stdout?.trim() ? [stdout.trim()] : [])),
    ),
  );

  // Null for setups the cache cannot reproduce, such as sparse checkouts.
  const fingerprint = Effect.fn("WorktreeCheckoutCache.fingerprint")(function* (
    cwd: string,
    commonDir: string,
  ) {
    const config =
      (yield* git("fingerprint", cwd, ["config", "--null", "--get-regexp", CHECKOUT_CONFIG])) ?? "";
    const pairs = config
      .split("\0")
      .filter(Boolean)
      .map((pair) => {
        const newline = pair.indexOf("\n");
        return newline < 0
          ? ([pair, ""] as const)
          : ([pair.slice(0, newline), pair.slice(newline + 1)] as const);
      });
    const sparse = pairs.findLast(([key]) => key === "core.sparsecheckout")?.[1];
    if (sparse !== undefined && !GIT_FALSE.has(sparse.toLowerCase())) return null;
    const attributesFile = pairs
      .findLast(([key]) => key === "core.attributesfile")?.[1]
      ?.replace(/^~(?=$|\/)/, homeDirectory);
    // Git reads a relative path from each checkout, which differs between the cache and the worktree.
    if (attributesFile !== undefined && !path.isAbsolute(attributesFile)) return null;
    const attributePaths = [
      ...(yield* systemAttributePaths),
      path.join(commonDir, "info", "attributes"),
      attributesFile ??
        path.join(
          environment.XDG_CONFIG_HOME || path.join(homeDirectory, ".config"),
          "git",
          "attributes",
        ),
    ];
    const attributes = yield* Effect.forEach(attributePaths, (file) =>
      fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
    );
    const hash = NodeCrypto.createHash("sha256").update(config);
    for (const contents of attributes) hash.update("\0").update(contents);
    return hash.digest("hex").slice(0, 16);
  });

  const listEntries = Effect.fn("WorktreeCheckoutCache.listEntries")(function* (bucket: string) {
    const names = yield* fileSystem.readDirectory(bucket).pipe(Effect.orElseSucceed(() => []));
    const entries = yield* Effect.forEach(
      names.flatMap((name) => {
        const match = ENTRY_NAME.exec(name);
        return match ? [{ name, tree: match[1]!, fingerprint: match[2]! }] : [];
      }),
      ({ name, tree, fingerprint: entryFingerprint }) => {
        const directory = path.join(bucket, name);
        return fileSystem.stat(directory).pipe(
          Effect.map((info): CacheEntry => ({
            directory,
            tree,
            fingerprint: entryFingerprint,
            mtimeMs: Option.match(info.mtime, {
              onNone: () => 0,
              onSome: (date) => date.getTime(),
            }),
          })),
          Effect.option,
        );
      },
      { concurrency: 8 },
    );
    return entries
      .flatMap((entry) => (entry._tag === "Some" ? [entry.value] : []))
      .toSorted((left, right) => right.mtimeMs - left.mtimeMs);
  });

  const touch = (target: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.tryPromise({
          try: () => NodeFSP.utimes(target, now / 1000, now / 1000),
          catch: (cause) =>
            new WorktreeCheckoutCacheError({ detail: `could not touch ${target}: ${cause}` }),
        }),
      ),
      Effect.ignore,
    );

  // Untraced: one stat per tracked file, already covered by the caller's span.
  const statEntries = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
    return yield* Effect.tryPromise({
      try: async () => {
        const stats: Array<IndexEntryStat | undefined> = [];
        for (let start = 0; start < paths.length; start += STAT_BATCH) {
          // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one stat per tracked file; a fiber each is too slow here
          const batch = await Promise.all(
            paths.slice(start, start + STAT_BATCH).map((entryPath) =>
              NodeFSP.lstat(`${root}/${entryPath}`, { bigint: true }).then(
                indexEntryStat,
                (error) => {
                  if (error?.code === "ENOENT") return undefined;
                  throw error;
                },
              ),
            ),
          );
          stats.push(...batch);
        }
        return stats;
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat ${root}: ${cause}` }),
    });
  });

  /**
   * The index at `source` with stat data from the files under `root`, and what it read. Null when
   * the index or the files cannot be trusted.
   */
  const restate = Effect.fn("WorktreeCheckoutCache.restate")(function* (input: {
    readonly source: string;
    readonly root: string;
    readonly verify: boolean;
  }) {
    const parsed = parseIndex(yield* fileSystem.readFile(input.source));
    if (parsed === null) return null;
    const paths = parsed.entries.map((entry) => entry.path);
    const stats = yield* statEntries(input.root, paths);
    const index = restatIndex(parsed, stats, { verify: input.verify });
    return index === null ? null : { index, paths, stats };
  });

  const writeIndex = (
    target: string,
    index: Uint8Array,
    options?: { readonly overwrite?: boolean },
  ) => {
    const temporary = `${target}.t3-${NodeCrypto.randomUUID()}`;
    if (options?.overwrite) {
      return Effect.uninterruptible(
        fileSystem.writeFile(temporary, index).pipe(
          Effect.andThen(fileSystem.rename(temporary, target)),
          Effect.onError(() => fileSystem.remove(temporary).pipe(Effect.ignore)),
        ),
      );
    }
    return Effect.uninterruptible(
      fileSystem.writeFile(temporary, index).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              const locked = await NodeFSP.lstat(`${target}.lock`).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                  if (error.code === "ENOENT") return false;
                  throw error;
                },
              );
              if (locked) {
                throw new Error(`index lock exists at ${target}.lock`);
              }
              await NodeFSP.link(temporary, target);
            },
            catch: (cause) =>
              new WorktreeCheckoutCacheError({
                detail: `could not publish index ${target}: ${cause}`,
              }),
          }),
        ),
        Effect.ensuring(fileSystem.remove(temporary).pipe(Effect.ignore)),
      ),
    );
  };

  // Untraced: one stat per folder, already covered by the caller's span.
  const directoryTimes = Effect.fnUntraced(function* (
    root: string,
    directories: ReadonlyArray<string>,
  ) {
    return yield* Effect.tryPromise({
      try: () =>
        // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one stat per tracked file; a fiber each is too slow here
        Promise.all(
          directories.map((directory) =>
            NodeFSP.lstat(directory === "" ? root : `${root}/${directory}`, { bigint: true }).then(
              (stat) => String(stat.mtimeNs),
              () => "missing",
            ),
          ),
        ),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat folders in ${root}: ${cause}` }),
    });
  });

  // Adding or removing a file changes its folder's mtime, so this catches files the index lacks.
  const recordDirectories = Effect.fn("WorktreeCheckoutCache.recordDirectories")(function* (
    entryDirectory: string,
    recorded: {
      readonly paths: ReadonlyArray<string>;
      readonly stats: ReadonlyArray<IndexEntryStat | undefined>;
    },
  ) {
    const directories = parentDirectories(recorded.paths);
    for (const [index, entryPath] of recorded.paths.entries()) {
      if (recorded.stats[index]?.kind === "directory") directories.add(entryPath);
    }
    // Folders whose names differ only in case share one spelling on disk, which depends on history.
    const folded = new Set([...directories].map((directory) => foldCase(directory)));
    if (folded.size !== directories.size) {
      return yield* new WorktreeCheckoutCacheError({ detail: "folder names differ only in case" });
    }
    const list = [...directories];
    // Backdated, so any later change moves the time even on a filesystem with a coarse clock.
    const root = path.join(entryDirectory, "files");
    yield* Effect.tryPromise({
      try: () =>
        // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- one stat per tracked file; a fiber each is too slow here
        Promise.all(
          list.map((directory) =>
            NodeFSP.utimes(directory === "" ? root : `${root}/${directory}`, 1_000_000, 1_000_000),
          ),
        ),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not backdate cached folders: ${cause}` }),
    });
    const times = yield* directoryTimes(root, list);
    yield* fileSystem.writeFileString(
      path.join(entryDirectory, "directories"),
      list.map((directory, index) => `${times[index]}\0${directory}\0`).join(""),
    );
  });

  const directoriesUnchanged = Effect.fn("WorktreeCheckoutCache.directoriesUnchanged")(
    function* (entry: CacheEntry) {
      const recorded = (yield* fileSystem.readFileString(path.join(entry.directory, "directories")))
        .split("\0")
        .slice(0, -1);
      const times = recorded.filter((_, index) => index % 2 === 0);
      const directories = recorded.filter((_, index) => index % 2 === 1);
      const current = yield* directoryTimes(path.join(entry.directory, "files"), directories);
      return directories.length > 0 && current.every((time, index) => time === times[index]);
    },
    (effect) => Effect.orElseSucceed(effect, () => false),
  );

  const changedPaths = Effect.fn("WorktreeCheckoutCache.changedPaths")(function* (
    cwd: string,
    from: string,
    to: string,
  ) {
    const stdout = yield* git("changes", cwd, [
      "diff-tree",
      "-r",
      "-z",
      "--name-status",
      "--no-renames",
      from,
      to,
    ]);
    if (stdout === null) return null;
    const fields = stdout.split("\0");
    const added: Array<string> = [];
    const deleted: Array<string> = [];
    // Added or changed: what `read-tree -m -u` writes itself.
    const written: Array<string> = [];
    let count = 0;
    let attributes = false;
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [status, file] = [fields[index]!, fields[index + 1]!];
      count++;
      // `read-tree -m -u` leaves unchanged files alone, even when their attributes changed.
      if (file === ".gitattributes" || file.endsWith("/.gitattributes")) attributes = true;
      if (status === "A") added.push(file);
      if (status === "D") deleted.push(file);
      else written.push(file);
    }
    return { count, attributes, added, deleted, written };
  });

  // A smudge filter's output can depend on the environment and the network, as with Git LFS.
  const usesFilter = Effect.fn("WorktreeCheckoutCache.usesFilter")(function* (
    cwd: string,
    bucket: string,
    tree: string,
  ) {
    // An index of the tree lets `check-attr` read its `.gitattributes` on any Git version.
    const index = path.join(bucket, `.attributes-${NodeCrypto.randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    const run = (args: ReadonlyArray<string>, stdin?: string) =>
      execute({
        operation: "WorktreeCheckoutCache.git.filters",
        cwd,
        args,
        env,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_LIST_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      }).pipe(Effect.map(completeStdout));
    return yield* Effect.gen(function* () {
      if ((yield* run([...CACHE_INDEX_CONFIG, "read-tree", tree])) === null) return true;
      const files = yield* run(["ls-files", "-z"]);
      if (files === null) return true;
      const output = yield* run(["check-attr", "--cached", "--all", "-z", "--stdin"], files);
      return output === null || namesFilter(output);
    }).pipe(
      Effect.orElseSucceed(() => true),
      Effect.ensuring(fileSystem.remove(index).pipe(Effect.ignore)),
    );
  });

  // Attributes come from the cloned `.gitattributes` files, which the move leaves unchanged.
  const writesWithFilter = Effect.fn("WorktreeCheckoutCache.writesWithFilter")(function* (
    cwd: string,
    files: ReadonlyArray<string>,
    workTree?: string,
  ) {
    if (files.length === 0) return false;
    const output = yield* execute({
      operation: "WorktreeCheckoutCache.git.filters",
      cwd,
      args: [
        ...(workTree === undefined ? [] : [`--work-tree=${workTree}`]),
        "check-attr",
        "--all",
        "-z",
        "--stdin",
      ],
      stdin: files.map((file) => `${file}\0`).join(""),
      allowNonZeroExit: true,
      maxOutputBytes: MAX_LIST_BYTES,
    }).pipe(
      Effect.map(completeStdout),
      Effect.orElseSucceed(() => null),
    );
    return output === null || namesFilter(output);
  });

  // Renamed first so nothing clones a half-deleted checkout; deleting a large one takes seconds.
  const discard = Effect.fn("WorktreeCheckoutCache.discard")(
    function* (target: string) {
      const trashed = `${target}.trash-${NodeCrypto.randomUUID()}`;
      yield* fileSystem.rename(target, trashed);
      yield* fileSystem.remove(trashed, { recursive: true });
    },
    // Uninterruptible: deleting is not resumable, and a half-deleted folder must not be left named.
    (effect) => Effect.ignore(Effect.uninterruptible(effect)),
  );

  // Started at once and uninterruptible, so closing the cache's scope waits for the files to go.
  const inBackground = (cleanup: Effect.Effect<void>) =>
    Effect.forkIn(Effect.uninterruptible(cleanup), scope, { startImmediately: true });

  const gitDirOf = Effect.fn("WorktreeCheckoutCache.gitDirOf")(function* (worktreePath: string) {
    const contents = (yield* fileSystem.readFileString(path.join(worktreePath, ".git"))).replace(
      /[\r\n]+$/u,
      "",
    );
    const prefix = "gitdir: ";
    if (!contents.startsWith(prefix) || contents.length === prefix.length) {
      return yield* new WorktreeCheckoutCacheError({
        detail: `${worktreePath} is not a linked worktree`,
      });
    }
    return path.resolve(worktreePath, contents.slice(prefix.length));
  });

  // A cached file changed after Git wrote it; never hand it out again.
  const reject = (entry: CacheEntry) =>
    Effect.logWarning("worktree checkout cache entry changed; discarding it", {
      directory: entry.directory,
    }).pipe(Effect.andThen(discard(entry.directory)), Effect.as(null));

  /** Clones `entry` into its bucket. Null, with the entry discarded, when it no longer matches. */
  const stage = Effect.fn("WorktreeCheckoutCache.stage")(function* (entry: CacheEntry) {
    if (!(yield* directoriesUnchanged(entry))) return yield* reject(entry);
    const directory = path.join(
      path.dirname(entry.directory),
      `.staging-${NodeCrypto.randomUUID()}`,
    );
    const files = path.join(directory, "files");
    return yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(directory);
      // An interrupted clone keeps running in the kernel, so wait for it before deleting anything.
      yield* Effect.uninterruptible(clone(path.join(entry.directory, "files"), files));
      // Checked again: a file added during the clone would otherwise come along unnoticed.
      if (!(yield* directoriesUnchanged(entry))) return yield* reject(entry);
      const restated = yield* restate({
        source: path.join(entry.directory, "index"),
        root: files,
        verify: true,
      });
      return restated === null
        ? yield* reject(entry)
        : ({ entry, directory, files, ...restated } satisfies StagedCheckout);
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? Effect.void : discard(directory),
      ),
    );
  });

  /** The first of `entries` that can move to `tree`, one already at `tree` before the others. */
  const closestEntry = Effect.fn("WorktreeCheckoutCache.closestEntry")(function* (
    cwd: string,
    entries: ReadonlyArray<CacheEntry>,
    tree: string,
  ) {
    const exact = entries.find((entry) => entry.tree === tree);
    if (exact !== undefined) return { entry: exact, changes: null };
    for (const entry of entries) {
      const changes = yield* changedPaths(cwd, entry.tree, tree);
      if (changes !== null && !changes.attributes) return { entry, changes };
    }
    return null;
  });

  /**
   * Starts cloning the cached checkout nearest `refName` in the background, for a caller that is
   * still fetching the commit its worktree starts from. Closing the scope deletes an unused clone.
   */
  const prepare = Effect.fn("WorktreeCheckoutCache.prepare")(function* (
    cwd: string,
    refName: string,
  ) {
    const staged = Effect.gen(function* () {
      if (!(yield* gitSupported)) return null;
      const expected = yield* describe(cwd, refName);
      if (expected === null) return null;
      const entries = yield* listEntries(expected.bucket);
      if (entries.length === 0) return null;
      const cwdFingerprint = yield* fingerprint(cwd, expected.commonDir);
      const compatible = entries.filter((entry) => entry.fingerprint === cwdFingerprint);
      const closest = yield* closestEntry(cwd, compatible, expected.tree);
      return closest === null ? null : yield* stage(closest.entry);
    }).pipe(Effect.orElseSucceed(() => null));
    // Forked into the cache's scope, so a caller that fails or is cancelled never waits for it.
    const fiber = yield* Effect.acquireRelease(Effect.forkIn(staged, scope), (fiber) =>
      Fiber.join(fiber).pipe(
        Effect.flatMap((checkout) =>
          checkout === null ? Effect.void : discard(checkout.directory),
        ),
        inBackground,
      ),
    );
    return Fiber.join(fiber) satisfies PreparedCheckout;
  });

  const hasCaseCollision = (
    populated: {
      readonly paths: ReadonlyArray<string>;
      readonly stats: ReadonlyArray<IndexEntryStat | undefined>;
    },
    changes: {
      readonly added: ReadonlyArray<string>;
      readonly deleted: ReadonlyArray<string>;
    },
  ) => {
    if (changes.added.length === 0) return false;
    // On a case-insensitive volume an added path can land on a file the cached tree kept.
    const deleted = new Set(changes.deleted);
    const kept = populated.paths.filter((file) => !deleted.has(file));
    const names = new Set(kept.map((file) => foldCase(file)));
    // A new folder whose name differs only in case would keep the cached spelling.
    const keptFolders = parentDirectories(kept);
    for (const [index, file] of populated.paths.entries()) {
      if (populated.stats[index]?.kind === "directory" && !deleted.has(file)) keptFolders.add(file);
    }
    const spellings = new Map(
      [...keptFolders].map((directory) => [foldCase(directory), directory]),
    );
    for (const file of changes.added) {
      if (names.has(foldCase(file))) return true;
      names.add(foldCase(file));
      for (const directory of parentDirectories([file])) {
        const existing = spellings.get(foldCase(directory));
        if (existing !== undefined && existing !== directory) return true;
        spellings.set(foldCase(directory), directory);
      }
    }
    return false;
  };

  const isOutsideWorktree = (relative: string) =>
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);

  const hasIndexHook = Effect.fn("WorktreeCheckoutCache.hasIndexHook")(function* (
    worktreePath: string,
    stagedRoot: string,
    hookPath: string,
  ) {
    if (yield* fileSystem.exists(hookPath)) return true;
    const relative = path.relative(worktreePath, hookPath);
    if (isOutsideWorktree(relative)) {
      return false;
    }
    const stagedHook = path.join(stagedRoot, relative);
    if (yield* fileSystem.exists(stagedHook)) return true;
    const parts = relative.split(path.sep).filter(Boolean);
    return yield* Effect.tryPromise({
      try: async () => {
        let cursor = stagedRoot;
        for (let index = 0; index < parts.length; index++) {
          cursor = path.join(cursor, parts[index]!);
          const stat = await NodeFSP.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          });
          if (stat === null) return false;
          // A symlink inside the staged tree could resolve once moved into worktreePath.
          if (stat.isSymbolicLink() || index === parts.length - 1) return true;
        }
        return false;
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({
          detail: `could not inspect staged hook ${stagedHook}: ${cause}`,
        }),
    });
  });

  const lstatEntry = (target: string) =>
    Effect.tryPromise({
      try: () =>
        NodeFSP.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat ${target}: ${cause}` }),
    });

  const capturePlacedSnapshot = (
    target: string,
    source: string,
  ): Effect.Effect<PlacedSnapshot, WorktreeCheckoutCacheError> =>
    Effect.tryPromise({
      try: async () => {
        const visit = async (
          currentTarget: string,
          currentSource: string,
        ): Promise<PlacedSnapshot> => {
          const stat = await NodeFSP.lstat(currentTarget, { bigint: true });
          const sourceStat = await NodeFSP.lstat(currentSource, { bigint: true });
          const stamp = entryStatStamp(stat);
          if (stat.isFile()) {
            if (
              !sourceStat.isFile() ||
              stat.size !== sourceStat.size ||
              stat.mtimeNs !== sourceStat.mtimeNs ||
              (stat.mode & 0o777n) !== (sourceStat.mode & 0o777n)
            ) {
              throw new Error(`cloned file diverged from source at ${currentTarget}`);
            }
            return { kind: "file", stamp };
          }
          if (stat.isSymbolicLink()) {
            if (!sourceStat.isSymbolicLink()) {
              throw new Error(`cloned symlink diverged from source at ${currentTarget}`);
            }
            const linkTarget = await NodeFSP.readlink(currentTarget);
            const sourceLinkTarget = await NodeFSP.readlink(currentSource);
            if (linkTarget !== sourceLinkTarget) {
              throw new Error(`cloned symlink target diverged from source at ${currentTarget}`);
            }
            return { kind: "symlink", stamp, linkTarget };
          }
          if (stat.isDirectory()) {
            if (!sourceStat.isDirectory() || (stat.mode & 0o777n) !== (sourceStat.mode & 0o777n)) {
              throw new Error(`cloned directory diverged from source at ${currentTarget}`);
            }
            const sourceNames = new Set(await NodeFSP.readdir(currentSource));
            const childNames = await NodeFSP.readdir(currentTarget);
            if (
              childNames.length !== sourceNames.size ||
              !childNames.every((childName) => sourceNames.has(childName))
            ) {
              throw new Error(`cloned directory children diverged from source at ${currentTarget}`);
            }
            const children = new Map<string, PlacedSnapshot>();
            for (const childName of childNames) {
              children.set(
                childName,
                await visit(
                  path.join(currentTarget, childName),
                  path.join(currentSource, childName),
                ),
              );
            }
            return { kind: "directory", stamp, children };
          }
          throw new Error(`unexpected filesystem entry type at ${currentTarget}`);
        };
        return await visit(target, source);
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({
          detail: `could not snapshot placed entry ${target}: ${cause}`,
        }),
    });

  const verifyPlacedSnapshot = (
    target: string,
    expected: PlacedSnapshot,
  ): Effect.Effect<boolean, WorktreeCheckoutCacheError> =>
    Effect.tryPromise({
      try: async () => {
        const visit = async (current: string, snapshot: PlacedSnapshot): Promise<boolean> => {
          const stat = await NodeFSP.lstat(current, { bigint: true }).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
              throw error;
            },
          );
          if (stat === null) return false;
          const stamp = entryStatStamp(stat);
          if (snapshot.kind === "file") {
            return stat.isFile() && statStampsEqual(stamp, snapshot.stamp);
          }
          if (snapshot.kind === "symlink") {
            if (!stat.isSymbolicLink() || !statStampsEqual(stamp, snapshot.stamp)) {
              return false;
            }
            const linkTarget = await NodeFSP.readlink(current);
            return linkTarget === snapshot.linkTarget;
          }
          if (!stat.isDirectory() || !statStampsEqual(stamp, snapshot.stamp)) {
            return false;
          }
          const childNames = await NodeFSP.readdir(current);
          if (childNames.length !== snapshot.children.size) return false;
          for (const childName of childNames) {
            const expectedChild = snapshot.children.get(childName);
            if (expectedChild === undefined) return false;
            if (!(await visit(path.join(current, childName), expectedChild))) return false;
          }
          return true;
        };
        return await visit(target, expected);
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({
          detail: `could not verify placed entry ${target}: ${cause}`,
        }),
    });

  const verifyPartialInFlight = (entry: {
    readonly source: string;
    readonly target: string;
  }): Effect.Effect<"absent" | "present" | "invalid", WorktreeCheckoutCacheError> =>
    Effect.tryPromise({
      try: async () => {
        const readLstat = (file: string) =>
          NodeFSP.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          });
        const targetStat = await readLstat(entry.target);
        if (targetStat === null) return "absent";
        const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
        const readExact = async (
          handle: NodeFSP.FileHandle,
          buffer: Uint8Array,
          length: number,
        ): Promise<boolean> => {
          let offset = 0;
          while (offset < length) {
            const { bytesRead } = await handle.read(buffer, offset, length - offset, null);
            if (bytesRead === 0) return false;
            offset += bytesRead;
          }
          return true;
        };
        const isFilePrefix = async (
          currentTarget: string,
          currentSource: string,
          currentStat: NodeFS.BigIntStats,
          sourceStat: NodeFS.BigIntStats,
        ): Promise<boolean> => {
          if (!sourceStat.isFile() || currentStat.size > sourceStat.size) return false;
          const targetHandle = await NodeFSP.open(currentTarget, openFlags).catch(() => null);
          if (targetHandle === null) return false;
          const sourceHandle = await NodeFSP.open(currentSource, openFlags).catch(() => null);
          if (sourceHandle === null) {
            await targetHandle.close().catch(() => {});
            return false;
          }
          try {
            const [targetFstat, sourceFstat] = await Promise.all([
              targetHandle.stat({ bigint: true }),
              sourceHandle.stat({ bigint: true }),
            ]);
            if (
              !targetFstat.isFile() ||
              !sourceFstat.isFile() ||
              targetFstat.dev !== currentStat.dev ||
              targetFstat.ino !== currentStat.ino ||
              targetFstat.size !== currentStat.size ||
              sourceFstat.dev !== sourceStat.dev ||
              sourceFstat.ino !== sourceStat.ino ||
              sourceFstat.size !== sourceStat.size
            ) {
              return false;
            }
            const chunkBytes = 64 * 1024;
            const targetBuffer = Buffer.allocUnsafe(chunkBytes);
            const sourceBuffer = Buffer.allocUnsafe(chunkBytes);
            let remaining = currentStat.size;
            while (remaining > 0n) {
              const step = Number(remaining < BigInt(chunkBytes) ? remaining : BigInt(chunkBytes));
              if (
                !(await readExact(targetHandle, targetBuffer, step)) ||
                !(await readExact(sourceHandle, sourceBuffer, step))
              ) {
                return false;
              }
              if (!targetBuffer.subarray(0, step).equals(sourceBuffer.subarray(0, step))) {
                return false;
              }
              remaining -= BigInt(step);
            }
            const extra = Buffer.allocUnsafe(1);
            const { bytesRead } = await targetHandle.read(extra, 0, 1, null);
            return bytesRead === 0;
          } finally {
            await Promise.allSettled([targetHandle.close(), sourceHandle.close()]);
          }
        };
        const visit = async (
          currentTarget: string,
          currentSource: string,
          existingTargetStat?: NodeFS.BigIntStats,
        ): Promise<boolean> => {
          const currentStat = existingTargetStat ?? (await readLstat(currentTarget));
          const sourceStat = await readLstat(currentSource);
          if (currentStat === null || sourceStat === null) return false;
          if (currentStat.isFile()) {
            return await isFilePrefix(currentTarget, currentSource, currentStat, sourceStat);
          }
          if (currentStat.isSymbolicLink()) {
            if (!sourceStat.isSymbolicLink()) return false;
            const targetLink = await NodeFSP.readlink(currentTarget);
            const sourceLink = await NodeFSP.readlink(currentSource);
            return targetLink === sourceLink;
          }
          if (currentStat.isDirectory()) {
            if (!sourceStat.isDirectory()) return false;
            const sourceNames = new Set(await NodeFSP.readdir(currentSource));
            const childNames = await NodeFSP.readdir(currentTarget);
            for (const childName of childNames) {
              if (!sourceNames.has(childName)) return false;
              if (
                !(await visit(
                  path.join(currentTarget, childName),
                  path.join(currentSource, childName),
                ))
              ) {
                return false;
              }
            }
            return true;
          }
          return false;
        };
        return (await visit(entry.target, entry.source, targetStat)) ? "present" : "invalid";
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({
          detail: `could not verify partial entry ${entry.target}: ${cause}`,
        }),
    });

  const hasTreeIndexHook = Effect.fn("WorktreeCheckoutCache.hasTreeIndexHook")(function* (
    worktreePath: string,
    tree: string,
    hookPath: string,
  ) {
    if (yield* fileSystem.exists(hookPath)) return true;
    const relative = path.relative(worktreePath, hookPath);
    if (isOutsideWorktree(relative)) {
      return false;
    }
    const parts = relative.split(path.sep).filter(Boolean);
    const prefixes: Array<string> = [];
    for (let index = 0; index < parts.length; index++) {
      prefixes.push(parts.slice(0, index + 1).join("/"));
    }
    const stdout = yield* git("hookTree", worktreePath, ["ls-tree", "-z", tree, "--", ...prefixes]);
    if (stdout === null) return true;
    const targetPath = prefixes.at(-1);
    for (const record of stdout.split("\0").filter(Boolean)) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const mode = record.slice(0, record.indexOf(" "));
      const entryPath = record.slice(tab + 1);
      if (entryPath === targetPath || mode === "120000") return true;
    }
    return false;
  });

  // Replaces the folder Git registered in one rename, which keeps every file's stat data as
  // staged; renaming the files one by one would change it.
  const place = Effect.fn("WorktreeCheckoutCache.place")(function* (
    staged: StagedCheckout,
    worktreePath: string,
  ) {
    const index = path.join(yield* gitDirOf(worktreePath), "index");
    const gitFile = path.join(worktreePath, ".git");
    const stagedGitFile = path.join(staged.files, ".git");
    yield* fileSystem.rename(gitFile, stagedGitFile).pipe(
      Effect.andThen(
        fileSystem.rename(staged.files, worktreePath).pipe(
          // Git refuses to remove a worktree without its `.git` file, which would strand this one.
          Effect.onError(() => fileSystem.rename(stagedGitFile, gitFile).pipe(Effect.ignore)),
        ),
      ),
      Effect.andThen(writeIndex(index, staged.index)),
      Effect.uninterruptible,
    );
  });

  /**
   * Creates the worktree from the cache. Null means nothing was created and the caller should
   * run `git worktree add`; any partial worktree has been removed again. `wroteFiles` is false
   * when every file is a clone, whose stat data the index already holds.
   */
  const create = Effect.fn("WorktreeCheckoutCache.create")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly refName: string;
    readonly checkoutWorkers: string;
    readonly lockReason?: string | undefined;
    readonly prepared?: PreparedCheckout | undefined;
    readonly managed?: {
      readonly beforeAdd: Effect.Effect<void, GitCommandError>;
      readonly verifyCreated: Effect.Effect<void, GitCommandError>;
      readonly verifyAbsent: Effect.Effect<void, GitCommandError>;
      readonly checkoutEmpty: Effect.Effect<{ readonly commit: string }, GitCommandError>;
      readonly preserve: Effect.Effect<void>;
    };
  }) {
    if (!(yield* gitSupported)) return null;
    const worktreePath = path.resolve(input.cwd, input.worktreePath);
    const requested = yield* describe(input.cwd, input.refName);
    if (requested === null) return null;
    const entries = yield* listEntries(requested.bucket);
    if (entries.length === 0) return null;
    // A clone only works within one volume.
    const parent = path.dirname(worktreePath);
    if (input.managed) yield* input.managed.beforeAdd;
    yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(Effect.ignore);
    const [bucketInfo, parentInfo] = yield* Effect.all([
      fileSystem.stat(requested.bucket),
      fileSystem.stat(parent),
    ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
    if (bucketInfo === null || parentInfo === null || bucketInfo.dev !== parentInfo.dev) {
      return null;
    }

    const populate = Effect.gen(function* () {
      // What Git checked out, which can differ from `requested` when a tag shares the branch name.
      const target = yield* describe(worktreePath, "HEAD");
      if (target === null || (yield* fileSystem.exists(target.indexHook))) return null;
      const worktreeFingerprint = yield* fingerprint(worktreePath, target.commonDir);
      if (worktreeFingerprint === null) return null;
      const compatible = entries.filter((entry) => entry.fingerprint === worktreeFingerprint);
      const managed = input.managed;
      const prepared =
        managed !== undefined || input.prepared === undefined ? null : yield* input.prepared;
      const isPrepared = (entry: CacheEntry) => entry.directory === prepared?.entry.directory;
      const closest = yield* closestEntry(
        worktreePath,
        [...compatible.filter(isPrepared), ...compatible.filter((entry) => !isPrepared(entry))],
        target.tree,
      );
      if (closest === null) return null;
      const { entry: base, changes } = closest;
      if (managed !== undefined) {
        // Managed worktrees track the checkout folder's inode, so entries clone in place.
        // Validate everything we can before touching `worktreePath`, and move back out only
        // verified entries we placed if any later step fails so `managed.checkoutEmpty` sees
        // an untouched empty checkout.
        if (!(yield* directoriesUnchanged(base))) return yield* reject(base);
        const files = path.join(base.directory, "files");
        const baseChecked = yield* restate({
          source: path.join(base.directory, "index"),
          root: files,
          verify: true,
        });
        if (baseChecked === null) return yield* reject(base);
        if (yield* hasIndexHook(worktreePath, files, target.indexHook)) return null;
        if (changes !== null) {
          if (yield* hasTreeIndexHook(worktreePath, target.tree, target.indexHook)) return null;
          if (hasCaseCollision(baseChecked, changes)) return null;
          // A smudge filter run here would see the cached index, not the one Git builds from scratch.
          if (yield* writesWithFilter(worktreePath, changes.written, files)) return null;
        }
        yield* Effect.all([touch(base.directory), touch(requested.bucket)], { discard: true });
        yield* managed.verifyCreated;
        const indexPath = path.join(yield* gitDirOf(worktreePath), "index");
        const existingEntries = yield* fileSystem.readDirectory(worktreePath);
        if (
          existingEntries.length !== 1 ||
          existingEntries[0] !== ".git" ||
          (yield* lstatEntry(indexPath)) !== null ||
          (yield* lstatEntry(`${indexPath}.lock`)) !== null
        ) {
          return yield* new WorktreeCheckoutCacheError({
            detail: `managed worktree ${worktreePath} is not empty`,
          });
        }
        const names = yield* fileSystem.readDirectory(files);
        if (names.includes(".git")) {
          return yield* new WorktreeCheckoutCacheError({
            detail: `cached checkout ${files} unexpectedly contains .git`,
          });
        }

        const placed: Array<{
          readonly name: string;
          readonly target: string;
          readonly snapshot: PlacedSnapshot;
        }> = [];
        let inFlight: {
          readonly name: string;
          readonly source: string;
          readonly target: string;
          eexist: boolean;
        } | null = null;
        let custodyLost = false;
        let ranReadTree = false;

        const cleanupPlaced = Effect.uninterruptible(
          Effect.suspend(() => {
            if (ranReadTree || custodyLost || inFlight?.eexist === true) {
              return managed.preserve;
            }
            const trashDir = path.join(
              requested.bucket,
              `.trash-managed-${NodeCrypto.randomUUID()}`,
            );
            return Effect.gen(function* () {
              yield* managed.verifyCreated;
              const topLevel = yield* fileSystem.readDirectory(worktreePath);
              const placedNames = new Set(placed.map((entry) => entry.name));
              const allowedPartialName = inFlight?.name;
              if (!topLevel.includes(".git")) {
                return yield* new WorktreeCheckoutCacheError({
                  detail: `managed worktree ${worktreePath} lost .git before cleanup`,
                });
              }
              for (const name of topLevel) {
                if (name === ".git" || placedNames.has(name) || name === allowedPartialName) {
                  continue;
                }
                return yield* new WorktreeCheckoutCacheError({
                  detail: `unexpected top-level entry in ${worktreePath}: ${name}`,
                });
              }

              // Verify full custody of every entry before creating trashDir or moving anything.
              let hasPartial = false;
              if (inFlight !== null) {
                const verifiedPartial = yield* verifyPartialInFlight(inFlight);
                if (verifiedPartial === "invalid") {
                  return yield* new WorktreeCheckoutCacheError({
                    detail: `partial entry could not be verified: ${inFlight.target}`,
                  });
                }
                hasPartial = verifiedPartial === "present";
              }
              for (const entry of placed) {
                const verified = yield* verifyPlacedSnapshot(entry.target, entry.snapshot);
                if (!verified) {
                  return yield* new WorktreeCheckoutCacheError({
                    detail: `placed entry changed before cleanup: ${entry.target}`,
                  });
                }
              }

              if (placed.length === 0 && !hasPartial) {
                return;
              }

              yield* fileSystem.makeDirectory(trashDir);
              yield* Effect.gen(function* () {
                if (hasPartial && inFlight !== null) {
                  yield* fileSystem.rename(inFlight.target, path.join(trashDir, "partial"));
                }
                for (const [index, entry] of placed.toReversed().entries()) {
                  yield* fileSystem.rename(entry.target, path.join(trashDir, `placed-${index}`));
                }
              }).pipe(Effect.ensuring(inBackground(discard(trashDir))));
            }).pipe(Effect.catch(() => managed.preserve));
          }),
        );

        return yield* Effect.gen(function* () {
          // The worktree folder already holds Git's `.git` file, so its entries are cloned one by one.
          for (const name of names) {
            const source = path.join(files, name);
            const destination = path.join(worktreePath, name);
            if ((yield* lstatEntry(destination)) !== null) {
              return yield* new WorktreeCheckoutCacheError({
                detail: `destination entry already exists at ${destination}`,
              });
            }
            const currentInFlight = { name, source, target: destination, eexist: false };
            inFlight = currentInFlight;
            yield* clone(source, destination).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (isEexistError(error)) {
                    currentInFlight.eexist = true;
                  }
                }),
              ),
              // Interrupting the wait cannot prove a native clone stopped writing.
              Effect.onInterrupt(() => managed.preserve),
            );
            const snapshot = yield* capturePlacedSnapshot(destination, source).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  custodyLost = true;
                }),
              ),
            );
            inFlight = null;
            placed.push({ name, target: destination, snapshot });
          }
          // Checked again: a file added during the clone would otherwise come along unnoticed.
          if (!(yield* directoriesUnchanged(base))) return yield* reject(base);
          // A tracked hooks folder only exists once the files do; Git would have run this hook.
          if (yield* fileSystem.exists(target.indexHook)) return null;
          yield* managed.verifyCreated;
          const restated = yield* restate({
            source: path.join(base.directory, "index"),
            root: worktreePath,
            verify: true,
          });
          if (restated === null) {
            const baseStillValid =
              (yield* directoriesUnchanged(base)) &&
              (yield* restate({
                source: path.join(base.directory, "index"),
                root: files,
                verify: true,
              }).pipe(Effect.orElseSucceed(() => null))) !== null;
            if (!baseStillValid) return yield* reject(base);
            return null;
          }
          if (changes === null) {
            yield* writeIndex(indexPath, restated.index);
            return { commit: target.commit, wroteFiles: false };
          }
          const stagingIndex = path.join(
            requested.bucket,
            `.managed-index-${NodeCrypto.randomUUID()}`,
          );
          return yield* Effect.gen(function* () {
            yield* writeIndex(stagingIndex, restated.index);
            yield* managed.verifyCreated;
            ranReadTree = true;
            // Hooks off: a hook the move adds runs with Git's checkout environment there, so its
            // presence afterwards means the caller falls back to that checkout.
            const moved = yield* git(
              "update",
              worktreePath,
              [
                "-c",
                `checkout.workers=${input.checkoutWorkers}`,
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "submodule.recurse=false",
                "read-tree",
                "-m",
                "-u",
                base.tree,
                target.tree,
              ],
              { GIT_INDEX_FILE: stagingIndex },
            );
            if (moved === null || (yield* fileSystem.exists(target.indexHook))) return null;
            const finalIndex = yield* fileSystem.readFile(stagingIndex);
            yield* managed.verifyCreated;
            yield* writeIndex(indexPath, finalIndex);
            return { commit: target.commit, wroteFiles: true };
          }).pipe(
            Effect.ensuring(
              Effect.all(
                [
                  fileSystem.remove(stagingIndex).pipe(Effect.ignore),
                  fileSystem.remove(`${stagingIndex}.lock`).pipe(Effect.ignore),
                ],
                { discard: true },
              ),
            ),
          );
        }).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit) && exit.value !== null) return Effect.void;
            if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) return managed.preserve;
            return cleanupPlaced;
          }),
        );
      }

      yield* Effect.all([touch(base.directory), touch(requested.bucket)], { discard: true });
      const staged = isPrepared(base)
        ? prepared
        : yield* Effect.acquireRelease(
            stage(base),
            (own) => (own === null ? Effect.void : inBackground(discard(own.directory))),
            { interruptible: true },
          );
      if (staged === null) return null;
      yield* place(staged, worktreePath);
      // A tracked hooks folder only exists once the files do; Git would have run this hook.
      if (yield* fileSystem.exists(target.indexHook)) return null;
      if (changes === null) return { commit: target.commit, wroteFiles: false };
      if (hasCaseCollision(staged, changes)) return null;
      // A smudge filter run here would see the cached index, not the one Git builds from scratch.
      if (yield* writesWithFilter(worktreePath, changes.written)) return null;
      // Hooks off: a hook the move adds runs with Git's checkout environment there, so its
      // presence afterwards means the caller falls back to that checkout.
      const moved = yield* git("update", worktreePath, [
        "-c",
        `checkout.workers=${input.checkoutWorkers}`,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "submodule.recurse=false",
        "read-tree",
        "-m",
        "-u",
        base.tree,
        target.tree,
      ]);
      if (moved === null || (yield* fileSystem.exists(target.indexHook))) return null;
      return { commit: target.commit, wroteFiles: true };
    }).pipe(Effect.scoped);
    const rollback =
      input.managed?.preserve ??
      (input.lockReason
        ? git("unlockRollback", input.cwd, ["worktree", "unlock", "--", worktreePath])
        : Effect.void
      ).pipe(
        Effect.andThen(
          git("rollback", input.cwd, ["worktree", "remove", "--force", "--", worktreePath]),
        ),
        Effect.flatMap((removed) =>
          removed === null
            ? Effect.logWarning("could not remove a partially created worktree", { worktreePath })
            : Effect.void,
        ),
      );
    // Registration and the rollback that undoes it can't be separated by an interruption.
    const target = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (input.managed) yield* input.managed.beforeAdd;
        const registered = yield* git("register", input.cwd, [
          "worktree",
          "add",
          "--no-checkout",
          ...(input.lockReason ? ["--lock", "--reason", input.lockReason] : []),
          "--",
          worktreePath,
          input.refName,
        ]);
        if (registered === null) {
          if (input.managed) yield* input.managed.verifyAbsent;
          return null;
        }
        if (input.managed) yield* input.managed.verifyCreated;
        const managed = input.managed;
        return yield* restore(populate).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("worktree checkout cache failed", {
              cause,
            }).pipe(Effect.as(null)),
          ),
          Effect.filterOrElse(
            (result) => result !== null,
            () =>
              managed
                ? restore(managed.checkoutEmpty).pipe(
                    Effect.map((result) => ({ ...result, wroteFiles: true })),
                  )
                : Effect.succeed(null),
          ),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value !== null ? Effect.void : rollback,
          ),
        );
      }),
    );
    if (target === null) return null;

    // `git worktree add --no-checkout` skips this hook; a normal add runs it.
    if (input.managed) yield* input.managed.verifyCreated;
    yield* runPostCheckoutHook(execute, { cwd: input.cwd, worktreePath, commit: target.commit });
    return { wroteFiles: target.wroteFiles };
  });

  const removeIfAbandoned = Effect.fn("WorktreeCheckoutCache.removeIfAbandoned")(
    function* (target: string, maxAgeMs: number) {
      const info = yield* fileSystem.stat(target);
      const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      if ((yield* Clock.currentTimeMillis) - modified > maxAgeMs) {
        yield* fileSystem.remove(target, { recursive: true });
      }
    },
    (effect) => Effect.ignore(effect),
  );

  /** Caches the tree checked out in `worktreePath`, unless a cached checkout is already close to it. */
  const build = Effect.fn("WorktreeCheckoutCache.build")(function* (
    worktreePath: string,
    // From before the worktree was checked out, so a `clear` during the checkout also counts.
    generationAtStart: number,
    checkoutWorkers: string,
  ) {
    if (!(yield* gitSupported)) return;
    const target = yield* describe(worktreePath, "HEAD");
    if (target === null) return;
    const entryFingerprint = yield* fingerprint(worktreePath, target.commonDir);
    if (entryFingerprint === null) return;
    const entryName = `${target.tree}-${entryFingerprint}`;
    yield* fileSystem.makeDirectory(target.bucket, { recursive: true });
    const entries = yield* listEntries(target.bucket);
    const compatible = entries.filter((entry) => entry.fingerprint === entryFingerprint);
    if (compatible.some((entry) => entry.tree === target.tree)) return;
    // Skip when a cached checkout is close enough to move forward cheaply.
    let base: CacheEntry | undefined;
    for (const entry of compatible) {
      const changes = yield* changedPaths(worktreePath, entry.tree, target.tree);
      if (changes === null || changes.attributes) continue;
      if (changes.count < REBUILD_AFTER_CHANGED_FILES) return;
      base ??= entry;
    }
    if (yield* usesFilter(worktreePath, target.bucket, target.tree)) return;

    for (const name of yield* fileSystem.readDirectory(target.bucket)) {
      if (!ENTRY_NAME.test(name)) {
        const leftover = path.join(target.bucket, name);
        yield* removeIfAbandoned(
          leftover,
          name.includes(".trash-") ? ABANDONED_TRASH_MS : ABANDONED_STAGING_MS,
        );
      }
    }
    const staging = path.join(target.bucket, `.staging-${NodeCrypto.randomUUID()}`);
    const stagingFiles = path.join(staging, "files");
    const stagingIndex = path.join(staging, "index");
    yield* fileSystem.makeDirectory(staging);
    const withIndex = (args: ReadonlyArray<string>) =>
      git(
        "build",
        worktreePath,
        [
          ...CACHE_INDEX_CONFIG,
          "-c",
          `checkout.workers=${checkoutWorkers}`,
          `--work-tree=${stagingFiles}`,
          ...args,
        ],
        {
          GIT_INDEX_FILE: stagingIndex,
        },
      );

    yield* Effect.gen(function* () {
      let built = false;
      if (base !== undefined && (yield* directoriesUnchanged(base))) {
        const from = base;
        built = yield* Effect.gen(function* () {
          yield* Effect.uninterruptible(clone(path.join(from.directory, "files"), stagingFiles));
          if (!(yield* directoriesUnchanged(from))) return false;
          const restated = yield* restate({
            source: path.join(from.directory, "index"),
            root: stagingFiles,
            verify: true,
          });
          if (restated === null) return false;
          yield* writeIndex(stagingIndex, restated.index);
          return (yield* withIndex(["read-tree", "-m", "-u", from.tree, target.tree])) !== null;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!built) {
          yield* fileSystem.remove(stagingFiles, { recursive: true }).pipe(Effect.ignore);
          yield* fileSystem.remove(stagingIndex).pipe(Effect.ignore);
        }
      }
      if (!built) {
        yield* fileSystem.makeDirectory(stagingFiles);
        if ((yield* withIndex(["read-tree", "--reset", "-u", target.tree])) === null) {
          return yield* new WorktreeCheckoutCacheError({ detail: "git read-tree failed" });
        }
      }
      // Record the files' own stat data; Git leaves racily written entries for a later re-read.
      const recorded = yield* restate({
        source: stagingIndex,
        root: stagingFiles,
        verify: false,
      });
      if (recorded === null) {
        return yield* new WorktreeCheckoutCacheError({
          detail: "the cache index has an unsupported format or colliding paths",
        });
      }
      yield* writeIndex(stagingIndex, recorded.index, { overwrite: true });
      yield* recordDirectories(staging, recorded);
      if (generation !== generationAtStart) {
        return yield* new WorktreeCheckoutCacheError({ detail: "the cache was cleared" });
      }
      yield* Effect.uninterruptible(
        fileSystem.rename(staging, path.join(target.bucket, entryName)),
      );
    }).pipe(Effect.onError(() => discard(staging)));

    yield* touch(target.bucket);
    yield* Effect.forEach(
      (yield* listEntries(target.bucket)).slice(KEEP_PER_REPOSITORY),
      (entry) => discard(entry.directory),
      { discard: true },
    );
    const now = yield* Clock.currentTimeMillis;
    for (const name of yield* fileSystem.readDirectory(cacheDir)) {
      const bucket = path.join(cacheDir, name);
      if (bucket === target.bucket) continue;
      if (name.includes(".trash-")) {
        yield* removeIfAbandoned(bucket, ABANDONED_TRASH_MS);
        continue;
      }
      const info = yield* fileSystem.stat(bucket).pipe(Effect.option);
      const used = info.pipe(
        Option.flatMap((value) => value.mtime),
        Option.map((date) => date.getTime()),
      );
      if (Option.isSome(used) && now - used.value > UNUSED_REPOSITORY_MS) {
        yield* discard(bucket);
      }
    }
  });

  /** Caches the worktree's checkout in the background, so the next worktree can clone it. */
  const schedule = (worktreePath: string, generationAtStart: number, checkoutWorkers: string) =>
    Effect.suspend(() => {
      if (pendingBuilds.has(worktreePath)) return Effect.void;
      pendingBuilds.add(worktreePath);
      return build(worktreePath, generationAtStart, checkoutWorkers).pipe(
        builds.withPermits(1),
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => pendingBuilds.delete(worktreePath))),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  /** Deletes every cached checkout in the background; builds already running are dropped. */
  const clear = Effect.suspend(() => {
    generation++;
    return fileSystem.exists(cacheDir);
  }).pipe(
    Effect.flatMap((exists) =>
      exists
        ? discard(cacheDir).pipe(builds.withPermits(1), Effect.forkIn(scope), Effect.asVoid)
        : Effect.void,
    ),
    Effect.ignore,
  );

  /** Pass to `schedule` from before a checkout starts. */
  const currentGeneration = Effect.sync(() => generation);

  return { prepare, create, build, schedule, clear, currentGeneration };
});
