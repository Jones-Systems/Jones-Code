// oxlint-disable effecttsgo/node-builtin-import -- Bounded synthetic Git fixtures with exact teardown; shared with the dependency-free Node runner.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { readSource, resolveSource, objectGit, SOURCE_LIMITS } from "./SourceBroker.ts";
import {
  checkConversationDirectoryPlacement,
  createConversationDirectory,
  disposeConversationDirectory,
  inspectConversationDirectory,
  resumeConversationDirectory,
} from "./ConversationDirectory.ts";

async function fixture(run: (root: string) => Promise<void>) {
  const parent = NodePath.join(NodeOS.homedir(), "Library", "Caches");
  await NodeFSP.mkdir(parent, { recursive: true });
  const root = await NodeFSP.mkdtemp(NodePath.join(parent, "jones-c9-fixture-"));
  try {
    await run(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
    NodeAssert.equal(await NodeFSP.stat(root).catch(() => null), null);
  }
}
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "init.defaultBranch=main",
      "-c",
      "user.name=C9 Fixture",
      "-c",
      "user.email=c9@example.invalid",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      maxBuffer: 1024 * 1024,
    },
  ).trim();
async function treeDigest(root: string) {
  const hash = NodeCrypto.createHash("sha256");
  async function visit(directory: string) {
    for (const name of (await NodeFSP.readdir(directory)).sort()) {
      const file = NodePath.join(directory, name);
      const stat = await NodeFSP.lstat(file);
      hash.update(NodePath.relative(root, file));
      if (stat.isDirectory()) await visit(file);
      else hash.update(await NodeFSP.readFile(file));
    }
  }
  await visit(root);
  return hash.digest("hex");
}

