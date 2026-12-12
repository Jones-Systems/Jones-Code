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
  const afterAdd = probe(async () => {
    await checkParents(true);
    await directory(worktreePath, true);
    if (!(await inspect(path.join(worktreePath, ".git")))?.isFile())
      throw new Error("Missing worktree link");
  });
  // A successful Git exit alone does not transfer custody. Keep the registration, its lock
  // and the branch for reconciliation if we cannot prove what Git created.
  let uncertain = false;
  const checkFailedAdd = (verify: Effect.Effect<void, GitCommandError>) =>
    probe(async () => {
      await checkParents(false);
      return (await inspect(worktreePath)) !== null;
    }).pipe(
      Effect.flatMap((present) => (present ? verify : Effect.void)),
      Effect.catch((cause) => {
        uncertain = true;
        return Effect.logWarning(
          "Could not verify a failed worktree add. Preserving its registration and branch.",
          { worktreePath, cause },
        );
      }),
    );
  const verifyCreated = (
    list: Effect.Effect<ExecuteGitResult, GitCommandError>,
    branch: string | null | undefined,
    lockReason: string | undefined,
  ) =>
    list.pipe(
      Effect.flatMap(({ stdout, stdoutTruncated }) => {
        const literal = path.sep === "\\" ? worktreePath.replaceAll("\\", "/") : worktreePath;
        const matches = stdout
          .split("\0\0")
          .filter((record) => record.startsWith(`worktree ${literal}\0`));
        const fields = matches[0]?.split("\0") ?? [];
        if (
          stdoutTruncated ||
          matches.length !== 1 ||
          (lockReason && !fields.includes(`locked ${lockReason}`)) ||
          (branch && !fields.includes(`branch refs/heads/${branch}`)) ||
          fields.some((field) => field === "prunable" || field.startsWith("prunable "))
        )
          return Effect.fail(failure("Missing or ambiguous worktree registration"));
        return afterAdd;
      }),
      Effect.mapError((cause) => {
        uncertain = true;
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
    verifyCreated,
    checkFailedAdd,
    uncertain: () => uncertain,
    observe,
  };
});
