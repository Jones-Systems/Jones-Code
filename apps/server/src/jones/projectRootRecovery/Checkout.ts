// oxlint-disable effecttsgo/node-builtin-import -- Bounded Git and filesystem adapter for one project root; callers own the Effect lifetime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { exists, git } from "../workspaceRetirement/Filesystem.ts";
import { partialCloneRefusal } from "../git/fullClone.ts";

/** What a registered project root was while it existed: enough to put it back. */
export interface RootFacts {
  readonly kind: "linked_worktree" | "main_checkout";
  /** Absolute shared Git directory; a bare repository for many Jones roots. */
  readonly commonDir: string;
  /** Short branch name, or null when HEAD was detached. */
  readonly branch: string | null;
  readonly head: string | null;
  readonly originUrl: string | null;
}

export type RecoveryStep =
  | {
      readonly type: "worktree";
      readonly commonDir: string;
      readonly branch: string | null;
      readonly head: string | null;
    }
  | {
      readonly type: "clone";
      readonly url: string;
      readonly branch: string | null;
      readonly source: "recorded_origin" | "repository_identity";
    };

export type Recreated =
  | {
      readonly type: "worktree";
      readonly commonDir: string;
      readonly checkout:
        | { readonly type: "branch"; readonly branch: string }
        | { readonly type: "tracking_branch"; readonly branch: string }
        | { readonly type: "detached"; readonly ref: string; readonly reason: string };
    }
  | {
      readonly type: "clone";
      readonly url: string;
      readonly source: "recorded_origin" | "repository_identity";
      readonly branch: string | null;
    };

/** A refusal or failed Git step. The message is bounded and carries no credentials. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
class CheckoutRecoveryError extends Error {
  override readonly name = "CheckoutRecoveryError";
}

const CLONE_TIMEOUT_MS = 120_000;
const WORKTREE_TIMEOUT_MS = 60_000;

export const redactCredentials = (text: string) =>
  text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1");

const lastLine = (text: string) =>
  redactCredentials(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? "",
  ).slice(0, 300);

// A failed execFile carries Git's stderr in its message, after the command line.
function gitFailure(step: string, cause: unknown): CheckoutRecoveryError {
  const record =
    typeof cause === "object" && cause !== null ? (cause as Record<string, unknown>) : {};
  const text = typeof record.stderr === "string" ? record.stderr : String(record.message ?? "");
  const detail = lastLine(text);
  return new CheckoutRecoveryError(detail === "" ? `${step} failed` : `${step} failed: ${detail}`, {
    cause,
  });
}

const output = async (cwd: string, args: readonly string[], timeout?: number) =>
  (await git(cwd, args, timeout)).toString().trim();

const optionalOutput = (cwd: string, args: readonly string[]) =>
  output(cwd, args).then(
    (value) => (value === "" ? null : value),
    () => null,
  );

/**
 * Reads the recovery facts of a checkout whose top level is exactly `root`. A bare repository,
 * a non-Git folder or a folder nested inside a checkout has none.
 */
export async function observeRootFacts(root: string): Promise<RootFacts | null> {
  let lines: string[];
  try {
    lines = (
      await output(root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--absolute-git-dir",
        "--show-toplevel",
      ])
    ).split("\n");
  } catch {
    return null;
  }
  const [commonDir, gitDir, topLevel] = lines;
  if (!commonDir || !gitDir || !topLevel) return null;
  const [realRoot, realTop, realCommon, realGit] = await Promise.all(
    [root, topLevel, commonDir, gitDir].map((path) =>
      NodeFSP.realpath(path).catch(() => NodePath.resolve(path)),
    ),
  );
  if (realRoot !== realTop) return null;
  const [branch, head, originUrl] = await Promise.all([
    optionalOutput(root, ["symbolic-ref", "-q", "--short", "HEAD"]),
    optionalOutput(root, ["rev-parse", "--verify", "-q", "HEAD"]),
    optionalOutput(root, ["config", "--get", "remote.origin.url"]),
  ]);
  return {
    kind: realGit === realCommon ? "main_checkout" : "linked_worktree",
    commonDir: realCommon!,
    branch,
    head,
    originUrl,
  };
}

