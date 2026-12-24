// oxlint-disable effecttsgo/node-builtin-import -- Directory identity needs bigint stats and releasing a verified lock must not yield.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import { GitCommandError } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type {
  ExecuteGitInput,
  ExecuteGitResult,
  LegacyWorktreePreparationHooks,
} from "../../vcs/GitVcsDriver.ts";
import { readManagedRegistration } from "./managedWorktreeRollback.ts";

export type ExecuteGitWithStream = (
  input: ExecuteGitInput & { readonly stdinStream?: Stream.Stream<Uint8Array, GitCommandError> },
) => Effect.Effect<ExecuteGitResult, GitCommandError>;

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
  const directoryId = (stat: NodeFS.BigIntStats) => `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`;
  const directory = async (target: string, required: boolean, identityKey = target) => {
    const stat = await inspect(target);
    const previous = identities.get(identityKey);
    if (!stat && !required && previous === undefined) return;
    if (!stat?.isDirectory() || stat.ino === 0n || (await NodeFSP.realpath(target)) !== target)
      throw new Error("Missing or redirected managed worktree directory");
    const identity = directoryId(stat);
    if (previous !== undefined && identity !== previous)
      throw new Error("Replaced managed worktree directory");
    identities.set(identityKey, identity);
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
  let registeredPath = worktreePath;
  const afterAdd = checkRepository.pipe(
    Effect.andThen(
      probe(async () => {
        await checkParents(true);
        if (registeredPath !== worktreePath) await directory(path.dirname(registeredPath), true);
        await directory(registeredPath, true, worktreePath);
        const admin = await readPointer(registeredPath, ".git", "gitdir: ");
        if (path.dirname(admin) !== registrations || (verifiedAdmin && admin !== verifiedAdmin))
          throw new Error("Foreign or replaced worktree registration");
        await directory(admin, true);
        if (
          (await readPointer(admin, "commondir")) !== commonDir ||
          (await readPointer(admin, "gitdir")) !== path.join(registeredPath, ".git")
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
    branch: { readonly name: string; readonly startCommit: string } | undefined,
    lockReason: string | undefined,
    execute: ExecuteGitWithStream,
  ) => {
    let expectedBranch = branch && `branch refs/heads/${branch.name}`;
    const lock = lockReason && `locked ${lockReason}`;
    let lockIdentity: string | undefined;
    let released = false;
    let state: "pending" | "absent" | "verified" | "uncertain" = "pending";
    const preserve = Effect.sync(() => {
      state = "uncertain";
    });
    const lockStamp = (stat: NodeFS.BigIntStats) =>
      `${stat.dev}/${stat.ino}/${stat.birthtimeNs}/${stat.ctimeNs}`;
    const confirmLock = (file: string) => {
      if (!lockIdentity || lockStamp(NodeFS.lstatSync(file, { bigint: true })) !== lockIdentity)
        throw new Error("Unverified creation lock");
    };
    const checkLock = (admin: string, release: boolean) =>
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
        const identity = lockStamp(stat);
        if (lockIdentity && identity !== lockIdentity) throw new Error("Replaced creation lock");
        if (release) {
          // Git's unlock accepts no expected lock. Recheck the file after all async reads
          // and release it in the same turn, without a permit wait or a path lookup by Git.
          confirmLock(file);
          NodeFS.unlinkSync(file);
          released = true;
        }
        lockIdentity = identity;
      });
    const verify = Effect.fn("GitVcsDriver.verifyManagedWorktree")(
      function* (
        expect: "created" | "absent" | "failed" | "rollback" | "drained",
        release = false,
      ) {
        // An outer finalizer must never regain custody after an inner check failed.
        if (state === "uncertain") return yield* failure("Worktree ownership was lost");
        const { stdout, stdoutTruncated, exitCode } = yield* list;
        if (exitCode !== 0 || stdoutTruncated || !stdout.startsWith("worktree "))
          return yield* failure("Incomplete worktree list");
        const target = `worktree ${path.sep === "\\" ? registeredPath.replaceAll("\\", "/") : registeredPath}`;
        // A move followed by git worktree repair leaves the lock and branch at a different
        // path. The old directory being absent is insufficient even on a failed add.
        const records = stdout
          .split("\0\0")
          .filter(Boolean)
          .map((record) => record.split("\0"));
        const matches = records.filter(
          (fields) =>
            fields[0] === target ||
            (lock && fields.includes(lock)) ||
            (expectedBranch && expectedBranch !== "detached" && fields.includes(expectedBranch)),
        );
        if (matches.length === 0 && (expect === "absent" || expect === "failed")) {
          if (verifiedAdmin && expect === "failed")
            return yield* failure("Lost worktree registration");
          yield* beforeAdd;
          if (verifiedAdmin) {
            const admin = verifiedAdmin;
            if (
              (yield* probe(() => inspect(admin))) ||
              (yield* probe(() => inspect(registeredPath)))
            )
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
          (branch && expect !== "created" && !fields.includes(`HEAD ${branch.startCommit}`)) ||
          !fields.includes(actualBranch) ||
          fields.some((field) => field === "prunable" || field.startsWith("prunable "))
        )
          return yield* failure("Missing or ambiguous worktree registration");
        if (expect === "drained") {
          const admin = verifiedAdmin;
          if (!admin || released || !lockIdentity)
            return yield* failure("Lost rollback reservation");
          yield* beforeAdd;
          yield* probe(async () => {
            await directory(admin, true);
            await directory(path.dirname(registeredPath), true);
            if (await inspect(registeredPath)) throw new Error("Repopulated rollback checkout");
          });
          yield* checkLock(admin, false);
          // update-ref can verify the main HEAD but Git 2.47 refuses transaction
          // commands naming worktrees/<id>/HEAD. Keep the branch when another
          // linked checkout could adopt it independently of the main HEAD.
          const linked = yield* probe(() => NodeFSP.readdir(registrations));
          if (records.length === 2 && linked.length === 1 && linked[0] === path.basename(admin))
            return records[0];
          yield* Effect.logWarning("Another checkout prevents guarded branch deletion", {
            worktreePath,
          });
          return;
        }
        yield* checkLock(yield* afterAdd, release);
        expectedBranch = actualBranch;
        state = "verified";
      },
      Effect.mapError((cause) => {
        state = "uncertain";
        return new GitCommandError({
          operation: "GitVcsDriver.createWorktree.registration",
          command: "git worktree list",
          cwd,
          detail: `Git added a worktree but its identity at "${registeredPath}" could not be verified. Check the registration before retrying.`,
          cause,
        });
      }),
      Effect.uninterruptible,
    );
    const verifyCreated = verify("created").pipe(Effect.asVoid);
    const verifyAbsent = verify("absent").pipe(Effect.asVoid);
    const checkFailedAdd = Effect.suspend(() =>
      state === "uncertain" ? Effect.void : verify("failed").pipe(Effect.asVoid),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Could not verify a failed worktree add. Preserving its registration and branch.",
          { worktreePath, cause },
        ),
      ),
    );
    const release = Effect.suspend(() =>
      state !== "verified" || released || !lockReason
        ? Effect.void
        : verify("created", true).pipe(Effect.asVoid),
    );
    // A failed clone may have written part of a directory, or found somebody else's files.
    // Only try a non-overwriting checkout in the original empty --no-checkout shell.
    const emptyCheckout = probe(async () => {
      const entries = await NodeFSP.readdir(worktreePath);
      if (
        entries.length !== 1 ||
        entries[0] !== ".git" ||
        !verifiedAdmin ||
        (await inspect(path.join(verifiedAdmin, "index"))) ||
        (await inspect(path.join(verifiedAdmin, "index.lock")))
      )
        throw new Error("Cannot populate a nonempty checkout");
      return verifiedAdmin;
    });
    const cleanCheckout = Effect.suspend(() =>
      execute({
        operation: "GitVcsDriver.createWorktree.checkRollback",
        cwd: registeredPath,
        env: { GIT_DIR: path.join(registeredPath, ".git"), GIT_WORK_TREE: registeredPath },
        args: [
          "status",
          "--porcelain",
          "-z",
          "--ignored",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ],
      }),
    ).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0 && !result.stdoutTruncated && result.stdout === "",
        () => failure("Worktree contents changed"),
      ),
    );
    const verifyRollback = verify("rollback");
    const stagingDirectory = (prefix: string) =>
      probe(async () => {
        const dir = await NodeFSP.mkdtemp(prefix);
        await directory(dir, true);
        return dir;
      });
    // A permit wait can outlive any emptiness check. Keep the registration locked and
    // let checkout-index refuse existing files, then publish the index without replacing one.
    const checkoutEmpty = Effect.gen(function* () {
      if (!branch || !lockReason || state !== "verified" || released)
        return yield* failure("No owned worktree lock");
      yield* verifyRollback;
      const admin = yield* emptyCheckout;
      const staging = yield* Effect.acquireRelease(
        stagingDirectory(path.join(admin, "t3-index-")),
        (dir) =>
          probe(async () => {
            await directory(dir, true);
            const temporaryIndex = path.join(dir, "index");
            // Only drop the staging link while the published index still owns the bytes.
            if (await inspect(temporaryIndex)) {
              const published = NodeFS.lstatSync(path.join(admin, "index"), { bigint: true });
              const staged = NodeFS.lstatSync(temporaryIndex, { bigint: true });
              if (
                !staged.isFile() ||
                !staged.ino ||
                staged.dev !== published.dev ||
                staged.ino !== published.ino
              )
                throw new Error("Unverified fallback index");
              NodeFS.unlinkSync(temporaryIndex);
            }
            await NodeFSP.rmdir(dir);
          }).pipe(Effect.ignore({ log: true })),
      );
      const index = path.join(staging, "index");
      const checkout = (args: string[]) =>
        execute({
          operation: "GitVcsDriver.createWorktree.checkoutEmpty",
          cwd: worktreePath,
          env: { GIT_DIR: admin, GIT_WORK_TREE: worktreePath, GIT_INDEX_FILE: index },
          args,
          timeoutMs: null,
        });
      yield* checkout(["read-tree", branch.startCommit]);
      yield* verifyRollback;
      yield* emptyCheckout;
      yield* checkout(["checkout-index", "--all", "--index"]);
      yield* verifyRollback;
      yield* probe(async () => {
        await directory(staging, true);
        if (await inspect(path.join(admin, "index.lock"))) throw new Error("Index is in use");
        await NodeFSP.link(index, path.join(admin, "index"));
      });
      yield* cleanCheckout;
      yield* verifyRollback;
      return { commit: branch.startCommit };
    }).pipe(
      Effect.scoped,
      Effect.onError(() => preserve),
    );
    const rollback = Effect.fn("GitVcsDriver.rollbackManagedWorktree")(
      function* () {
        if (!branch || !lockReason || state !== "verified" || released)
          return yield* failure("No owned worktree lock");
        yield* verifyRollback;
        const admin = yield* afterAdd;
        const prepareRollback = yield* probe(() =>
          readManagedRegistration(admin, worktreePath, branch, lockReason),
        );
        yield* cleanCheckout;
        // Never give Git the public destination for removal. A writer can repopulate it
        // even after a clean status.
        const staging = yield* Effect.acquireRelease(
          stagingDirectory(path.join(path.dirname(worktreePath), ".t3-rollback-")),
          (dir) =>
            Effect.try({
              try: () => {
                for (const target of [path.dirname(dir), dir]) {
                  const stat = NodeFS.lstatSync(target, { bigint: true });
                  if (
                    !stat.isDirectory() ||
                    directoryId(stat) !== identities.get(target) ||
                    NodeFS.realpathSync.native(target) !== target
                  )
                    throw new Error("Replaced rollback staging directory");
                }
                NodeFS.rmdirSync(dir);
              },
              catch: failure,
            }).pipe(
              Effect.catch(() =>
                Effect.logWarning("Inspect the retained worktree before retrying", {
                  worktreePath,
                  directory: dir,
                }),
              ),
            ),
        );
        const isolated = path.join(staging, "checkout");
        yield* verify("rollback", true);
        yield* execute({
          operation: "GitVcsDriver.createWorktree.isolate",
          cwd: physicalCwd,
          args: ["--git-dir", commonDir, "worktree", "move", "--", worktreePath, isolated],
        });
        registeredPath = isolated;
        yield* verifyRollback;
        yield* cleanCheckout;
        // Keep the branch reserved against switch and worktree add until ref deletion.
        // The lock also prevents pruning while the drained checkout has no directory.
        yield* execute({
          operation: "GitVcsDriver.createWorktree.reserveRollback",
          cwd: physicalCwd,
          args: [
            "--git-dir",
            commonDir,
            "worktree",
            "lock",
            "--reason",
            lockReason,
            "--",
            isolated,
          ],
        });
        released = false;
        lockIdentity = undefined;
        yield* verifyRollback;
        const gitFile = yield* probe(() => NodeFSP.readFile(path.join(isolated, ".git")));
        const tree = yield* execute({
          operation: "GitVcsDriver.createWorktree.rollbackTree",
          cwd: physicalCwd,
          args: [
            "--git-dir",
            commonDir,
            "--no-replace-objects",
            "ls-tree",
            "-r",
            "-t",
            "-z",
            "--full-tree",
            branch.startCommit,
          ],
          maxOutputBytes: 64 * 1024 * 1024,
        });
        if (
          tree.exitCode !== 0 ||
          tree.stdoutTruncated ||
          (yield* probe(() => inspect(path.join(admin, "modules"))))
        )
          return yield* failure("Cannot prove the rollback tree");
        const rollbackFiles = yield* Effect.try({
          try: () => prepareRollback(isolated, tree.stdout, gitFile, confirmLock),
          catch: failure,
        });
        yield* verifyRollback;
        yield* beforeAdd;
        // The input stream can close before Git reports the transaction outcome.
        // Both sets of originals belong to the outer rollback scope until then.
        const { registration: registrationFiles, files: checkout } = rollbackFiles;
        let committed = false;
        const finalize = (action: () => Promise<void>) =>
          probe(action).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Inspect retained worktree files before retrying", {
                worktreePath,
                registration: registrationFiles.saved || admin,
                checkout: checkout.saved || isolated,
                cause,
              }),
            ),
          );
        yield* Effect.addFinalizer(() =>
          committed
            ? finalize(registrationFiles.discard).pipe(Effect.andThen(finalize(checkout.discard)))
            : finalize(rollbackFiles.restore),
        );
        yield* probe(() => checkout.drain()).pipe(Effect.uninterruptible);
        const main = yield* verify("drained");
        const mainBranch = main?.find((field) => field.startsWith("branch "))?.slice(7);
        const mainCommit = main?.find((field) => field.startsWith("HEAD "))?.slice(5);
        if (!mainBranch && !mainCommit) return yield* failure("Cannot guard branch deletion");
        // Keep the registration until Git holds both ref locks. Only commit after
        // rmdir proves no hook or concurrent writer left anything in the admin dir.
        const guard = mainBranch
          ? `symref-verify HEAD\0${mainBranch}`
          : `verify HEAD\0${mainCommit}`;
        const checkIsolation = (registered: boolean) =>
          probe(async () => {
            await checkParents(true);
            await directory(staging, true);
            await directory(registrations, true);
            if (registered) await directory(admin, true);
            if ((await inspect(isolated)) || (await inspect(worktreePath)))
              throw new Error("Repopulated rollback checkout");
            const linked = await NodeFSP.readdir(registrations);
            if (
              registered
                ? linked.length !== 1 || linked[0] !== path.basename(admin)
                : linked.length !== 0
            )
              throw new Error("Another checkout appeared during rollback");
          });
        const prepared = yield* Deferred.make<void>();
        const finish = Effect.gen(function* () {
          yield* Deferred.await(prepared);
          // A descriptor opened before the move can still write to a staged inode.
          yield* probe(checkout.verify);
          yield* checkIsolation(true);
          yield* checkLock(admin, false);
          yield* probe(registrationFiles.drain).pipe(Effect.uninterruptible);
          // Staging the admin files can itself race a writer. This is the last
          // reversible decision. Git cannot lock file descriptors, so discard
          // still checks each inode immediately before unlinking after commit.
          yield* probe(checkout.verify);
          yield* probe(registrationFiles.verify);
          yield* checkIsolation(false);
          yield* Effect.try({ try: rollbackFiles.checkPair, catch: failure });
          return "commit\0";
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Aborting managed worktree rollback", { worktreePath, cause }).pipe(
              Effect.as("abort\0"),
            ),
          ),
        );
        const result = yield* execute({
          operation: "GitVcsDriver.createWorktree.deleteBranch",
          cwd: physicalCwd,
          args: ["--git-dir", commonDir, "update-ref", "--no-deref", "--stdin", "-z"],
          progress: {
            onStdoutLine: (line) =>
              line === "prepare: ok" ? Deferred.succeed(prepared, undefined) : Effect.void,
          },
          stdinStream: Stream.make(
            `start\0${guard}\0delete refs/heads/${branch.name}\0${branch.startCommit}\0prepare\0`,
          ).pipe(Stream.concat(Stream.fromEffect(finish)), Stream.encodeText),
        });
        // A successful abort also exits zero.
        if (!result.stdout.split(/\r?\n/).includes("commit: ok"))
          return yield* failure("Preserving the worktree registration");
        committed = true;
        yield* verifyAbsent;
      },
      Effect.scoped,
      Effect.onError(() => preserve),
    );
    const abandon = Effect.suspend(() => (state === "verified" ? rollback() : Effect.void));
    return {
      beforeAdd,
      verifyCreated,
      verifyAbsent,
      checkoutEmpty,
      preserve,
      checkFailedAdd,
      release,
      abandon,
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
