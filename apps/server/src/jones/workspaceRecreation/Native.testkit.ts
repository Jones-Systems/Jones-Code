// oxlint-disable effecttsgo/node-builtin-import -- Small real Git fixtures use unique roots and await all Git children before exact cleanup.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCryptoService from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ServerConfig from "../../config.ts";
import { command } from "../workspaceRetirement/Conformance.testkit.ts";
import * as Recovery from "./Recovery.ts";
import { binding, incarnation } from "../workspaceRetirement/OutputAttestation.ts";
import { canonical, exists, git, sha256 } from "../workspaceRetirement/Filesystem.ts";
import {
  missingSource,
  readBreadcrumb,
  recreate,
  RecreationHold,
  knownRecreation,
  acknowledgeInvalidation,
  generationInvalidated,
  type RecreationInput,
  type RecreationSource,
} from "./Native.ts";

const g = async (cwd: string, args: string[]) => (await git(cwd, args)).toString().trim();
const commit = (cwd: string, message: string) =>
  g(cwd, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    message,
  ]);
export async function partialSource(repo: string, checkout: string) {
  await NodeFSP.writeFile(
    NodePath.join(checkout, ".gitattributes"),
    "tracked filter=fixture-failure\n",
  );
  await g(checkout, ["add", ".gitattributes"]);
  await commit(checkout, "required population filter");
  await g(repo, ["config", "filter.fixture-failure.smudge", "false"]);
  await g(repo, ["config", "filter.fixture-failure.required", "true"]);
  await NodeFSP.rm(checkout, { recursive: true });
  return missingSource(repo, checkout);
}
export const scratchReceipts: { root: string; device: number; inode: number; state: "removed" }[] =
  [];
export interface NativeFixture {
  readonly root: string;
  readonly repo: string;
  readonly checkout: string;
  readonly source: RecreationSource;
  readonly input: RecreationInput;
}
const fixtureOwners = new WeakMap<NativeFixture, { device: number; inode: number }>();
async function cleanupFixture(root: string, identity: { device: number; inode: number }) {
  const current = await NodeFSP.lstat(root);
  NodeAssert.equal(current.dev, identity.device);
  NodeAssert.equal(current.ino, identity.inode);
  NodeAssert.equal(current.isSymbolicLink(), false);
  await NodeFSP.rm(root, { recursive: true, force: true });
  NodeAssert.equal(await exists(root), false, `fixture cleanup: ${root}`);
  scratchReceipts.push({ root, ...identity, state: "removed" });
}
export async function acquireNativeFixture(): Promise<NativeFixture> {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-swl-j4-")),
  );
  const stat = await NodeFSP.lstat(root);
  const identity = { device: stat.dev, inode: stat.ino };
  try {
    const repo = NodePath.join(root, "repo"),
      checkout = NodePath.join(root, "checkout");
    await NodeFSP.mkdir(repo);
    await g(repo, ["init", "-b", "main", "--quiet"]);
    await NodeFSP.writeFile(NodePath.join(repo, "tracked"), "retained source\n");
    await g(repo, ["add", "tracked"]);
    await commit(repo, "base");
    await g(repo, ["worktree", "add", "-b", "task", checkout]);
    const bound = await binding(checkout);
    const source: RecreationSource = {
      id: "receipt-j4",
      incarnation: incarnation(bound),
      binding: bound,
      head: await g(checkout, ["rev-parse", "HEAD"]),
      branch: "refs/heads/task",
    };
    const fixture = {
      root,
      repo,
      checkout,
      source,
      input: {
        cwd: repo,
        source,
        owner: "turn-j4",
        alternatePath: NodePath.join(root, "alternate"),
      },
    };
    fixtureOwners.set(fixture, identity);
    return fixture;
  } catch (cause) {
    try {
      await cleanupFixture(root, identity);
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], "Native fixture acquisition/cleanup failed", {
        cause: cleanup,
      });
    }
    throw cause;
  }
}
export async function releaseNativeFixture(fixture: NativeFixture) {
  const identity = fixtureOwners.get(fixture);
  if (identity === undefined) throw new Error("Native fixture cleanup owner unavailable");
  await cleanupFixture(fixture.root, identity);
  fixtureOwners.delete(fixture);
}
async function withNativeFixture<A>(action: (f: NativeFixture) => Promise<A>) {
  const fixture = await acquireNativeFixture();
  try {
    return await action(fixture);
  } finally {
    await releaseNativeFixture(fixture);
  }
}
const fixture = withNativeFixture;
const held = (reason: RecreationHold["reason"]) => (cause: unknown) =>
  cause instanceof RecreationHold && cause.reason === reason;
