// oxlint-disable effecttsgo/node-builtin-import -- Directory replacement checks require bigint device and inode observations.
import * as NodeFSP from "node:fs/promises";
import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import type {
  ExecuteGitResult,
  GitVcsDriver,
  LegacyWorktreePreparationHooks,
} from "../../vcs/GitVcsDriver.ts";

const inspect = (target: string) =>
  NodeFSP.lstat(target, { bigint: true }).catch((cause: unknown) => {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
      return null;
    throw cause;
  });

// Only the configured root may contain aliases. Git creates missing directories itself.
export const allocateManagedWorktree = Effect.fn("GitVcsDriver.allocateManagedWorktree")(function* (
  cwd: string,
  configured: string,
  project: string,
  folder: string,
  path: Path.Path,
  commonDir: string | null,
  readCommonDir: Effect.Effect<string | null, GitCommandError>,
) {
  const failure = (cause: unknown) =>
    new GitCommandError({
      operation: "GitVcsDriver.createWorktree.destination",
      command: "git worktree add",
      cwd,
      detail: `Cannot verify the managed worktree destination under "${configured}".`,
      cause,
    });
  const probe = <A>(check: () => Promise<A>) => Effect.tryPromise({ try: check, catch: failure });
  if (commonDir === null) return yield* failure("Missing physical Git common directory");
  const physicalCwd = yield* probe(() => NodeFSP.realpath(cwd));
  // The old common directory may still exist after cwd or its .git link is redirected.
  const checkRepository = readCommonDir.pipe(
    Effect.filterOrFail(
      (current) => current === commonDir,
      () => failure("Git repository changed"),
    ),
    Effect.asVoid,
  );
  const child = (parent: string, name: string) => {
    const target = path.join(parent, name);
    if (path.dirname(target) !== parent || path.basename(target) !== name)
      throw new Error("Invalid managed worktree folder");
    return target;
  };
  const { ancestor, physical, parents, base } = yield* probe(async () => {
    if (!path.isAbsolute(configured)) throw new Error("Invalid worktree root");
    let ancestor = configured;
    const missing: string[] = [];
    // lstat sees a dangling link. Its failed realpath must never become a missing suffix.
    while ((await inspect(ancestor)) === null) {
      const next = path.dirname(ancestor);
      if (next === ancestor) throw new Error("No existing worktree ancestor");
      missing.push(path.basename(ancestor));
      ancestor = next;
    }
    const physical = await NodeFSP.realpath(ancestor);
    const parents = [physical];
    let root = physical;
    for (const name of missing.reverse()) {
      root = child(root, name);
      parents.push(root);
    }
    if (path.dirname(root) === root)
      throw new Error("Worktree location resolves to a filesystem root");
    const parent = child(root, project);
    parents.push(parent);
    return { ancestor, physical, parents, base: child(parent, folder) };
  });
  const identities = new Map<string, string>();
  const directory = async (target: string, required: boolean) => {
    const stat = await inspect(target);
    const previous = identities.get(target);
    if (!stat && !required && previous === undefined) return;
    if (!stat?.isDirectory() || stat.ino === 0n || (await NodeFSP.realpath(target)) !== target)
      throw new Error("Missing or redirected managed worktree directory");
    const identity = `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`;
    if (previous !== undefined && identity !== previous)
      throw new Error("Replaced managed worktree directory");
    identities.set(target, identity);
  };
  const checkParents = async (created: boolean) => {
    if ((await NodeFSP.realpath(cwd)) !== physicalCwd) throw new Error("Project location changed");
    await directory(physicalCwd, true);
    await directory(commonDir, true);
    if ((await NodeFSP.realpath(ancestor)) !== physical)
      throw new Error("Worktree location changed");
    for (const parent of parents) await directory(parent, created || parent === physical);
  };
  const worktreePath = yield* probe(async () => {
    await checkParents(false);
    // Ordinary leftovers keep their names and contents. Never follow a redirected slot.
    for (let suffix = 1; ; suffix++) {
      const target = suffix === 1 ? base : `${base}-${suffix}`;
      const existing = await inspect(target);
      if (!existing) return target;
      if (existing.isSymbolicLink()) throw new Error("Redirected managed worktree slot");
    }
  });
  const beforeAdd = checkRepository.pipe(
    Effect.andThen(
      probe(async () => {
        await checkParents(false);
        if (await inspect(worktreePath)) throw new Error("Worktree destination is now occupied");
      }),
    ),
  );
  // Both links may be relative. A sibling checkout's .git also names an admin directory in
  // this repository, so check the registration's return path before trusting the checkout.
  const readPointer = async (base: string, name: string, prefix = "") => {
    const file = path.join(base, name);
    const stat = await inspect(file);
    if (!stat?.isFile() || stat.size > 65536n) throw new Error("Unsafe worktree link");
    const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(await NodeFSP.readFile(file))
      .replace(/\r?\n$/, "");
    if (!line.startsWith(prefix) || line === prefix || /[\0\r\n]/.test(line))
      throw new Error("Invalid worktree link");
    const pointer = line.slice(prefix.length);
    const resolved = path.resolve(base, pointer);
    // Resolving ".." lexically can hide a redirect through a symlink.
    const physical = await NodeFSP.realpath(
      path.isAbsolute(pointer) ? pointer : `${base}${path.sep}${pointer}`,
    );
    if (physical !== resolved) throw new Error("Redirected worktree link");
    return resolved;
  };
  const registrations = path.join(commonDir, "worktrees");
  let verifiedAdmin: string | undefined;
  const afterAdd = checkRepository.pipe(
    Effect.andThen(
      probe(async () => {
        await checkParents(true);
        await directory(worktreePath, true);
        const admin = await readPointer(worktreePath, ".git", "gitdir: ");
        if (path.dirname(admin) !== registrations || (verifiedAdmin && admin !== verifiedAdmin))
          throw new Error("Foreign or replaced worktree registration");
        await directory(admin, true);
        if (
          (await readPointer(admin, "commondir")) !== commonDir ||
          (await readPointer(admin, "gitdir")) !== path.join(worktreePath, ".git")
        )
          throw new Error("Mismatched worktree registration");
        verifiedAdmin = admin;
        return admin;
      }),
    ),
  );
  // A successful Git exit alone does not transfer custody. Keep the registration, its lock
  // and the branch for reconciliation if we cannot prove what Git created.
  const registration = (
    list: Effect.Effect<ExecuteGitResult, GitCommandError>,
    branch: string | null | undefined,
    lockReason: string | undefined,
    execute: GitVcsDriver["Service"]["execute"],
    removeCleanCheckout: Effect.Effect<void, GitCommandError>,
  ) => {
    const target = `worktree ${path.sep === "\\" ? worktreePath.replaceAll("\\", "/") : worktreePath}`;
    let expectedBranch = branch && `branch refs/heads/${branch}`;
    const lock = lockReason && `locked ${lockReason}`;
    let lockIdentity: string | undefined;
    let released = false;
    let state: "pending" | "absent" | "verified" | "uncertain" = "pending";
    const preserve = Effect.sync(() => {
      state = "uncertain";
    });
    const checkLock = (admin: string) =>
      probe(async () => {
        const file = path.join(admin, "locked");
        const stat = await inspect(file);
        if (!lockReason || released) {
          if (stat) throw new Error("Unexpected worktree lock");
          return;
        }
        if (
          !stat?.isFile() ||
          stat.ino === 0n ||
          stat.size > 65536n ||
          (await NodeFSP.readFile(file, "utf8")).replace(/\r?\n$/, "") !== lockReason
        )
          throw new Error("Lost creation lock");
        const identity = `${stat.dev}/${stat.ino}/${stat.birthtimeNs}/${stat.ctimeNs}`;
        if (lockIdentity && identity !== lockIdentity) throw new Error("Replaced creation lock");
        lockIdentity = identity;
      });
    const verify = Effect.fn("GitVcsDriver.verifyManagedWorktree")(
      function* (expect: "created" | "absent" | "failed") {
        // An outer finalizer must never regain custody after an inner check failed.
        if (state === "uncertain") return yield* failure("Worktree ownership was lost");
        const { stdout, stdoutTruncated, exitCode } = yield* list;
        if (exitCode !== 0 || stdoutTruncated || !stdout.startsWith("worktree "))
          return yield* failure("Incomplete worktree list");
        // A move followed by git worktree repair leaves the lock and branch at a different
        // path. The old directory being absent is insufficient even on a failed add.
        const matches = stdout
          .split("\0\0")
          .map((record) => record.split("\0"))
          .filter(
            (fields) =>
              fields[0] === target ||
              (lock && fields.includes(lock)) ||
              (expectedBranch && expectedBranch !== "detached" && fields.includes(expectedBranch)),
          );
        if (matches.length === 0 && expect !== "created") {
          if (verifiedAdmin && expect === "failed")
            return yield* failure("Lost worktree registration");
          yield* beforeAdd;
          if (verifiedAdmin) {
            const admin = verifiedAdmin;
            if (yield* probe(() => inspect(admin)))
              return yield* failure("Registration still present");
            identities.delete(admin);
            identities.delete(worktreePath);
            verifiedAdmin = undefined;
            lockIdentity = undefined;
            released = false;
          }
          state = "absent";
          return;
        }
        const fields = matches[0] ?? [];
        const actualBranch = fields.find((field) => field.startsWith("branch ")) ?? "detached";
        const actualLock = fields.find(
          (field) => field === "locked" || field.startsWith("locked "),
        );
        if (
          expect === "absent" ||
          matches.length !== 1 ||
          fields[0] !== target ||
          actualLock !== (released ? undefined : lock) ||
          (expectedBranch && actualBranch !== expectedBranch) ||
          !fields.includes(actualBranch) ||
          fields.some((field) => field === "prunable" || field.startsWith("prunable "))
        )
          return yield* failure("Missing or ambiguous worktree registration");
        yield* checkLock(yield* afterAdd);
        expectedBranch = actualBranch;
        state = "verified";
      },
      Effect.mapError((cause) => {
        state = "uncertain";
        return new GitCommandError({
          operation: "GitVcsDriver.createWorktree.registration",
          command: "git worktree list",
          cwd,
          detail: `Git added a worktree but its identity at "${worktreePath}" could not be verified. Check the registration before retrying.`,
          cause,
        });
      }),
      Effect.uninterruptible,
    );
    const verifyCreated = verify("created");
    const verifyAbsent = verify("absent");
    const checkFailedAdd = Effect.suspend(() =>
      state === "uncertain" ? Effect.void : verify("failed"),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Could not verify a failed worktree add. Preserving its registration and branch.",
          { worktreePath, cause },
        ),
      ),
    );
    // Pin cleanup to the repository we opened, including across waits for Git permits.
    const run = (operation: string, args: string[], writesSharedConfig = false) =>
      execute({
        operation: `GitVcsDriver.createWorktree.${operation}`,
        cwd: physicalCwd,
        args: ["--git-dir", commonDir, ...args],
        writesSharedConfig,
      }).pipe(Effect.asVoid);
    const unlock = run("unlock", ["worktree", "unlock", "--", worktreePath]).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          released = true;
        }),
      ),
    );
    const release = Effect.suspend(() =>
      state !== "verified" || released || !lockReason
        ? Effect.void
        : verifyCreated.pipe(Effect.andThen(unlock)),
    );
    // A failed clone may have written part of a directory, or found somebody else's files.
    // Only Git's original, empty --no-checkout shell can be proved safe to discard.
    const emptyCheckout = probe(async () => {
      const entries = await NodeFSP.readdir(worktreePath);
      if (
        entries.length !== 1 ||
        entries[0] !== ".git" ||
        !verifiedAdmin ||
        (await inspect(path.join(verifiedAdmin, "index"))) ||
        (await inspect(path.join(verifiedAdmin, "index.lock")))
      )
        throw new Error("Cannot discard a populated checkout");
    });
    const cleanCheckout = execute({
      operation: "GitVcsDriver.createWorktree.checkRollback",
      cwd: worktreePath,
      env: { GIT_DIR: path.join(worktreePath, ".git"), GIT_WORK_TREE: worktreePath },
      args: [
        "status",
        "--porcelain",
        "-z",
        "--ignored",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ],
    }).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0 && !result.stdoutTruncated && result.stdout === "",
        () => failure("Worktree contents changed"),
      ),
    );
    const rollback = Effect.fn("GitVcsDriver.rollbackManagedWorktree")(
      function* (cache: boolean) {
        if (!lockReason || state !== "verified" || released)
          return yield* failure("No owned worktree lock");
        const contents = cache ? emptyCheckout : cleanCheckout;
        yield* verifyCreated;
        yield* contents;
        yield* unlock;
        yield* verifyCreated;
        yield* contents;
        // With no index Git reports every tracked file as deleted, even in this empty directory.
        if (cache) yield* run("rollback", ["worktree", "remove", "--force", "--", worktreePath]);
        else yield* removeCleanCheckout;
        yield* verifyAbsent;
      },
      Effect.onError(() => preserve),
    );
    const abandon = Effect.suspend(() => (state === "verified" ? rollback(false) : Effect.void));
    const deleteBranch = Effect.suspend(() =>
      branch && state === "absent"
        ? verifyAbsent.pipe(
            Effect.andThen(run("deleteBranch", ["branch", "-D", "--", branch], true)),
          )
        : Effect.void,
    );
    return {
      beforeAdd,
      verifyCreated,
      verifyAbsent,
      rollbackCache: rollback(true),
      preserve,
      checkFailedAdd,
      release,
      abandon,
      deleteBranch,
    };
  };
  // Journaling may suspend between preflight and Git. Preserve the owner's unknown outcome
  // if the configured location changes while Git runs, even when the physical add succeeded.
  const observe = (owner: LegacyWorktreePreparationHooks): LegacyWorktreePreparationHooks => ({
    ...owner,
    beforeEffect: (step) =>
      owner
        .beforeEffect(step)
        .pipe(Effect.andThen(step.kind === "worktree.add" ? beforeAdd : afterAdd), Effect.asVoid),
    afterEffect: (step, outcome, claim) =>
      outcome === "failed_or_unknown"
        ? owner.afterEffect(step, outcome, claim)
        : afterAdd.pipe(
            Effect.tapError(() => owner.afterEffect(step, "failed_or_unknown", claim)),
            Effect.andThen(() => owner.afterEffect(step, outcome, claim)),
            Effect.andThen(afterAdd),
            Effect.asVoid,
          ),
  });
  return {
    physicalCwd,
    commonDir,
    worktreePath,
    beforeAdd,
    afterAdd,
    registration,
    observe,
  };
});