export const sourceCases = {
  "source reads use the recorded objects, resist worktree/config traps, and leave refs/index/objects unchanged":
    () =>
      fixture(async (root) => {
        const repo = NodePath.join(root, "repo");
        const state = NodePath.join(root, "state");
        await NodeFSP.mkdir(repo);
        await NodeFSP.mkdir(state);
        git(repo, "init", "--template=");
        await NodeFSP.writeFile(NodePath.join(repo, "AGENTS.md"), "Instructions at first commit\n");
        await NodeFSP.writeFile(NodePath.join(repo, "file.txt"), "first source needle\n");
        await NodeFSP.writeFile(NodePath.join(repo, ".gitattributes"), "*.txt diff=c9trap\n");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "first");
        const first = await resolveSource(repo, "main");
        await NodeFSP.writeFile(NodePath.join(repo, "file.txt"), "second source\n");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "second");
        const second = await resolveSource(repo, "main");
        const trap = NodePath.join(root, "trap.sh");
        const touched = NodePath.join(root, "trap-touched");
        await NodeFSP.writeFile(trap, `#!/bin/sh\ntouch '${touched}'\nexit 99\n`, { mode: 0o700 });
        git(repo, "config", "diff.external", trap);
        git(repo, "config", "diff.c9trap.textconv", trap);
        await NodeFSP.writeFile(NodePath.join(repo, "file.txt"), "uncommitted decoy\n");
        const directory = await createConversationDirectory(state, [repo, first.commonDirectory]);
        NodeAssert.deepEqual(await NodeFSP.readdir(directory.path), []);
        const before = await treeDigest(NodePath.join(repo, ".git"));
        NodeAssert.equal(
          await readSource(first, { operation: "read", path: "file.txt" }),
          "first source needle\n",
        );
        NodeAssert.match(await readSource(first, { operation: "list" }), /AGENTS.md/);
        NodeAssert.match(
          await readSource(first, { operation: "search", query: "needle" }),
          /first source needle/,
        );
        NodeAssert.match(await readSource(first, { operation: "log" }), /first/);
        NodeAssert.match(await readSource(second, { operation: "show" }), /second/);
        NodeAssert.match(
          await readSource(second, { operation: "diff", from: first.commit }),
          /second source/,
        );
        NodeAssert.equal(await treeDigest(NodePath.join(repo, ".git")), before);
        NodeAssert.equal(await NodeFSP.stat(touched).catch(() => null), null);
        NodeAssert.deepEqual(await NodeFSP.readdir(directory.path), []);
        await NodeAssert.rejects(
          readSource(first, { operation: "read", path: "../outside" }),
          /invalid_request/,
        );
        await NodeAssert.rejects(
          readSource(first, { operation: "diff", from: "HEAD" }),
          /invalid_request/,
        );
        NodeAssert.equal(await disposeConversationDirectory(directory), "disposed");
      }),

  "a start without a base prefers the local default branch once it contains the tracking ref": () =>
    fixture(async (repo) => {
      git(repo, "init", "--template=");
      const addCommit = (name: string) => {
        git(repo, "commit", "--allow-empty", "-qm", name);
        return git(repo, "rev-parse", "HEAD");
      };
      const first = addCommit("first");
      // No remote: the checked-out branch.
      NodeAssert.equal((await resolveSource(repo)).baseRef, "refs/heads/main");

      const track = (sha: string) => git(repo, "update-ref", "refs/remotes/origin/main", sha);
      track(first);
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const second = addCommit("second");
      git(repo, "checkout", "-q", "-b", "task", first);
      const fork = addCommit("fork");
      const selected = async () => {
        const { baseRef, commit } = await resolveSource(repo);
        return { baseRef, commit };
      };

      // Auto-pull moved local main ahead of the tracking ref.
      const local = { baseRef: "refs/heads/main", commit: second };
      NodeAssert.deepEqual(await selected(), local);
      track(second);
      NodeAssert.deepEqual(await selected(), local);

      // Local main is behind, diverged, then missing.
      git(repo, "update-ref", "refs/heads/main", first);
      const tracking = { baseRef: "refs/remotes/origin/main", commit: second };
      NodeAssert.deepEqual(await selected(), tracking);
      git(repo, "update-ref", "refs/heads/main", fork);
      NodeAssert.deepEqual(await selected(), tracking);
      git(repo, "update-ref", "-d", "refs/heads/main");
      NodeAssert.deepEqual(await selected(), tracking);
    }),

  "source output and child lifetime are bounded, with no uncancelled background reader": () =>
    fixture(async (root) => {
      const repo = NodePath.join(root, "repo");
      await NodeFSP.mkdir(repo);
      git(repo, "init", "--template=");
      await NodeFSP.writeFile(NodePath.join(repo, "large"), "x".repeat(SOURCE_LIMITS.bytes + 1));
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "large");
      const snapshot = await resolveSource(repo, "main");
      await NodeAssert.rejects(readSource(snapshot, { operation: "read", path: "large" }), /limit/);
      const bin = NodePath.join(root, "bin");
      await NodeFSP.mkdir(bin);
      const pidFile = NodePath.join(root, "pid");
      await NodeFSP.writeFile(
        NodePath.join(bin, "git"),
        `#!/bin/sh\necho $$ > '${pidFile}'\nexec /bin/sleep 10\n`,
        { mode: 0o700 },
      );
      const oldPath = process.env.PATH;
      try {
        process.env.PATH = `${bin}:${oldPath}`;
        await NodeAssert.rejects(objectGit(["log"], { timeoutMs: 1000 }), /limit/);
        const pid = Number(await NodeFSP.readFile(pidFile, "utf8"));
        NodeAssert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      } finally {
        process.env.PATH = oldPath;
      }
    }),

  "placement allows broad registrations and refuses checkout, reserved, invalid and temporary roots":
    () =>
      fixture(async (root) => {
        const state = NodePath.join(root, "state");
        await NodeFSP.mkdir(state);
        const canonicalState = await NodeFSP.realpath(state);
        const conversationRoot = NodePath.join(canonicalState, "conversation-workspaces");
        const planned = await checkConversationDirectoryPlacement(state, [], [root]);
        NodeAssert.equal(planned, conversationRoot);
        await NodeAssert.rejects(NodeFSP.lstat(planned), { code: "ENOENT" });

        const alias = NodePath.join(root, "state-alias");
        await NodeFSP.symlink(state, alias, NodePath.sep === "\\" ? "junction" : "dir");
        await NodeAssert.rejects(checkConversationDirectoryPlacement(state, [alias]), {
          rule: "excluded_root",
        });
        for (const reserved of [conversationRoot, NodePath.join(conversationRoot, "missing")]) {
          await NodeAssert.rejects(checkConversationDirectoryPlacement(state, [], [reserved]), {
            rule: "reserved_root_registered",
          });
        }
        await NodeAssert.rejects(
          checkConversationDirectoryPlacement(
            state,
            [],
            [NodePath.join(alias, "conversation-workspaces", "missing")],
          ),
          { rule: "reserved_root_registered" },
        );
        await NodeAssert.rejects(checkConversationDirectoryPlacement(NodeOS.tmpdir(), []), {
          rule: "system_temp",
        });

        const gitFile = NodePath.join(state, ".git");
        await NodeFSP.writeFile(gitFile, "gitdir: /elsewhere");
        await NodeAssert.rejects(checkConversationDirectoryPlacement(state, []), {
          rule: "git_checkout",
        });
        await NodeFSP.unlink(gitFile);
        await NodeFSP.symlink(root, conversationRoot, NodePath.sep === "\\" ? "junction" : "dir");
        await NodeAssert.rejects(checkConversationDirectoryPlacement(state, []), {
          rule: "invalid_root",
        });
      }),

  "exact empty disposal and same-path resume preserve nonempty content and refuse checkout/temp placement":
    () =>
      fixture(async (root) => {
        const state = NodePath.join(root, "state");
        const repo = NodePath.join(root, "repo");
        await NodeFSP.mkdir(state);
        await NodeFSP.mkdir(repo);
        git(repo, "init", "--template=");
        const identity = await createConversationDirectory(state, [repo]);
        await NodeFSP.writeFile(NodePath.join(identity.path, "owned-note"), "retain me");
        NodeAssert.equal(await disposeConversationDirectory(identity), "conversation_dir_nonempty");
        NodeAssert.equal(
          await NodeFSP.readFile(NodePath.join(identity.path, "owned-note"), "utf8"),
          "retain me",
        );
        await NodeFSP.unlink(NodePath.join(identity.path, "owned-note"));
        NodeAssert.equal(await disposeConversationDirectory(identity), "disposed");
        const resumed = await resumeConversationDirectory(identity);
        NodeAssert.equal(resumed.path, identity.path);
        NodeAssert.deepEqual(await NodeFSP.readdir(resumed.path), []);
        NodeAssert.equal(await disposeConversationDirectory(resumed), "disposed");
        const inRepo = NodePath.join(repo, "state");
        await NodeFSP.mkdir(inRepo);
        await NodeAssert.rejects(createConversationDirectory(inRepo, []), /Git checkout/);
        await NodeAssert.rejects(createConversationDirectory(state, [root]), /excluded root/);
      }),

  "conversation state accepts an empty .git directory and refuses gitfile checkouts": () =>
    fixture(async (root) => {
      // Git ignores an empty .git directory, such as a stray one in a home directory.
      const strayParent = NodePath.join(root, "stray");
      await NodeFSP.mkdir(NodePath.join(strayParent, ".git"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(strayParent, "state"));
      const identity = await createConversationDirectory(NodePath.join(strayParent, "state"), [
        NodePath.join(root, "missing-checkout"),
        NodePath.join(root, "missing-checkout"),
      ]);
      NodeAssert.equal(await disposeConversationDirectory(identity), "disposed");
      // A linked worktree marks itself with a gitfile rather than a directory.
      const linked = NodePath.join(root, "linked");
      await NodeFSP.mkdir(NodePath.join(linked, "state"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(linked, ".git"), "gitdir: /elsewhere\n");
      await NodeAssert.rejects(
        createConversationDirectory(NodePath.join(linked, "state"), []),
        /Git checkout/,
      );
    }),

  "conversation directory survives dynamic st_dev changes while rejecting replacements": () =>
    fixture(async (root) => {
      const state = NodePath.join(root, "state");
      await NodeFSP.mkdir(state);
      const identity = await createConversationDirectory(state, []);
      const staleDeviceIdentity = {
        ...identity,
        device: `${BigInt(identity.device) + 4n}`,
      };

      NodeAssert.equal(await inspectConversationDirectory(staleDeviceIdentity), "empty");
      await NodeFSP.writeFile(NodePath.join(identity.path, "note.txt"), "keep");
      NodeAssert.equal(
        await inspectConversationDirectory(staleDeviceIdentity),
        "conversation_dir_nonempty",
      );
      NodeAssert.equal(
        await disposeConversationDirectory(staleDeviceIdentity),
        "conversation_dir_nonempty",
      );
      await NodeFSP.unlink(NodePath.join(identity.path, "note.txt"));
      NodeAssert.equal(await disposeConversationDirectory(staleDeviceIdentity), "disposed");

      const resumed = await resumeConversationDirectory(staleDeviceIdentity);
      NodeAssert.equal(resumed.path, identity.path);
      // A different inode at the same path must still be rejected.
      const rejected = async (identity: typeof resumed) => {
        NodeAssert.equal(await inspectConversationDirectory(identity), "replaced");
        for (const change of [disposeConversationDirectory, resumeConversationDirectory])
          await NodeAssert.rejects(change(identity), /Conversation directory identity changed/);
      };
      await rejected({ ...resumed, inode: `${BigInt(resumed.inode) + 1n}` });
      // Replacing the directory with a symlink must also be rejected.
      const target = NodePath.join(root, "symlink-target");
      await NodeFSP.mkdir(target);
      await NodeFSP.rmdir(resumed.path);
      await NodeFSP.symlink(target, resumed.path, NodePath.sep === "\\" ? "junction" : "dir");
      await rejected(resumed);
      await NodeFSP.unlink(resumed.path);
    }),
};