/**
 * Recovery order: the recorded linked worktree's own repository, then a clone of its recorded
 * origin, then the project's repository identity remote. No step means nothing to restore from.
 */
export function planRecovery(input: {
  readonly facts: RootFacts | null;
  readonly commonDirExists: boolean;
  readonly repositoryRemoteUrl: string | null;
}): RecoveryStep[] {
  const { facts } = input;
  const steps: RecoveryStep[] = [];
  if (facts?.kind === "linked_worktree" && input.commonDirExists)
    steps.push({
      type: "worktree",
      commonDir: facts.commonDir,
      branch: facts.branch,
      head: facts.head,
    });
  if (facts?.originUrl)
    steps.push({
      type: "clone",
      url: facts.originUrl,
      branch: facts.branch,
      source: "recorded_origin",
    });
  else if (input.repositoryRemoteUrl)
    steps.push({
      type: "clone",
      url: input.repositoryRemoteUrl,
      branch: facts?.branch ?? null,
      source: "repository_identity",
    });
  return steps;
}

const safeName = (branch: string | null) =>
  branch !== null && branch !== "" && !branch.startsWith("-") ? branch : null;

const refExists = async (cwd: string, ref: string) =>
  (await optionalOutput(cwd, ["rev-parse", "--verify", "-q", "--end-of-options", ref])) !== null;

async function checkedOutElsewhere(commonDir: string, branch: string) {
  const listing = await output(commonDir, ["worktree", "list", "--porcelain"]);
  return listing.split("\n").some((line) => line === `branch refs/heads/${branch}`);
}

async function defaultRef(commonDir: string): Promise<string | null> {
  const remoteHead = await optionalOutput(commonDir, [
    "symbolic-ref",
    "-q",
    "refs/remotes/origin/HEAD",
  ]);
  for (const ref of [
    remoteHead,
    "refs/heads/main",
    "refs/remotes/origin/main",
    "refs/heads/master",
    "refs/remotes/origin/master",
  ])
    if (ref !== null && (await refExists(commonDir, `${ref}^{commit}`))) return ref;
  return null;
}

async function requireAbsent(root: string) {
  if (await exists(root))
    throw new CheckoutRecoveryError("the project folder path is occupied again");
}

async function addWorktree(commonDir: string, root: string, args: readonly string[]) {
  await requireAbsent(root);
  await NodeFSP.mkdir(NodePath.dirname(root), { recursive: true });
  try {
    await git(commonDir, ["worktree", "add", ...args], WORKTREE_TIMEOUT_MS);
  } catch (cause) {
    throw gitFailure("git worktree add", cause);
  }
}

/** Re-registers `root` as a worktree of its recorded repository. Never removes anything. */
async function restoreWorktree(
  root: string,
  step: Extract<RecoveryStep, { type: "worktree" }>,
): Promise<Recreated> {
  const { commonDir } = step;
  // Drops only the stale registration of the missing folder, so its branch is free again.
  try {
    await git(commonDir, ["worktree", "prune"]);
  } catch (cause) {
    throw gitFailure("git worktree prune", cause);
  }
  const branch = safeName(step.branch);
  let reason = "the recorded branch is unavailable";
  if (branch !== null) {
    if (await refExists(commonDir, `refs/heads/${branch}`)) {
      if (!(await checkedOutElsewhere(commonDir, branch))) {
        await addWorktree(commonDir, root, ["--", root, branch]);
        return { type: "worktree", commonDir, checkout: { type: "branch", branch } };
      }
      reason = `branch ${branch} is checked out in another worktree`;
    } else if (await refExists(commonDir, `refs/remotes/origin/${branch}`)) {
      await addWorktree(commonDir, root, ["--track", "-b", branch, "--", root, `origin/${branch}`]);
      return { type: "worktree", commonDir, checkout: { type: "tracking_branch", branch } };
    } else {
      reason = `branch ${branch} no longer exists`;
    }
  } else if (step.branch === null) {
    reason = "the folder was on a detached HEAD";
  }
  if (step.head !== null && (await refExists(commonDir, `${step.head}^{commit}`))) {
    await addWorktree(commonDir, root, ["--detach", "--", root, step.head]);
    return {
      type: "worktree",
      commonDir,
      checkout: { type: "detached", ref: step.head, reason },
    };
  }
  const fallback = await defaultRef(commonDir);
  if (fallback === null)
    throw new CheckoutRecoveryError("the repository has no default branch commit to check out");
  await addWorktree(commonDir, root, ["--detach", "--", root, fallback]);
  return {
    type: "worktree",
    commonDir,
    checkout: {
      type: "detached",
      ref: fallback.replace(/^refs\/(heads|remotes)\//, ""),
      reason,
    },
  };
}

// The clone uses the owner's Git configuration (credential helpers, URL rewrites) but never prompts.
function cloneEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of Object.keys(env))
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/.test(key))
      delete env[key];
  return env;
}

