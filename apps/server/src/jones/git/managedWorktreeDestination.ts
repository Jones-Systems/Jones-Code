// @effect-diagnostics nodeBuiltinImport:off -- Directory replacement checks require bigint device and inode observations.
import * as NodeFSP from "node:fs/promises";
import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import type { ExecuteGitResult, LegacyWorktreePreparationHooks } from "../../vcs/GitVcsDriver.ts";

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
  const beforeAdd = probe(async () => {
    await checkParents(false);
    if (await inspect(worktreePath)) throw new Error("Worktree destination is now occupied");
  });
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
  const afterAdd = probe(async () => {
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
  });
  // A successful Git exit alone does not transfer custody. Keep the registration, its lock
  // and the branch for reconciliation if we cannot prove what Git created.
  const registration = (
    list: Effect.Effect<ExecuteGitResult, GitCommandError>,
    branch: string | null | undefined,
    lockReason: string | undefined,
  ) => {
    const target = `worktree ${path.sep === "\\" ? worktreePath.replaceAll("\\", "/") : worktreePath}`;
    const expectedBranch = branch && `branch refs/heads/${branch}`;
    const lock = lockReason && `locked ${lockReason}`;
    let state: "unknown" | "absent" | "verified" | "released" = "unknown";
    const verify = (allowAbsent: boolean) =>
      list.pipe(
        Effect.flatMap(({ stdout, stdoutTruncated, exitCode }) => {
          if (exitCode !== 0 || stdoutTruncated || !stdout.startsWith("worktree "))
            return Effect.fail(failure("Incomplete worktree list"));
          // A move followed by git worktree repair leaves the lock and branch at a different
          // path. The old directory being absent is insufficient even on a failed add.
          const matches = stdout
            .split("\0\0")
            .map((record) => record.split("\0"))
            .filter(
              (fields) =>
                fields[0] === target ||
                (lock && fields.includes(lock)) ||
                (expectedBranch && fields.includes(expectedBranch)),
            );
          if (allowAbsent && matches.length === 0) return beforeAdd;
          const fields = matches[0] ?? [];
          if (
            matches.length !== 1 ||
            fields[0] !== target ||
            (lock && !fields.includes(lock)) ||
            (expectedBranch && !fields.includes(expectedBranch)) ||
            fields.some((field) => field === "prunable" || field.startsWith("prunable "))
          )
            return Effect.fail(failure("Missing or ambiguous worktree registration"));
          return afterAdd;
        }),
        Effect.map(() => {
          state = verifiedAdmin ? "verified" : "absent";
        }),
        Effect.mapError((cause) => {
          state = "unknown";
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
    const verifyCreated = verify(false);
    const checkFailedAdd = verify(true).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Could not verify a failed worktree add. Preserving its registration and branch.",
          { worktreePath, cause },
        ),
      ),
    );
    // Never follow a lock to another path. Recheck at release, including after a suspended claim.
    const release = <E>(unlock: (target: string) => Effect.Effect<void, E>) =>
      Effect.suspend(() => {
        if (state !== "verified") return Effect.void;
        return verifyCreated.pipe(
          Effect.flatMap(() => {
            state = "released";
            return unlock(worktreePath);
          }),
        );
      });
    return { verifyCreated, checkFailedAdd, release, uncertain: () => state === "unknown" };
  };
  // Journaling may suspend between preflight and Git. Preserve the owner's unknown outcome
  // if the configured location changes while Git runs, even when the physical add succeeded.
  const observe = (owner: LegacyWorktreePreparationHooks): LegacyWorktreePreparationHooks => ({
    ...owner,
    beforeEffect: (step) =>
      owner
        .beforeEffect(step)
        .pipe(Effect.andThen(step.kind === "worktree.add" ? beforeAdd : afterAdd)),
    afterEffect: (step, outcome, claim) =>
      outcome === "failed_or_unknown"
        ? owner.afterEffect(step, outcome, claim)
        : afterAdd.pipe(
            Effect.tapError(() => owner.afterEffect(step, "failed_or_unknown", claim)),
            Effect.andThen(() => owner.afterEffect(step, outcome, claim)),
            Effect.andThen(afterAdd),
          ),
  });
  return {
    worktreePath,
    beforeAdd,
    registration,
    observe,
  };
});