export const nativeCases: Record<string, () => Promise<void>> = {
  "unverifiable retained source keeps recreation uncertainty instead of certifying source absence":
    () =>
      fixture(async ({ repo, checkout, source }) => {
        await g(repo, ["worktree", "remove", checkout]);
        await NodeAssert.rejects(missingSource(repo, checkout), held("source_unavailable"));
        const directory = NodePath.join(
          source.binding.git_common_dir,
          "workspace-lifecycle/recreations",
        );
        await NodeFSP.mkdir(directory, { recursive: true });
        const pointer = NodePath.join(directory, `target-${sha256(checkout)}.json`);
        const retained = canonical({
          ...source,
          binding: { ...source.binding, path: "unverifiable" },
        });
        await NodeFSP.writeFile(pointer, retained);
        await NodeAssert.rejects(missingSource(repo, checkout), held("unknown"));
        NodeAssert.equal(await NodeFSP.readFile(pointer, "utf8"), retained);
        NodeAssert.equal(await exists(checkout), false);
      }),
  "acknowledged manual recreation permits amend in the same active incarnation": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      const result = await recreate({ ...input, source });
      const physical = incarnation(await binding(checkout));
      await acknowledgeInvalidation(result);
      await g(checkout, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--amend",
        "--allow-empty",
        "-qm",
        "amended active commit",
      ]);
      const head = await g(checkout, ["rev-parse", "HEAD"]);
      NodeAssert.notEqual(head, result.head);
      await NodeAssert.rejects(
        g(repo, ["merge-base", "--is-ancestor", result.head, head]),
        (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === 1,
      );
      const before = await g(repo, ["worktree", "list", "--porcelain", "-z"]);
      NodeAssert.equal(await generationInvalidated(result), true);
      NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
      NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
      await NodeAssert.rejects(recreate({ ...input, source }), held("unknown"));
      NodeAssert.equal(incarnation(await binding(checkout)), physical);
      NodeAssert.deepEqual(await readBreadcrumb((await binding(checkout)).git_dir), result);
      NodeAssert.equal(await generationInvalidated(result), true);
      NodeAssert.equal(await g(checkout, ["rev-parse", "HEAD"]), head);
      NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);
      NodeAssert.equal(await exists(input.alternatePath), false);
    }),
  "acknowledged manual recreation permits rebase in the same active incarnation": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.writeFile(NodePath.join(checkout, "topic"), "retained topic work\n");
      await g(checkout, ["add", "topic"]);
      await commit(checkout, "topic before recreation");
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      const result = await recreate({ ...input, source });
      const physical = incarnation(await binding(checkout));
      await acknowledgeInvalidation(result);
      await NodeFSP.writeFile(NodePath.join(repo, "upstream"), "updated main\n");
      await g(repo, ["add", "upstream"]);
      await commit(repo, "advance fixture main");
      await g(checkout, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "rebase",
        "main",
      ]);
      const head = await g(checkout, ["rev-parse", "HEAD"]);
      NodeAssert.notEqual(head, result.head);
      await NodeAssert.rejects(
        g(repo, ["merge-base", "--is-ancestor", result.head, head]),
        (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === 1,
      );
      const before = await g(repo, ["worktree", "list", "--porcelain", "-z"]);
      NodeAssert.equal(await generationInvalidated(result), true);
      NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
      NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
      await NodeAssert.rejects(recreate({ ...input, source }), held("unknown"));
      NodeAssert.equal(incarnation(await binding(checkout)), physical);
      NodeAssert.deepEqual(await readBreadcrumb((await binding(checkout)).git_dir), result);
      NodeAssert.equal(await generationInvalidated(result), true);
      NodeAssert.equal(await g(checkout, ["rev-parse", "HEAD"]), head);
      NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(checkout, "topic"), "utf8"),
        "retained topic work\n",
      );
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(checkout, "upstream"), "utf8"),
        "updated main\n",
      );
      NodeAssert.equal(await exists(input.alternatePath), false);
    }),
  "acknowledged manual recreation allows the next descendant commit only in the same incarnation":
    () =>
      fixture(async ({ repo, checkout, input, root }) => {
        await NodeFSP.rm(checkout, { recursive: true });
        const source = await missingSource(repo, checkout);
        const result = await recreate({ ...input, source });
        const physical = incarnation(await binding(checkout));
        await acknowledgeInvalidation(result);
        await commit(checkout, "ordinary next commit");
        const head = await g(checkout, ["rev-parse", "HEAD"]);
        NodeAssert.notEqual(head, result.head);
        const before = await g(repo, ["worktree", "list", "--porcelain", "-z"]);
        NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
        NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
        NodeAssert.equal(incarnation(await binding(checkout)), physical);
        NodeAssert.equal(await g(checkout, ["rev-parse", "HEAD"]), head);
        NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);
        NodeAssert.equal(await exists(input.alternatePath), false);
        await NodeAssert.rejects(recreate({ ...input, source }), held("unknown"));
        const moved = NodePath.join(root, "original-incarnation");
        await NodeFSP.rename(checkout, moved);
        await NodeFSP.mkdir(checkout);
        await NodeFSP.copyFile(NodePath.join(moved, ".git"), NodePath.join(checkout, ".git"));
        await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
        NodeAssert.equal(await g(repo, ["rev-parse", "refs/heads/task"]), head);
        NodeAssert.equal(await exists(input.alternatePath), false);
      }),
  "acknowledged manual recreation follows a verified branch rename or switch of the same incarnation":
    () =>
      fixture(async ({ repo, checkout, input, root }) => {
        await NodeFSP.rm(checkout, { recursive: true });
        const source = await missingSource(repo, checkout);
        const result = await recreate({ ...input, source });
        await acknowledgeInvalidation(result);
        await g(checkout, ["branch", "-m", "task", "renamed"]);
        NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
        await g(checkout, ["switch", "-q", "-c", "switched"]);
        await commit(checkout, "work on the switched branch");
        NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
        await g(checkout, ["switch", "-q", "--orphan", "unborn"]);
        await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
        await g(checkout, ["switch", "-q", "switched"]);
        NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
        const moved = NodePath.join(root, "original-incarnation");
        await NodeFSP.rename(checkout, moved);
        await NodeFSP.mkdir(checkout);
        await NodeFSP.copyFile(NodePath.join(moved, ".git"), NodePath.join(checkout, ".git"));
        await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
        NodeAssert.equal(await exists(input.alternatePath), false);
      }),
  "acknowledged recreation survives a new device number for the same checkout": () =>
    fixture(async ({ repo, checkout, source, input }) => {
      await g(repo, ["worktree", "remove", checkout]);
      const result = await recreate(input);
      await acknowledgeInvalidation(result);
      const renumbered = (id: { path: string; dev: string; ino: string }) => ({
        ...id,
        dev: `${BigInt(id.dev) + 4n}`,
      });
      const physical = {
        checkout: renumbered(result.physical!.checkout),
        admin: renumbered(result.physical!.admin),
        common: renumbered(result.physical!.common),
      };
      // The records predate a reboot after which the filesystem reports another st_dev.
      const recorded = { ...result, physical };
      await NodeFSP.writeFile(
        NodePath.join(physical.admin.path, "workspace-recreation.json"),
        canonical(recorded) + "\n",
      );
      const journal = JSON.parse(await NodeFSP.readFile(result.journal, "utf8"));
      await NodeFSP.writeFile(result.journal, canonical({ ...journal, result: recorded }) + "\n");
      NodeAssert.equal((await knownRecreation(repo, source.binding.path))?.path, checkout);
    }),
  "an unfinished neighbouring registration does not hide the missing checkout": () =>
    fixture(async ({ repo, checkout, source }) => {
      await NodeFSP.rm(checkout, { recursive: true });
      // Git itself skips an entry whose worktree is still being added.
      await NodeFSP.mkdir(NodePath.join(source.binding.git_common_dir, "worktrees", "adding"));
      NodeAssert.equal((await missingSource(repo, checkout)).head, source.head);
    }),
  "recreation runs the filters in the user's Git settings as creating the checkout did": () =>
    fixture(async ({ root, repo, checkout }) => {
      const userConfig = NodePath.join(root, "gitconfig");
      await NodeFSP.writeFile(
        userConfig,
        '[filter "large"]\n\tsmudge = sed s/pointer/content/\n\tclean = sed s/content/pointer/\n',
      );
      await NodeFSP.writeFile(NodePath.join(checkout, ".gitattributes"), "*.bin filter=large\n");
      await NodeFSP.writeFile(NodePath.join(checkout, "asset.bin"), "pointer\n");
      await g(checkout, ["add", "."]);
      await commit(checkout, "filtered asset");
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      const previous = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = userConfig;
      try {
        await recreate({
          cwd: repo,
          source,
          owner: "turn-j4",
          alternatePath: NodePath.join(root, "alternate"),
        });
      } finally {
        if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = previous;
      }
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(checkout, "asset.bin"), "utf8"),
        "content\n",
      );
    }),
  "a renamed branch without invalidation acknowledgement keeps strict creation readback": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      await recreate({ ...input, source });
      await g(checkout, ["branch", "-m", "task", "renamed"]);
      await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
      NodeAssert.equal(await exists(input.alternatePath), false);
    }),
  "an advanced HEAD without invalidation acknowledgement keeps strict creation readback": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      const result = await recreate({ ...input, source });
      await commit(checkout, "unacknowledged next commit");
      const head = await g(checkout, ["rev-parse", "HEAD"]);
      NodeAssert.notEqual(head, result.head);
      await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
      NodeAssert.equal(await g(checkout, ["rev-parse", "HEAD"]), head);
      NodeAssert.equal(await exists(input.alternatePath), false);
    }),
  "terminal receipt recreates a new incarnation and replays only the observed breadcrumb": () =>
    fixture(async ({ repo, checkout, source, input }) => {
      await g(repo, ["worktree", "remove", checkout]);
      const result = await recreate(input);
      NodeAssert.equal(result.path, checkout);
      NodeAssert.equal(result.head, source.head);
      NodeAssert.equal(result.branch, source.branch);
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(checkout, "tracked"), "utf8"),
        "retained source\n",
      );
      NodeAssert.notEqual(incarnation(await binding(checkout)), source.incarnation);
      NodeAssert.deepEqual(await readBreadcrumb((await binding(checkout)).git_dir), result);
      NodeAssert.deepEqual(await knownRecreation(repo, checkout), result);
      NodeAssert.deepEqual(await recreate(input), result);
      NodeAssert.deepEqual(
        await recreate({
          ...input,
          owner: "later-turn",
          alternatePath: NodePath.join(NodePath.dirname(checkout), "another-path"),
        }),
        result,
      );
      NodeAssert.equal(
        await exists(NodePath.join(source.binding.git_common_dir, "refs/heads/task.lock")),
        false,
      );
    }),
  "a real post-add population failure keeps present-path retries behind the original intent": () =>
    fixture(async ({ repo, checkout, input }) => {
      NodeAssert.equal(await knownRecreation(repo, checkout), null);
      const source = await partialSource(repo, checkout);
      const attempt = { ...input, source };
      await NodeAssert.rejects(recreate(attempt), held("unknown"));
      NodeAssert.equal(await exists(checkout), true);
      NodeAssert.equal(await exists(NodePath.join(checkout, "tracked")), false);
      const pointer = NodePath.join(
        source.binding.git_common_dir,
        "workspace-lifecycle/recreations",
        `target-${sha256(checkout)}.json`,
      );
      const retained = await NodeFSP.readFile(pointer);
      await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
      await NodeFSP.unlink(NodePath.join(checkout, ".git"));
      const before = await g(repo, ["worktree", "list", "--porcelain", "-z"]);
      await NodeAssert.rejects(knownRecreation(repo, checkout), held("unknown"));
      await NodeAssert.rejects(recreate(attempt), held("unknown"));
      NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);
      NodeAssert.deepEqual(await NodeFSP.readFile(pointer), retained);
      NodeAssert.equal(
        await exists(NodePath.join(source.binding.git_common_dir, "refs/heads/task.lock")),
        false,
      );
      NodeAssert.equal(await exists(attempt.alternatePath), false);
    }),
  "manual deletion preserves reflog-only commits before removing exactly one missing registration":
    () =>
      fixture(async ({ repo, checkout, input, root }) => {
        await commit(checkout, "reflog only");
        const orphan = await g(checkout, ["rev-parse", "HEAD"]);
        // Only the disposable fixture is reset to create a reflog-only tip; production never resets.
        await g(checkout, ["reset", "--hard", "HEAD~"]);
        for (const name of ["other-a", "other-b"]) {
          const path = NodePath.join(root, name);
          await g(repo, ["worktree", "add", "--detach", path, "HEAD"]);
          await NodeFSP.rm(path, { recursive: true });
        }
        await NodeFSP.rm(checkout, { recursive: true });
        const source = await missingSource(repo, checkout);
        const before = (await g(repo, ["worktree", "list", "--porcelain", "-z"]))
          .split("\0\0")
          .filter((b) => !b.startsWith(`worktree ${checkout}\0`));
        const result = await recreate({ ...input, source });
        const after = (await g(repo, ["worktree", "list", "--porcelain", "-z"]))
          .split("\0\0")
          .filter((b) => !b.startsWith(`worktree ${checkout}\0`));
        NodeAssert.deepEqual(after, before);
        NodeAssert.equal(result.head, source.head);
        const refs = await g(repo, [
          "for-each-ref",
          `--contains=${orphan}`,
          "--format=%(refname)",
          "refs/jones/workspace-recreation/",
        ]);
        NodeAssert.ok(
          refs.length > 0,
          "reflog-only tip remains reachable outside the removed admin directory",
        );
      }),
  "occupied saved path is preserved and recreation uses a new managed path": () =>
    fixture(async ({ repo, checkout, input }) => {
      await g(repo, ["worktree", "remove", checkout]);
      await NodeFSP.mkdir(checkout);
      await NodeFSP.writeFile(NodePath.join(checkout, "owner-data"), "untouched");
      const result = await recreate(input);
      NodeAssert.equal(result.path, input.alternatePath);
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(checkout, "owner-data"), "utf8"),
        "untouched",
      );
    }),
  "branch in another checkout holds without changing its HEAD or the missing path": () =>
    fixture(async ({ repo, checkout, input, root, source }) => {
      await g(repo, ["worktree", "remove", checkout]);
      const other = NodePath.join(root, "in-use");
      await g(repo, ["worktree", "add", other, "task"]);
      await NodeAssert.rejects(recreate(input), held("branch_in_use"));
      NodeAssert.equal(await g(other, ["rev-parse", "HEAD"]), source.head);
      NodeAssert.equal(await exists(checkout), false);
    }),
  "changed branch holds unchanged; explicit detached request recreates receipt HEAD": () =>
    fixture(async ({ repo, checkout, source, input }) => {
      await g(repo, ["worktree", "remove", checkout]);
      await commit(repo, "new main tip");
      const changed = await g(repo, ["rev-parse", "HEAD"]);
      await g(repo, ["update-ref", "refs/heads/task", changed, source.head]);
      await NodeAssert.rejects(recreate(input), held("branch_changed"));
      NodeAssert.equal(await g(repo, ["rev-parse", "task"]), changed);
      NodeAssert.equal(await exists(checkout), false);
      NodeAssert.equal(
        await exists(NodePath.join(source.binding.git_common_dir, "refs/heads/task.lock")),
        false,
      );
      const result = await recreate({ ...input, detached: true });
      NodeAssert.equal(result.branch, null);
      NodeAssert.equal(await g(checkout, ["rev-parse", "HEAD"]), source.head);
      NodeAssert.equal(await g(repo, ["rev-parse", "task"]), changed);
    }),
  "missing saved branch detaches if its commit exists and unknown object never creates a checkout":
    () =>
      fixture(async ({ repo, checkout, input, source }) => {
        await g(repo, ["worktree", "remove", checkout]);
        await g(repo, ["update-ref", "-d", "refs/heads/task", source.head]);
        await NodeAssert.rejects(
          recreate({ ...input, source: { ...source, head: "1".repeat(40) } }),
          held("unknown"),
        );
        NodeAssert.equal(await exists(checkout), false);
        const result = await recreate(input);
        NodeAssert.equal(result.branch, null);
        NodeAssert.equal(result.head, source.head);
      }),
  "native guarded checkout keeps its typed refusal without changing registration": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.rm(checkout, { recursive: true });
      const before = await g(repo, ["worktree", "list", "--porcelain", "-z"]);
      await NodeAssert.rejects(
        recreate({ ...input, nativeGuarded: true }),
        held("native_recreation_unsupported"),
      );
      NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);
    }),
  "locked stale registration is held and every unrelated registration survives": () =>
    fixture(async ({ root, repo, checkout, input }) => {
      // Model a symlinked temporary directory even on hosts where tmpdir() is physical.
      const physical = NodePath.join(root, "physical");
      const alias = NodePath.join(root, "alias");
      await NodeFSP.mkdir(physical);
      await NodeFSP.symlink(physical, alias, "dir");
      const logical = NodePath.join(alias, "restore");
      await g(repo, ["worktree", "add", "-b", "restore", logical]);
      const registered = NodePath.join(physical, "restore");
      NodeAssert.equal(await NodeFSP.realpath(logical), registered);
      await NodeFSP.writeFile(NodePath.join(registered, "tracked"), "original thread work\n");
      await g(registered, ["add", "tracked"]);
      await commit(registered, "original thread tip");
      const tip = await g(registered, ["rev-parse", "HEAD"]);
      await g(repo, ["worktree", "lock", registered]);
      await NodeFSP.rm(registered, { recursive: true });

      await g(repo, ["worktree", "lock", checkout]);
      await NodeFSP.rm(checkout, { recursive: true });
      const before = await g(repo, ["worktree", "list", "--porcelain", "-z"]);
      await NodeAssert.rejects(recreate(input), held("stale_registration"));
      NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);

      await NodeAssert.rejects(missingSource(repo, logical), held("source_unavailable"));
      const source = await missingSource(repo, registered);
      NodeAssert.equal(source.head, tip);
      NodeAssert.equal(source.branch, "refs/heads/restore");
      await NodeAssert.rejects(recreate({ ...input, source }), held("stale_registration"));
      NodeAssert.equal(await g(repo, ["worktree", "list", "--porcelain", "-z"]), before);

      // Once this registration and branch are gone, only the held source can identify the tip.
      await g(repo, ["worktree", "unlock", registered]);
      await g(repo, ["worktree", "remove", "--", registered]);
      await g(repo, ["update-ref", "-d", "refs/heads/restore", tip]);
      await NodeAssert.rejects(missingSource(repo, logical), held("source_unavailable"));
      const retained = await missingSource(repo, registered);
      NodeAssert.deepEqual(retained, source);
      const result = await recreate({ ...input, source: retained });
      NodeAssert.equal(result.path, registered);
      NodeAssert.equal(result.branch, null);
      NodeAssert.equal(result.head, tip);
      NodeAssert.equal(await g(registered, ["rev-parse", "HEAD"]), tip);
      NodeAssert.equal(await g(registered, ["branch", "--show-current"]), "");
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(registered, "tracked"), "utf8"),
        "original thread work\n",
      );
    }),
  "a failure before the checkout is added lets a later turn recreate it": () =>
    fixture(async ({ root, repo, checkout }) => {
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      const input = {
        cwd: repo,
        source,
        owner: "turn-j4",
        alternatePath: NodePath.join(root, "alternate"),
      };
      const refs = NodePath.join(
        source.binding.git_common_dir,
        "refs/jones/workspace-recreation",
        sha256(source.id),
      );
      await NodeFSP.mkdir(refs, { recursive: true });
      const busy = NodePath.join(refs, `${source.head}.lock`);
      await NodeFSP.writeFile(busy, "");
      await NodeAssert.rejects(recreate(input), held("unknown"));
      NodeAssert.equal(await exists(checkout), false);
      await NodeFSP.unlink(busy);
      NodeAssert.equal((await recreate({ ...input, owner: "turn-j5" })).path, checkout);
    }),
  "a failed target record write leaves recreation retryable": () =>
    fixture(async ({ repo, checkout, source, input }) => {
      await g(repo, ["worktree", "remove", checkout]);
      const directory = NodePath.join(
        source.binding.git_common_dir,
        "workspace-lifecycle/recreations",
      );
      const pointer = NodePath.join(directory, `target-${sha256(checkout)}.json`);
      await NodeFSP.mkdir(pointer, { recursive: true });
      await NodeAssert.rejects(recreate(input), held("unknown"));
      NodeAssert.equal(await exists(checkout), false);
      await NodeFSP.rmdir(pointer);
      NodeAssert.equal((await recreate(input)).path, checkout);
    }),
  "restoring a newer saved branch populates it through the regular checkout path": () =>
    fixture(async ({ root, repo, checkout, source }) => {
      const asset = "asset.bin";
      await NodeFSP.writeFile(NodePath.join(checkout, ".gitattributes"), "*.bin filter=fixture\n");
      await NodeFSP.writeFile(NodePath.join(checkout, asset), "pointer\n");
      await g(checkout, ["add", "."]);
      await commit(checkout, "new remote tip");
      const upstream = await g(checkout, ["rev-parse", "HEAD"]);
      const remote = NodePath.join(root, "remote.git");
      await command(repo, ["clone", "--quiet", "--bare", ".", remote]);
      await g(repo, ["remote", "add", "origin", remote]);
      await g(repo, ["worktree", "remove", checkout]);
      await g(repo, ["update-ref", "refs/heads/task", source.head]);
      await g(repo, ["config", "filter.fixture.required", "true"]);
      const userConfig = NodePath.join(root, "gitconfig");
      await NodeFSP.writeFile(userConfig, '[filter "fixture"]\nsmudge = sed s/pointer/content/\n');
      const previous = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = userConfig;
      try {
        const workflow = Layer.effect(
          GitWorkflowService,
          Effect.map(GitVcsDriver.GitVcsDriver, (git) =>
            GitWorkflowService.of({
              hasCommit: ({ cwd, refName }) =>
                git
                  .execute({
                    cwd,
                    operation: "fixture.hasCommit",
                    args: ["rev-parse", "--verify", `${refName}^{commit}`],
                    allowNonZeroExit: true,
                  })
                  .pipe(Effect.map(({ exitCode }) => exitCode === 0)),
              resolvePrimaryRemoteName: git.resolvePrimaryRemoteName,
              resolveWorktreeBaseRemote: git.resolveWorktreeBaseRemote,
              fetchWorktreeBaseCommit: git.fetchWorktreeBaseCommit,
              createWorktree: git.createWorktree,
            } as GitWorkflowService["Service"]),
          ),
        ).pipe(
          Layer.provide(GitVcsDriver.layer),
          Layer.provide(ServerConfig.layerTest(repo, `${root}/state`)),
        );
        const attach = Effect.gen(function* () {
          const recovery = yield* Recovery.make;
          return yield* recovery.attach({
            cwd: repo,
            worktreePath: checkout,
            runId: "restore-fixture",
            branch: "task",
            previousHead: source.head,
            choice: "branch",
            hold: () => Effect.void,
          });
        }).pipe(
          Effect.provide(
            workflow.pipe(
              Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCryptoService.layer)),
            ),
          ),
        );
        const result = await Effect.runPromise(attach);
        NodeAssert.equal(await g(result.path, ["rev-parse", "HEAD"]), upstream);
        NodeAssert.equal(
          await NodeFSP.readFile(NodePath.join(result.path, asset), "utf8"),
          "content\n",
        );
      } finally {
        if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = previous;
      }
    }),
  "a bounded population command allows a slow required filter to finish": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.writeFile(
        NodePath.join(checkout, ".gitattributes"),
        "tracked filter=fixture\n",
      );
      await g(checkout, ["add", ".gitattributes"]);
      await commit(checkout, "filtered asset");
      await g(repo, ["config", "filter.fixture.required", "true"]);
      await g(repo, ["config", "filter.fixture.smudge", "sleep 11 && cat"]);
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      const result = await recreate({ ...input, source });
      NodeAssert.equal(await g(result.path, ["rev-parse", "HEAD"]), source.head);
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(result.path, "tracked"), "utf8"),
        "retained source\n",
      );
    }),
  "an interrupted recreation intent fences later turns instead of creating another checkout": () =>
    fixture(async ({ repo, checkout, source, input }) => {
      await g(repo, ["worktree", "remove", checkout]);
      const directory = NodePath.join(
        source.binding.git_common_dir,
        "workspace-lifecycle/recreations",
      );
      await NodeFSP.mkdir(directory, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(directory, sha256(source.id) + ".json"),
        canonical({ state: "intent", source, owner: "original-turn", result: { path: checkout } }),
      );
      await NodeAssert.rejects(recreate({ ...input, owner: "later-turn" }), held("unknown"));
      NodeAssert.equal(await exists(checkout), false);
      NodeAssert.equal(await exists(input.alternatePath), false);
      NodeAssert.equal(
        await exists(NodePath.join(source.binding.git_common_dir, "refs/heads/task.lock")),
        false,
      );
    }),
  "manual deletion captures and reapplies sparse worktree configuration before checkout": () =>
    fixture(async ({ repo, checkout, input }) => {
      await NodeFSP.mkdir(NodePath.join(checkout, "included"));
      await NodeFSP.mkdir(NodePath.join(checkout, "excluded"));
      await NodeFSP.writeFile(NodePath.join(checkout, "included/file"), "retained\n");
      await NodeFSP.writeFile(NodePath.join(checkout, "excluded/file"), "retained but sparse\n");
      await g(checkout, ["add", "."]);
      await commit(checkout, "sparse source");
      await g(checkout, ["sparse-checkout", "set", "included"]);
      await NodeFSP.rm(checkout, { recursive: true });
      const source = await missingSource(repo, checkout);
      NodeAssert.equal(source.capturedConfig?.["core.sparsecheckout"], "true");
      const result = await recreate({ ...input, source });
      NodeAssert.equal(result.head, source.head);
      NodeAssert.equal(
        await NodeFSP.readFile(NodePath.join(checkout, "included/file"), "utf8"),
        "retained\n",
      );
      NodeAssert.equal(await exists(NodePath.join(checkout, "excluded/file")), false);
      NodeAssert.equal(await g(repo, ["rev-parse", "task"]), source.head);
    }),
};