function runClone(parent: string, args: readonly string[]) {
  // Full clones only: refuse partial or shallow clone options before Git runs.
  const refusal = partialCloneRefusal(args);
  if (refusal !== null) return Promise.reject(new Error(refusal));
  return new Promise<void>((resolve, reject) =>
    NodeChildProcess.execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      { cwd: parent, env: cloneEnv(), timeout: CLONE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) =>
        error ? reject(Object.assign(error, { stderr: String(stderr) })) : resolve(),
    ),
  );
}

async function restoreClone(
  root: string,
  step: Extract<RecoveryStep, { type: "clone" }>,
): Promise<Recreated> {
  const parent = NodePath.dirname(root);
  await requireAbsent(root);
  await NodeFSP.mkdir(parent, { recursive: true });
  try {
    await runClone(parent, ["clone", "--quiet", "--", step.url, root]);
  } catch (cause) {
    throw gitFailure("git clone", cause);
  }
  let branch = await optionalOutput(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const recorded = safeName(step.branch);
  // Return to the recorded branch when the remote still has it; otherwise stay on the default.
  if (
    recorded !== null &&
    recorded !== branch &&
    (await refExists(root, `refs/remotes/origin/${recorded}`))
  ) {
    try {
      await git(root, ["checkout", "-q", recorded]);
      branch = recorded;
    } catch {
      // The default branch checkout is still a usable project root.
    }
  }
  return { type: "clone", url: step.url, source: step.source, branch };
}

/** Runs the planned steps in order until one recreates `root`. Requires `root` to be absent. */
export async function recreateRoot(
  root: string,
  steps: readonly RecoveryStep[],
): Promise<{ readonly recreated: Recreated | null; readonly failures: readonly string[] }> {
  const failures: string[] = [];
  for (const step of steps) {
    if (await exists(root)) {
      failures.push("the project folder path is occupied again");
      break;
    }
    try {
      const recreated =
        step.type === "worktree"
          ? await restoreWorktree(root, step)
          : await restoreClone(root, step);
      return { recreated, failures };
    } catch (cause) {
      failures.push(
        cause instanceof CheckoutRecoveryError
          ? cause.message
          : `${step.type === "worktree" ? "worktree" : "clone"} step failed`,
      );
    }
  }
  return { recreated: null, failures };
}

export function describeRecreated(root: string, recreated: Recreated): string {
  if (recreated.type === "clone") {
    const origin =
      recreated.source === "recorded_origin" ? "its recorded origin" : "the project's repository";
    const branch = recreated.branch === null ? "" : ` on branch ${recreated.branch}`;
    return `Jones Code recreated the missing project folder ${root} by cloning ${redactCredentials(recreated.url)} (${origin})${branch}.`;
  }
  const where = `as a Git worktree of ${recreated.commonDir}`;
  const { checkout } = recreated;
  switch (checkout.type) {
    case "branch":
      return `Jones Code recreated the missing project folder ${root} ${where} on its recorded branch ${checkout.branch}.`;
    case "tracking_branch":
      return `Jones Code recreated the missing project folder ${root} ${where} on branch ${checkout.branch}, restored from origin/${checkout.branch}.`;
    case "detached":
      return `Jones Code recreated the missing project folder ${root} ${where}, detached at ${checkout.ref} because ${checkout.reason}.`;
  }
}
