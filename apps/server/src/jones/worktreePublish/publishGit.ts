// oxlint-disable effecttsgo/node-builtin-import -- Bounded deterministic Git operations with isolated scratch objects.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as DateTime from "effect/DateTime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  WorktreePublishActiveConsumer,
  WorktreePublishFileEntry,
  WorktreePublishIntent,
  WorktreePublishOmissionCount,
  WorktreePublishOmissionReason,
  WorktreePublishOmittedEntry,
  WorktreePublishPreflight,
  WorktreePublishSecretWarning,
  WorktreeTakeoverFence,
} from "@t3tools/contracts/jones/worktreePublish";

import { readBounded, snapshot } from "../workspaceRetirement/Filesystem.ts";
import { makeDisclosure, type Disclosure } from "../workspaceInspection/disclosure.ts";
import { makeBoundedGit, nul, oid, workingStatus, type Git } from "../workspaceInspection/git.ts";
import {
  blobSizes,
  lfsPointer,
  MAX_TREE_BYTES,
  safePath,
  safeSymlink,
  visitBlobs,
  withSnapshotGit,
  type Entry,
} from "../workspaceInspection/snapshotGit.ts";
import {
  inferRemoteVisibility,
  isSupportedPushUrl,
  pushUrlFingerprint,
  remoteUrlFingerprint,
  sanitizeRemoteDisplay,
  sanitizeTransferBranchSlug,
  scanBytesForSecrets,
  scanTextForSecrets,
} from "./secretScan.ts";

const MAX_UNPUSHED_COMMITS = 256;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const TOO_LARGE = { reason: "size_limit", detail: "Exceeds 10 MiB limit" } as const;
const MAX_MANIFEST_ENTRIES = 500;
const NETWORK_TIMEOUT_MS = 60_000;
const DEFAULT_BRANCH_NAMES = new Set(["main", "master"]);

/**
 * What a failed clean-branch push may have done to the remote, as pushCleanBranch reports
 * it: "unchanged" when nothing was sent or the remote refused the push, "unknown" when a push was
 * sent and nothing says what became of it. An unknown outcome is kept for reconciliation rather
 * than reported as failed. Other operations leave it "unchanged".
 */
export type RemoteOutcome = "unchanged" | "unknown";

interface NetworkGitExit {
  readonly code: unknown;
  readonly stdout: string;
  readonly stderr: string;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class WorktreePublishGitError extends Error {
  readonly code: string;
  readonly remoteOutcome: RemoteOutcome;
  /** How a failed network command ended and what it had printed, null for any other error. */
  readonly exit: NetworkGitExit | null;
  constructor(
    code: string,
    message: string,
    options: { readonly remoteOutcome?: RemoteOutcome; readonly exit?: NetworkGitExit } = {},
  ) {
    super(message);
    this.name = "WorktreePublishGitError";
    this.code = code;
    this.remoteOutcome = options.remoteOutcome ?? "unchanged";
    this.exit = options.exit ?? null;
  }
}

/** The one repository a publication reads from and pushes to, fixed when it is inspected. */
export interface PushDestination {
  readonly remoteName: string;
  /** Where Git pushes after the owner's rewrite rules. It can hold a login: never store or show it. */
  readonly url: string;
  readonly remoteDisplay: string;
  readonly fingerprint: string;
  readonly repositoryFingerprint: string;
  /** The owner's fetch settings for this remote; empty when it fetches from somewhere else. */
  readonly fetchRefspecs: readonly string[];
}

/** Stands for the pinned destination in the arguments of a network command. */
const DESTINATION = "<destination>";

/**
 * Defines a remote that Git reads from and pushes to at exactly the pinned address. Its name is
 * made up for one command, so no saved remote settings apply to it: no command moves a local
 * reference. The same name stands in for the address, and Git rewrites an address once, so no saved
 * rewrite rule applies either, not even one for the whole pinned address.
 */
function destinationEnv(remote: string, { url }: PushDestination): NodeJS.ProcessEnv {
  const entries: ReadonlyArray<readonly [string, string]> = [
    [`remote.${remote}.url`, remote],
    [`url.${url}.insteadOf`, remote],
    [`url.${url}.pushInsteadOf`, remote],
  ];
  // Appended to any entries this server was started with.
  const inherited = Number(process.env.GIT_CONFIG_COUNT || "0");
  return {
    ...process.env,
    GIT_CONFIG_COUNT: String(inherited + entries.length),
    ...Object.fromEntries(
      entries.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${inherited + index}`, key],
        [`GIT_CONFIG_VALUE_${inherited + index}`, value],
      ]),
    ),
  };
}

interface NetworkGitOptions {
  /** What DESTINATION stands for in the arguments. */
  readonly destination?: PushDestination;
  readonly alternateObjectDir?: string;
  readonly timeoutMs?: number;
  readonly allowMissing?: boolean;
}

/**
 * Runs a Git command that may talk to a configured remote (ls-remote / push / fetch)
 * using the user's normal Git config and credential helpers, while never prompting
 * interactively and never taking optional locks.
 */
function runNetworkGit(
  cwd: string,
  args: readonly string[],
  options: NetworkGitOptions = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const remote = `jones-publish-${NodeCrypto.randomUUID()}`;
    const env: NodeJS.ProcessEnv = {
      ...(options.destination === undefined
        ? process.env
        : destinationEnv(remote, options.destination)),
      LC_ALL: "C",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      ...(options.alternateObjectDir === undefined
        ? {}
        : { GIT_ALTERNATE_OBJECT_DIRECTORIES: options.alternateObjectDir }),
    };
    NodeChildProcess.execFile(
      "git",
      [
        "--no-pager",
        "--no-optional-locks",
        "-C",
        cwd,
        ...args.map((arg) => (arg === DESTINATION ? remote : arg)),
      ],
      {
        env,
        encoding: "utf8",
        timeout: options.timeoutMs ?? NETWORK_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null && !(options.allowMissing && error.code === 1)) {
          reject(
            new WorktreePublishGitError(
              "git_command_failed",
              (stderr || error.message || "Git command failed.").trim().slice(0, 400),
              { exit: { code: error.code, stdout, stderr } },
            ),
          );
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/** Reads the full reference: Git's short name differs when a tag has the same name. */
async function readBranch(git: Git, root: string): Promise<string | null> {
  const ref = await git.text(root, ["symbolic-ref", "--quiet", "HEAD"], {
    allowMissing: true,
    limit: 4096,
  });
  const prefix = "refs/heads/";
  return ref.startsWith(prefix) ? ref.slice(prefix.length).trimEnd() : null;
}

async function readConfig(git: Git, root: string, key: string): Promise<string[]> {
  const text = await git.text(root, ["config", "--null", "--get-all", key], {
    allowMissing: true,
    limit: 16 * 1024,
  });
  return nul(text);
}

async function resolvePushRemote(git: Git, root: string, branch: string): Promise<PushDestination> {
  // Git itself answers, because the owner can choose the remote in any configuration file or in the
  // environment. It names none when nothing is configured.
  const { stdout } = await runNetworkGit(root, [
    "for-each-ref",
    "--format=%(push:remotename)",
    `refs/heads/${branch}`,
  ]);
  const remotes = (await runNetworkGit(root, ["remote"])).stdout.split("\n").filter(Boolean);
  const remoteName =
    stdout.split("\n")[0] ||
    (remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined);

  if (!remoteName) {
    throw new WorktreePublishGitError(
      "no_push_remote",
      "No Git push remote is configured for this checkout.",
    );
  }

  return resolveDestination(git, root, remoteName);
}

async function resolveDestination(
  git: Git,
  root: string,
  remoteName: string,
): Promise<PushDestination> {
  // Git itself answers, with the owner's own configuration, because rewrite rules can live there.
  const readUrls = async (...options: string[]) => {
    const { stdout } = await runNetworkGit(root, [
      "remote",
      "get-url",
      "--all",
      ...options,
      "--",
      remoteName,
    ]).catch(() => ({ stdout: "" }));
    // Spaces are part of an address. Only the final line break is Git's.
    return [...new Set(stdout.split("\n").slice(0, -1))];
  };
  const uniqueUrls = await readUrls("--push");
  if (uniqueUrls.length === 0) {
    throw new WorktreePublishGitError(
      "no_push_remote",
      `Configured remote '${remoteName}' has no URL.`,
    );
  }
  if (uniqueUrls.length > 1) {
    throw new WorktreePublishGitError(
      "ambiguous_push_remote",
      `Remote '${remoteName}' has multiple push URLs; publishing is blocked for safety.`,
    );
  }
  const pushUrl = uniqueUrls[0]!;
  if (!isSupportedPushUrl(pushUrl)) {
    throw new WorktreePublishGitError(
      "unsupported_remote_url",
      `Remote '${remoteName}' uses an unsupported push URL scheme.`,
    );
  }
  const originUrl = (await readConfig(git, root, "remote.origin.url")).at(-1) ?? pushUrl;
  const [fetchUrl] = await readUrls();
  const fetch = await runNetworkGit(
    root,
    ["config", "--null", "--get-all", `remote.${remoteName}.fetch`],
    { allowMissing: true },
  );
  return {
    remoteName,
    url: pushUrl,
    remoteDisplay: sanitizeRemoteDisplay(pushUrl),
    fingerprint: pushUrlFingerprint(pushUrl),
    repositoryFingerprint: remoteUrlFingerprint(originUrl),
    fetchRefspecs: fetchUrl === pushUrl ? nul(fetch.stdout) : [],
  };
}

/** The remote-tracking reference that the owner's fetch settings give a branch, null for none. */
function trackingReference(refspecs: readonly string[], fullRef: string): string | null {
  for (const refspec of refspecs) {
    const [source = "", target = ""] = refspec.replace(/^\+/, "").split(":");
    // A setting can also name a local branch. That one belongs to the owner.
    if (!target.startsWith("refs/remotes/")) continue;
    if (source === fullRef) return target;
    const [before = "", after] = source.split("*");
    if (after === undefined || fullRef.length < before.length + after.length) continue;
    if (!fullRef.startsWith(before) || !fullRef.endsWith(after)) continue;
    return target.replace("*", () => fullRef.slice(before.length, fullRef.length - after.length));
  }
  return null;
}

interface DestinationHeads {
  readonly heads: ReadonlyMap<string, string>;
  /** Null when the destination names none, as an empty repository does. */
  readonly defaultBranch: string | null;
}

async function readDestinationHeads(
  root: string,
  destination: PushDestination,
  pattern = "refs/heads/*",
): Promise<DestinationHeads> {
  const { stdout } = await runNetworkGit(
    root,
    ["ls-remote", "--symref", "--", DESTINATION, "HEAD", pattern],
    { destination },
  );
  const prefix = "refs/heads/";
  const heads = new Map<string, string>();
  let defaultBranch: string | null = null;
  for (const line of stdout.split("\n")) {
    const [value = "", ref = ""] = line.split("\t");
    if (ref === "HEAD" && value.startsWith(`ref: ${prefix}`)) {
      defaultBranch = value.slice(`ref: ${prefix}`.length);
    } else if (ref.startsWith(prefix) && oid.test(value)) {
      heads.set(ref.slice(prefix.length), value);
    }
  }
  return { heads, defaultBranch };
}

/**
 * Commits this checkout holds that are branch tips of the destination right now. Remote-tracking
 * references are no proof: they can describe another repository, such as the one a fork came from.
 */
async function confirmedOnDestination(
  git: Git,
  root: string,
  destination: PushDestination,
  { heads, defaultBranch }: DestinationHeads,
  branch: string,
  headSha: string | null,
): Promise<string[]> {
  if (heads.size === 0) return [];
  const readKnown = async () => {
    const types = await git.text(root, ["cat-file", "--batch-check"], {
      input: `${[...new Set(heads.values())].join("\n")}\n`,
    });
    return types.split("\n").flatMap((line) => {
      const [sha, type] = line.split(" ");
      return sha !== undefined && type === "commit" ? [sha] : [];
    });
  };
  let known = await readKnown();
  // Someone else can have moved a branch on. Fetch such tips without changing any reference.
  const fetchMissing = async (names: ReadonlyArray<string | null>) => {
    const missing = [...new Set(names)].filter((name) => {
      const tip = name === null ? undefined : heads.get(name);
      return tip !== undefined && !known.includes(tip);
    });
    if (missing.length === 0) return;
    await runNetworkGit(
      root,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--no-recurse-submodules",
        "--",
        DESTINATION,
        ...missing.map((name) => `refs/heads/${name}`),
      ],
      { destination, timeoutMs: 30_000 },
      // Without them more commits are scanned, or too many to publish.
    ).catch(() => undefined);
    known = await readKnown();
  };
  await fetchMissing([branch, defaultBranch]);

  // The checkout can start from any other branch, such as a release. The remote-tracking references
  // only say whether fetching the others can confirm more commits.
  const countUnconfirmed = (...followed: string[]) =>
    git.text(root, ["rev-list", "--count", "--stdin", ...followed], {
      input: `${[headSha, ...known.map((sha) => `^${sha}`)].join("\n")}\n`,
    });
  if (
    headSha !== null &&
    (await countUnconfirmed()) !==
      (await countUnconfirmed("--not", `--remotes=${destination.remoteName}`))
  ) {
    const prefix = `refs/remotes/${destination.remoteName}/`;
    const followed = await git.text(root, ["for-each-ref", "--format=%(refname)", prefix]);
    await fetchMissing(followed.split("\n").map((ref) => ref.slice(prefix.length)));
  }
  return known;
}

async function readRemoteRefOid(
  root: string,
  destination: PushDestination,
  fullRef: string,
): Promise<string | null> {
  const { stdout } = await runNetworkGit(
    root,
    ["ls-remote", "--refs", "--", DESTINATION, fullRef],
    { destination },
  );
  const lines = stdout.trim().split("\n").filter(Boolean);
  for (const line of lines) {
    const [sha, ref] = line.split("\t");
    if (ref === fullRef && sha !== undefined && oid.test(sha)) {
      return sha;
    }
  }
  return null;
}

async function detectInProgressGitOperation(git: Git, root: string): Promise<string | null> {
  const gitDir = (
    await git.text(root, ["rev-parse", "--path-format=absolute", "--git-dir"], { limit: 4096 })
  ).trim();
  const markers: ReadonlyArray<readonly [string, string]> = [
    ["MERGE_HEAD", "merge"],
    ["REBASE_HEAD", "rebase"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["BISECT_LOG", "bisect"],
  ];
  for (const [marker, label] of markers) {
    const exists = await NodeFSP.lstat(NodePath.join(gitDir, marker))
      .then(() => true)
      .catch(() => false);
    if (exists) return label;
  }
  return null;
}

async function checkFilterOrEolAttrs(
  git: Git,
  root: string,
  paths: readonly string[],
): Promise<Set<string>> {
  const flagged = new Set<string>();
  if (paths.length === 0) return flagged;
  const output = await git.text(root, ["check-attr", "-z", "--stdin", "filter"], {
    input: paths.join("\0") + "\0",
    allowMissing: true,
  });
  const parts = output.split("\0");
  // Output comes in 3-tuples: path, attr, value
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const filePath = parts[i]!;
    const attr = parts[i + 1]!;
    const value = parts[i + 2]!;
    if (attr === "filter" && value !== "unspecified" && value !== "unset" && value !== "false") {
      flagged.add(filePath);
    }
  }
  return flagged;
}

async function readIndexState(
  git: Git,
  root: string,
): Promise<{
  readonly hasUnmerged: boolean;
  readonly hasUnsupportedFlags: boolean;
}> {
  const stageRecords = await git.text(root, ["ls-files", "--stage", "-z"]);
  const hasUnmerged = nul(stageRecords).some((record) => {
    const tab = record.indexOf("\t");
    if (tab < 1) return false;
    const stage = record.slice(0, tab).split(" ")[2];
    return stage !== "0";
  });
  const flags = nul(await git.text(root, ["ls-files", "-v", "-z"]));
  const cached = ["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-only", "-z"];
  const hasUnsupportedFlags =
    flags.some((entry) => /^[Sa-z]/u.test(entry)) ||
    (await git.text(root, [...cached, "--ita-visible-in-index"])) !==
      (await git.text(root, [...cached, "--ita-invisible-in-index"]));
  return { hasUnmerged, hasUnsupportedFlags };
}

function sha256(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

async function readWorkingStatusBuckets(git: Git, root: string, excludes: string) {
  const entries = await workingStatus(git, root, excludes);
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  let ignoredCount = 0;
  for (const entry of entries) {
    if (entry.ignored) {
      ignoredCount += 1;
      continue;
    }
    if (entry.staged) staged.push(entry.path);
    if (entry.unstaged) unstaged.push(entry.path);
    if (entry.untracked) untracked.push(entry.path);
  }
  return { staged, unstaged, untracked, ignoredCount };
}

export interface PreflightContext {
  readonly requestId: string;
  readonly checkoutId: string;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly root: string;
  readonly deniedRoots: readonly string[];
  readonly intent: WorktreePublishIntent;
  readonly suggestedUntrackedPaths: readonly string[];
  readonly policyRevision: number;
  readonly sessionId: string;
  readonly activeConsumers: readonly WorktreePublishActiveConsumer[];
  readonly existingFence: WorktreeTakeoverFence | null;
}

export interface PreflightInspection {
  readonly preflight: WorktreePublishPreflight;
  readonly commonDirDigest: string;
  readonly destination: PushDestination | null;
  /** Null when the destination could not be read or names no default branch. */
  readonly defaultBranch: string | null;
  /** The commits a publication would add to the destination. A push may send no others. */
  readonly commits: readonly string[];
  readonly content: SnapshotContent;
}

interface SnapshotChange {
  readonly path: string;
  readonly mode: string;
  /** Null when the path was deleted. */
  readonly id: string | null;
}

/** Everything a snapshot of a review can send, fixed by object ID. */
export interface SnapshotContent {
  /** What was staged, and which paths differed or were untracked. */
  readonly stateDigest: string;
  readonly staged: readonly SnapshotChange[];
  readonly working: readonly SnapshotChange[];
  /** The untracked files an owner can add. */
  readonly untracked: readonly SnapshotChange[];
  /** Tracked changes that stay out. */
  readonly omissionCounts: readonly WorktreePublishOmissionCount[];
}

async function readChangedPaths(git: Git, root: string, excludes: string) {
  const index = await git.text(root, ["ls-files", "--stage", "-z"]);
  const status = await readWorkingStatusBuckets(git, root, excludes);
  const { staged, unstaged, untracked } = status;
  const stateDigest = sha256(JSON.stringify([index, staged, unstaged, untracked]));
  return { index, status, stateDigest };
}

type Refusal = Omit<WorktreePublishOmittedEntry, "path">;

/** One file as it is on disk, null when it is missing, or why it stays out of a snapshot. */
async function readWorkingFile(
  disclosure: Disclosure,
  root: string,
  path: string,
  deniedRoots: readonly string[],
): Promise<{ readonly mode: string; readonly bytes: Buffer } | Refusal | null> {
  const before = await disclosure.state(path);
  if (before.kind === "missing") return null;
  if (before.kind === "symlink") {
    const target = await NodeFSP.readlink(NodePath.join(root, path), { encoding: "buffer" }).catch(
      () => null,
    );
    return target === null || safeSymlink(root, path, target, deniedRoots) === null
      ? { reason: "unsafe_path" }
      : { mode: "120000", bytes: target };
  }
  if (before.kind !== "file") {
    return { reason: before.kind === "unsafe_path" ? "unsafe_path" : "unsafe_type" };
  }
  if (before.stats.size > BigInt(MAX_FILE_BYTES)) return TOO_LARGE;
  const bytes = await readBounded(NodePath.join(root, path), MAX_FILE_BYTES).catch(() => null);
  const after = await disclosure.state(path);
  return bytes === null || after.kind !== "file" || snapshot(after.stats) !== snapshot(before.stats)
    ? { reason: "changed_during_read" }
    : { mode: (before.stats.mode & 0o111n) === 0n ? "100644" : "100755", bytes };
}

/**
 * Reads what a snapshot would send and what the owner sees of it in one pass. The push sends these
 * object IDs and never decides again what belongs in a snapshot.
 */
async function inspectSnapshotContent(git: Git, ctx: PreflightContext, headSha: string | null) {
  const { root, deniedRoots } = ctx;
  const omittedFiles: WorktreePublishOmittedEntry[] = [];
  const secretWarnings: WorktreePublishSecretWarning[] = [];
  const disclosure = await makeDisclosure(git, root, deniedRoots);
  const { index, status, stateDigest } = await readChangedPaths(git, root, disclosure.excludes);
  const untrackedPaths = status.untracked.slice(0, MAX_MANIFEST_ENTRIES);
  const stagedRecords =
    headSha === null
      ? []
      : nul(
          await git.text(root, [
            "diff-index",
            "--cached",
            "--raw",
            "-z",
            "--no-renames",
            "--no-abbrev",
            "--ignore-submodules=none",
            headSha,
          ]),
        );
  // Each record is `:<old mode> <mode> <old id> <id> <status>`, followed by its path.
  const stagedDiff = stagedRecords.flatMap((record, position) => {
    if (position % 2 === 1) return [];
    const [, mode = "", , id = "", status = ""] = record.split(" ");
    return [{ path: stagedRecords[position + 1]!, mode, id, status }];
  });

  const filtered = await checkFilterOrEolAttrs(git, root, [
    ...new Set([...stagedDiff.map(({ path }) => path), ...status.unstaged, ...untrackedPaths]),
  ]);
  const ignored = await disclosure.ignored(untrackedPaths);
  const refusePath = (path: string): Refusal | null => {
    const unsafe = safePath(root, path, deniedRoots);
    if (unsafe !== null) return { reason: unsafe, detail: "Protected or unsafe path" };
    return filtered.has(path)
      ? { reason: "git_filter", detail: "Path uses a Git clean/smudge filter" }
      : null;
  };
  const refuseContent = (
    source: "staged" | "working" | "untracked",
    path: string,
    bytes: Buffer,
  ): Refusal | null => {
    if (lfsPointer(bytes)) return { reason: "lfs_pointer", detail: "Git LFS pointer" };
    const findings = scanBytesForSecrets(bytes, source, path);
    if (findings.length === 0) return null;
    secretWarnings.push(...findings);
    return { reason: "secret_suspected", detail: `Matched ${findings[0]!.rule}` };
  };

  const stagedRefusals = new Map<string, Refusal>();
  const stagedBlobs = new Map<string, Entry[]>();
  for (const change of stagedDiff) {
    const refusal =
      refusePath(change.path) ?? (change.mode === "160000" ? { reason: "submodule" } : null);
    if (refusal !== null) stagedRefusals.set(change.path, refusal);
    else if (change.status !== "D") {
      stagedBlobs.set(change.id, [...(stagedBlobs.get(change.id) ?? []), change]);
    }
  }
  const sizes = await blobSizes(git, root, [...stagedBlobs.values()].flat());
  for (const [id, size] of sizes) {
    if (size <= MAX_FILE_BYTES) continue;
    sizes.delete(id);
    for (const { path } of stagedBlobs.get(id)!) stagedRefusals.set(path, TOO_LARGE);
  }
  await visitBlobs(git, root, sizes, (id, bytes) => {
    for (const { path, mode } of stagedBlobs.get(id)!) {
      const refusal =
        mode === "120000" && safeSymlink(root, path, bytes, deniedRoots) === null
          ? { reason: "unsafe_path" as const }
          : refuseContent("staged", path, bytes);
      if (refusal !== null) stagedRefusals.set(path, refusal);
    }
  });
  const staged: SnapshotChange[] = [];
  const stagedFiles: WorktreePublishFileEntry[] = [];
  for (const change of stagedDiff) {
    const refusal = stagedRefusals.get(change.path);
    if (refusal !== undefined) {
      omittedFiles.push({ path: change.path, ...refusal });
      continue;
    }
    const deleted = change.status === "D";
    staged.push({ path: change.path, mode: change.mode, id: deleted ? null : change.id });
    stagedFiles.push({
      path: change.path,
      status: deleted ? "deleted" : change.status === "A" ? "added" : "modified",
      sizeBytes: null,
    });
  }

  const blobId = (bytes: Buffer) =>
    NodeCrypto.createHash(headSha?.length === 64 ? "sha256" : "sha1")
      .update(`blob ${bytes.byteLength}\0`)
      .update(bytes)
      .digest("hex");
  const readChange = async (source: "working" | "untracked", path: string) => {
    git.assertActive();
    const file =
      refusePath(path) ??
      (ignored.has(path) ? { reason: "ignored" as const } : null) ??
      (await readWorkingFile(disclosure, root, path, deniedRoots));
    if (file === null) return { change: { path, mode: "0", id: null }, sizeBytes: null };
    const refusal = "reason" in file ? file : refuseContent(source, path, file.bytes);
    if (refusal !== null || "reason" in file) {
      omittedFiles.push({ path, ...refusal! });
      return null;
    }
    const { mode, bytes } = file;
    return { change: { path, mode, id: blobId(bytes) }, sizeBytes: bytes.byteLength };
  };

  const working: SnapshotChange[] = [];
  const unstagedFiles: WorktreePublishFileEntry[] = [];
  const submodules = new Set(
    nul(index).flatMap((record) =>
      record.startsWith("160000 ") ? [record.slice(record.indexOf("\t") + 1)] : [],
    ),
  );
  for (const path of status.unstaged) {
    if (submodules.has(path)) {
      omittedFiles.push({ path, reason: "submodule" });
      continue;
    }
    const read = await readChange("working", path);
    if (read === null) continue;
    working.push(read.change);
    unstagedFiles.push({
      path,
      status: read.change.id === null ? "deleted" : "modified",
      sizeBytes: read.sizeBytes,
    });
  }
  const omissionCounts = new Map<WorktreePublishOmissionReason, number>();
  for (const { reason } of omittedFiles) {
    omissionCounts.set(reason, (omissionCounts.get(reason) ?? 0) + 1);
  }

  // Untracked files are never included on their own; the owner may opt in to safe ones.
  const untracked: SnapshotChange[] = [];
  const untrackedCandidates: WorktreePublishFileEntry[] = [];
  for (const path of untrackedPaths) {
    const read = await readChange("untracked", path);
    if (read === null || read.change.id === null) continue;
    if (read.change.mode === "120000") {
      omittedFiles.push({ path, reason: "unsafe_type" });
      continue;
    }
    untracked.push(read.change);
    untrackedCandidates.push({
      path,
      status: "untracked",
      sizeBytes: read.sizeBytes,
      ...(ctx.suggestedUntrackedPaths.includes(path) ? { suggested: true } : {}),
    });
  }

  const content: SnapshotContent = {
    stateDigest,
    staged,
    working,
    untracked,
    omissionCounts: [...omissionCounts].map(([reason, count]) => ({ reason, count })),
  };
  return {
    content,
    secretWarnings,
    omittedFiles,
    stagedFiles: stagedFiles.slice(0, MAX_MANIFEST_ENTRIES),
    stagedCount: staged.length,
    unstagedFiles: unstagedFiles.slice(0, MAX_MANIFEST_ENTRIES),
    unstagedCount: working.length,
    untrackedCandidates,
    hasDirtyTracked: status.staged.length > 0 || status.unstaged.length > 0,
    ignoredCount: status.ignoredCount,
  };
}

/** Arguments and input that walk the commits of a branch which the confirmed ones do not contain. */
const unpushed = (headSha: string, confirmed: readonly string[]) => ({
  input: `${[headSha, ...confirmed.map((sha) => `^${sha}`)].join("\n")}\n`,
});

/** Reads every commit a push would add to the destination. Rejects when one cannot be read. */
async function scanUnpushedCommits(
  git: Git,
  root: string,
  headSha: string,
  confirmed: readonly string[],
  deniedRoots: readonly string[],
): Promise<{
  readonly count: number;
  readonly commits: readonly string[];
  readonly subjects: string[];
  readonly secretWarnings: WorktreePublishSecretWarning[];
  readonly blockers: string[];
}> {
  // Two lines for each commit: `commit <id>`, then its short ID and title.
  const listed = (
    await git.text(
      root,
      ["rev-list", `--max-count=${MAX_UNPUSHED_COMMITS + 1}`, "--format=%h %s", "--stdin"],
      unpushed(headSha, confirmed),
    )
  ).split("\n");
  const commitLines = listed.flatMap((line, index) =>
    index % 2 === 0 && line !== "" ? [line.slice("commit ".length)] : [],
  );

  const blockers: string[] = [];
  if (commitLines.length > MAX_UNPUSHED_COMMITS) {
    blockers.push(
      `More than ${MAX_UNPUSHED_COMMITS} unpushed commits; push manually to inspect before sharing.`,
    );
    const total = ["rev-list", "--count", "--stdin"];
    return {
      count: Number(await git.text(root, total, unpushed(headSha, confirmed))),
      commits: [],
      subjects: [],
      secretWarnings: [],
      blockers,
    };
  }

  const subjects = commitLines.map((_, index) => listed[2 * index + 1]!.slice(0, 200));

  const secretWarnings: WorktreePublishSecretWarning[] = [];
  const seenWarning = new Set<string>();
  const addWarning = (w: WorktreePublishSecretWarning) => {
    const key = `${w.source}:${w.commitSha ?? ""}:${w.path}:${w.rule}`;
    if (!seenWarning.has(key) && secretWarnings.length < 50) {
      seenWarning.add(key);
      secretWarnings.push(w);
    }
  };

  for (const commitSha of commitLines) {
    git.assertActive();
    const touchedPaths = nul(
      await git.text(
        root,
        // -c also names what a merge commit itself changed.
        ["diff-tree", "--no-commit-id", "--name-only", "-r", "-c", "-z", "--root", commitSha],
        { limit: 1024 * 1024 },
      ),
    );
    for (const filePath of touchedPaths) {
      const reason = safePath(root, filePath, deniedRoots);
      if (reason === "protected_path") {
        addWarning({
          source: "commit",
          path: filePath,
          commitSha,
          rule: "protected_path",
        });
      }
    }
    const shown = await git.bytes(
      root,
      [
        "show",
        "--format=%B%x00",
        "--patch",
        "--no-color",
        "--no-ext-diff",
        "--unified=0",
        commitSha,
      ],
      { limit: 1024 * 1024 },
    );
    // Scan commit message + added diff lines
    const messageEnd = shown.indexOf(0);
    let currentFile = "(commit-message)";
    const addedLinesByFile = new Map([
      [currentFile, [shown.subarray(0, messageEnd).toString("utf8")]],
    ]);
    for (const line of shown
      .subarray(messageEnd + 1)
      .toString("utf8")
      .split("\n")) {
      if (line.startsWith("+++ b/")) {
        currentFile = line.slice(6);
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        const list = addedLinesByFile.get(currentFile) ?? [];
        list.push(line.slice(1));
        addedLinesByFile.set(currentFile, list);
      }
    }
    for (const [file, lines] of addedLinesByFile) {
      for (const finding of scanTextForSecrets(lines.join("\n"), "commit", file, commitSha)) {
        addWarning(finding);
      }
    }
  }

  return {
    count: commitLines.length,
    commits: commitLines,
    subjects,
    secretWarnings,
    blockers,
  };
}

export async function inspectCheckoutForPublish(
  ctx: PreflightContext,
): Promise<PreflightInspection> {
  const controller = new AbortController();
  const git = makeBoundedGit(performance.now() + 90_000, controller.signal, 30_000);
  const inspectedAt = DateTime.formatIso(DateTime.nowUnsafe());
  const blockers: string[] = [];
  const secretWarnings: WorktreePublishSecretWarning[] = [];

  const commonDirRaw = (
    await git.text(ctx.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      limit: 4096,
    })
  ).trim();
  const commonDirReal = await NodeFSP.realpath(commonDirRaw).catch(() => commonDirRaw);
  const commonDirDigest = sha256(commonDirReal);

  const headRaw = (
    await git.text(ctx.root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      allowMissing: true,
      limit: 256,
    })
  ).trim();
  const headSha = oid.test(headRaw) ? headRaw : null;

  const branch = await readBranch(git, ctx.root);

  if (headSha === null) {
    blockers.push("Checkout has no commits (unborn HEAD).");
  }
  if (branch === null) {
    blockers.push("Checkout is in a detached HEAD state; a named branch is required.");
  }

  const inProgress = await detectInProgressGitOperation(git, ctx.root);
  if (inProgress !== null) {
    blockers.push(`A Git ${inProgress} is currently in progress in this checkout.`);
  }

  const indexState = await readIndexState(git, ctx.root);
  if (indexState.hasUnmerged) {
    blockers.push("Resolve merge conflicts in the index before publishing.");
  }
  if (indexState.hasUnsupportedFlags) {
    blockers.push("Sparse, assume-unchanged, or intent-to-add index entries are unsupported.");
  }

  let destination: PushDestination | null = null;
  let confirmed: readonly string[] | null = null;
  let defaultBranch: string | null = null;
  let remoteTipSha: string | null = null;
  let isFastForward = false;
  let isDefaultBranch = false;
  let remoteVisibility: WorktreePublishPreflight["remoteVisibility"] = "unknown";

  if (branch !== null) {
    try {
      destination = await resolvePushRemote(git, ctx.root, branch);
      remoteVisibility = inferRemoteVisibility(destination.url);
      isDefaultBranch = DEFAULT_BRANCH_NAMES.has(branch);
      try {
        const remote = await readDestinationHeads(ctx.root, destination);
        defaultBranch = remote.defaultBranch;
        isDefaultBranch ||= branch === defaultBranch;
        remoteTipSha = remote.heads.get(branch) ?? null;
        confirmed = await confirmedOnDestination(
          git,
          ctx.root,
          destination,
          remote,
          branch,
          headSha,
        );
        if (remoteTipSha === null) {
          isFastForward = headSha !== null;
        } else if (headSha !== null) {
          // Empty once the remote's commit is part of this history; fails when it is not known here.
          isFastForward = await git
            .text(ctx.root, ["rev-list", "--max-count=1", remoteTipSha, `^${headSha}`], {
              limit: 128,
            })
            .then(
              (missing) => missing === "",
              () => false,
            );
        }
      } catch (err) {
        blockers.push(
          err instanceof Error
            ? `Unable to inspect remote '${destination.remoteName}': ${err.message}`
            : `Unable to inspect remote '${destination.remoteName}'.`,
        );
      }
    } catch (err) {
      blockers.push(err instanceof Error ? err.message : "Unable to resolve push remote.");
    }
  }

  // Scan unpushed commits. Without the remote's branches it is unknown which those are, and the
  // blocker above already stops the publication.
  let unpushedCount = 0;
  let commits: readonly string[] = [];
  let unpushedSubjects: string[] = [];
  if (headSha !== null && confirmed !== null) {
    try {
      const commitScan = await scanUnpushedCommits(
        git,
        ctx.root,
        headSha,
        confirmed,
        ctx.deniedRoots,
      );
      unpushedCount = commitScan.count;
      commits = commitScan.commits;
      unpushedSubjects = commitScan.subjects;
      secretWarnings.push(...commitScan.secretWarnings);
      blockers.push(...commitScan.blockers);
    } catch {
      blockers.push(
        "The unpushed commits could not be checked for secrets; push manually after inspecting them.",
      );
    }
  }

  const inspected = await inspectSnapshotContent(git, ctx, headSha);
  secretWarnings.push(...inspected.secretWarnings);

  // Compute deterministic binding digest covering exact checkout state + remote tip + policy
  const bindingPayload = JSON.stringify({
    v: 2,
    requestId: ctx.requestId,
    sessionId: ctx.sessionId,
    checkoutId: ctx.checkoutId,
    commonDirDigest,
    branch,
    headSha,
    remoteName: destination?.remoteName ?? null,
    pushUrlFingerprint: destination?.fingerprint ?? null,
    defaultBranch,
    remoteTipSha,
    unpushedSubjects,
    intent: ctx.intent,
    policyRevision: ctx.policyRevision,
    content: inspected.content,
    omitted: inspected.omittedFiles.map((o) => `${o.reason}:${o.path}`).sort(),
    secrets: secretWarnings
      .map((s) => `${s.source}:${s.commitSha ?? ""}:${s.path}:${s.rule}`)
      .sort(),
    existingFence: ctx.existingFence
      ? `${ctx.existingFence.fenceId}:${ctx.existingFence.state}:${ctx.existingFence.generation}`
      : null,
  });
  const bindingDigest = sha256(bindingPayload);

  const preflight: WorktreePublishPreflight = {
    inspectedAt,
    checkoutId: ctx.checkoutId,
    projectId: ctx.projectId,
    projectTitle: ctx.projectTitle,
    branch,
    headSha,
    remoteName: destination?.remoteName ?? null,
    remoteDisplay: destination?.remoteDisplay ?? null,
    remoteVisibility,
    remoteTipSha,
    unpushedCount,
    unpushedSubjects,
    isFastForward,
    isDefaultBranch,
    hasDirtyTracked: inspected.hasDirtyTracked,
    stagedFiles: inspected.stagedFiles,
    stagedCount: inspected.stagedCount,
    unstagedFiles: inspected.unstagedFiles,
    unstagedCount: inspected.unstagedCount,
    untrackedCandidates: inspected.untrackedCandidates,
    omittedFiles: inspected.omittedFiles.slice(0, MAX_MANIFEST_ENTRIES),
    ignoredCount: inspected.ignoredCount,
    secretWarnings,
    blockers,
    activeConsumers: [...ctx.activeConsumers],
    existingFence: ctx.existingFence,
    bindingDigest,
  };

  return {
    preflight,
    commonDirDigest,
    destination,
    defaultBranch,
    commits,
    content: inspected.content,
  };
}

/** What the owner approved about the destination. */
interface PushReview {
  /** Its default branch, null when it named none. */
  readonly defaultBranch: string | null;
  /** The commits it did not have. */
  readonly commits: readonly string[];
}

interface CommitToSend {
  readonly git: Git;
  readonly root: string;
  readonly destination: PushDestination;
  readonly review: PushReview;
  /** The checked-out branch and its commit, which the review is about. */
  readonly branch: string;
  readonly headSha: string;
  /** What is sent: that commit, or a snapshot built on it. */
  readonly sha: string;
  readonly fullRef: string;
  readonly expectedTip: string | null;
  readonly alternateObjectDir?: string;
}

/**
 * Finds the other branches of the destination that hold every commit the review left out, or
 * rejects when some branch no longer does.
 */
async function findCommitHolders(
  remote: DestinationHeads,
  { git, root, destination, review, branch, headSha, fullRef, expectedTip }: CommitToSend,
): Promise<ReadonlyArray<readonly [name: string, tip: string]>> {
  const confirmed = await confirmedOnDestination(git, root, destination, remote, branch, headSha);
  const list = async (held: readonly string[]) =>
    (
      await git.text(
        root,
        ["rev-list", `--max-count=${review.commits.length + 1}`, "--stdin"],
        unpushed(headSha, held),
      )
    )
      .split("\n")
      .filter(Boolean);
  const missing = await list(confirmed);
  if (missing.some((sha) => !review.commits.includes(sha))) throw commitsChanged();

  const holders: Array<readonly [string, string]> = [];
  const covers = async (more: ReadonlyArray<readonly [string, string]>) => {
    const held = [...holders, ...more].map(([, tip]) => tip);
    return (
      (await list(expectedTip === null ? held : [expectedTip, ...held])).length === missing.length
    );
  };
  let candidates = [...remote.heads]
    .filter(([name, tip]) => confirmed.includes(tip) && `refs/heads/${name}` !== fullRef)
    .sort(([a], [b]) => Number(b === remote.defaultBranch) - Number(a === remote.defaultBranch));
  while (!(await covers([]))) {
    // The shortest start of the list that covers the rest ends with a branch that is needed.
    let low = 1;
    let high = candidates.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (await covers(candidates.slice(0, middle))) high = middle;
      else low = middle + 1;
    }
    const holder = candidates[low - 1];
    if (holder === undefined) throw commitsChanged();
    holders.push(holder);
    candidates = candidates.slice(0, low - 1);
  }
  return holders;
}

const commitsChanged = () =>
  new WorktreePublishGitError(
    "unpushed_commits_changed",
    "Another branch of the remote changed, so more commits could be sent than the review showed. Refresh and review again.",
  );

/** Git's line about one branch in the report of a failed push, undefined when it gave none. */
const pushReport = ({ exit }: WorktreePublishGitError, fullRef: string) =>
  exit?.stdout.split("\n").find((line) => line.split("\t")[1]?.endsWith(`:${fullRef}`));

/** Git ends with these before it knows the remote's branches, so before it sends anything. */
const NEVER_CONNECTED =
  /^fatal: (?:unable to access |Could not read from remote|the remote end hung up upon initial)/m;

/**
 * Whether a failed push certainly left the branch alone: Git's report names the refusal, or Git
 * stopped before it sent anything. A connection lost later leaves no report, or one without the
 * branch, and the remote may still store the commit after that.
 */
const pushWasRefused = (failure: WorktreePublishGitError, fullRef: string) =>
  /^!\t.*\t\[(?:remote )?rejected\]/.test(pushReport(failure, fullRef) ?? "") ||
  (failure.exit?.stdout === "" &&
    (failure.exit.code === 1 || NEVER_CONNECTED.test(failure.exit.stderr)));

/**
 * Sends one commit to one branch and returns once a read shows it there. Git sends nothing if that
 * branch, or one that holds the commits the review left out, moved. Returns true when a remote
 * without atomic pushes may have taken such commits. A late change of the default branch is missed.
 */
async function sendCommit(input: CommitToSend): Promise<boolean> {
  const { root, destination, review, sha, fullRef, expectedTip } = input;
  const name = fullRef.slice("refs/heads/".length);
  const tipChanged = () =>
    new WorktreePublishGitError(
      "remote_tip_changed",
      `Remote branch '${name}' changed since preflight. Nothing was sent.`,
    );
  const before = await readDestinationHeads(root, destination);
  if (before.defaultBranch !== review.defaultBranch) {
    throw new WorktreePublishGitError(
      "remote_default_changed",
      "The remote's default branch changed since preflight. Refresh and review again.",
    );
  }
  if ((before.heads.get(name) ?? null) !== expectedTip) throw tipChanged();
  if (sha === expectedTip) return false;
  const holders = await findCommitHolders(before, input).catch((cause) => {
    throw cause instanceof WorktreePublishGitError
      ? cause
      : new WorktreePublishGitError(
          "commit_check_failed",
          "The commits to send could not be compared with the remote. Nothing was sent.",
        );
  });
  const push = (...options: string[]) =>
    runNetworkGit(
      root,
      [
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--no-recurse-submodules",
        ...options,
        `--force-with-lease=${fullRef}:${expectedTip ?? ""}`,
        ...holders.map(([holder, tip]) => `--force-with-lease=refs/heads/${holder}:${tip}`),
        "--",
        DESTINATION,
        `${sha}:${fullRef}`,
        ...holders.map(([holder, tip]) => `${tip}:refs/heads/${holder}`),
      ],
      {
        destination,
        ...(input.alternateObjectDir === undefined
          ? {}
          : { alternateObjectDir: input.alternateObjectDir }),
      },
    ).then(
      () => null,
      (cause: WorktreePublishGitError) => cause,
    );
  let failure = await push(...(holders.length === 0 ? [] : ["--atomic"]));
  const separate = failure?.exit?.stderr.includes("does not support --atomic push") === true;
  if (separate) failure = await push();
  // This read can prove that the commit arrived, but not that it never will.
  const observed = await readRemoteRefOid(root, destination, fullRef).catch(() => null);
  if (observed === sha) return separate && failure !== null;
  if (failure !== null && pushWasRefused(failure, fullRef)) {
    const report = pushReport(failure, fullRef) ?? "";
    if (report.includes("(stale info)")) throw tipChanged();
    if (report.includes("(atomic push failed)")) throw commitsChanged();
    throw failure;
  }
  throw new WorktreePublishGitError(
    failure === null ? "push_verification_failed" : "push_outcome_unknown",
    failure === null
      ? `Remote branch '${name}' did not show the expected commit after the push.`
      : `The push of '${name}' failed, and the remote may have stored it anyway: ${failure.message}`,
    { remoteOutcome: "unknown" },
  );
}

export async function pushCleanBranch(input: {
  readonly root: string;
  readonly destination: PushDestination;
  readonly review: PushReview;
  readonly branch: string;
  readonly pinnedHeadSha: string;
  /** The branch's reviewed tip. The inspection found that the pinned commit builds on it. */
  readonly expectedRemoteTipSha: string | null;
}): Promise<{
  readonly verifiedSha: string;
  readonly fullRef: string;
  readonly mayHoldMore: boolean;
}> {
  const { root, destination, branch, pinnedHeadSha } = input;
  const fullRef = `refs/heads/${branch}`;
  const git = makeBoundedGit(performance.now() + 300_000, new AbortController().signal, 30_000);
  const mayHoldMore = await sendCommit({
    git,
    root,
    destination,
    review: input.review,
    branch,
    headSha: pinnedHeadSha,
    sha: pinnedHeadSha,
    fullRef,
    expectedTip: input.expectedRemoteTipSha,
  });
  // The push itself moves no local reference. Without this one the branch only looks unpublished.
  const tracking = trackingReference(destination.fetchRefspecs, fullRef);
  if (tracking !== null) {
    await git
      .text(root, ["update-ref", "--no-deref", tracking, pinnedHeadSha])
      .catch(() => undefined);
  }
  return { verifiedSha: pinnedHeadSha, fullRef, mayHoldMore };
}

/** Applies reviewed changes to the scratch index and commits the resulting tree. */
async function commitSnapshotChanges(
  git: Git,
  bare: string,
  indexFile: string,
  parent: string,
  changes: readonly SnapshotChange[],
  message: string,
): Promise<string> {
  if (changes.length > 0) {
    // Deletions go first: a file can take the place of a directory, and the other way round.
    const ordered = [...changes].sort((a, b) => Number(a.id !== null) - Number(b.id !== null));
    await git.bytes(bare, ["update-index", "-z", "--index-info"], {
      indexFile,
      input: ordered
        .map(({ path, mode, id }) =>
          id === null ? `0 ${"0".repeat(parent.length)}\t${path}\0` : `${mode} ${id}\t${path}\0`,
        )
        .join(""),
    });
  }
  const tree = (await git.text(bare, ["write-tree"], { indexFile })).trim();
  const commit = (
    await git.text(
      bare,
      [
        "-c",
        "user.name=Jones Code",
        "-c",
        "user.email=worktree-publish@jones.invalid",
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        message,
      ],
      { limit: 256 },
    )
  ).trim();
  if (!oid.test(commit)) {
    throw new WorktreePublishGitError("wip_build_failed", "Failed to create WIP snapshot commit.");
  }
  return commit;
}

/** Sends exactly the reviewed content, or nothing when the checkout no longer matches it. */
export async function pushWipSnapshot(input: {
  readonly requestId: string;
  readonly root: string;
  readonly deniedRoots: readonly string[];
  readonly destination: PushDestination;
  readonly review: PushReview;
  readonly branch: string;
  readonly pinnedHeadSha: string;
  readonly content: SnapshotContent;
  readonly approvedUntrackedPaths: readonly string[];
}): Promise<{
  readonly fullRef: string;
  readonly stagedCommit: string;
  readonly workingCommit: string;
  readonly mayHoldMore: boolean;
}> {
  const { root, content, pinnedHeadSha } = input;
  const git = makeBoundedGit(performance.now() + 120_000, new AbortController().signal, 45_000);
  const fullRef = sanitizeTransferBranchSlug(input.branch, input.requestId);
  const disclosure = await makeDisclosure(git, root, input.deniedRoots);
  const working = [
    ...content.working,
    ...content.untracked.filter(({ path }) => input.approvedUntrackedPaths.includes(path)),
  ];
  const changed = (what: string) =>
    new WorktreePublishGitError(
      "stale_preflight",
      `${what} changed since preflight. Refresh and review again.`,
    );

  return withSnapshotGit(git, root, input.deniedRoots, async (bare, scratch) => {
    let totalBytes = 0;
    for (const { path, mode, id } of working) {
      const file = await readWorkingFile(disclosure, root, path, input.deniedRoots);
      if (file === null && id === null) continue;
      if (file === null || "reason" in file || file.mode !== mode) throw changed(`File '${path}'`);
      totalBytes += file.bytes.byteLength;
      if (totalBytes > MAX_TREE_BYTES) {
        throw new WorktreePublishGitError(
          "wip_size_limit",
          "WIP snapshot exceeds maximum transfer size.",
        );
      }
      const stored = await git.text(bare, ["hash-object", "-w", "--stdin"], {
        input: file.bytes,
        limit: 128,
      });
      if (stored.trim() !== id) throw changed(`File '${path}'`);
    }

    const indexFile = NodePath.join(scratch, "snapshot.index");
    await git.bytes(bare, ["read-tree", pinnedHeadSha], { indexFile });
    const stagedCommit = await commitSnapshotChanges(
      git,
      bare,
      indexFile,
      pinnedHeadSha,
      content.staged,
      `Jones WIP snapshot (staged) from ${input.branch}`,
    );
    const workingCommit = await commitSnapshotChanges(
      git,
      bare,
      indexFile,
      stagedCommit,
      working,
      `Jones WIP snapshot (working tree) from ${input.branch}`,
    );
    const { stateDigest } = await readChangedPaths(git, root, disclosure.excludes);
    if (stateDigest !== content.stateDigest) throw changed("The set of changed files");

    // The commit disappears with the scratch repository, so no local reference may record it.
    const mayHoldMore = await sendCommit({
      git,
      root,
      destination: input.destination,
      review: input.review,
      branch: input.branch,
      headSha: pinnedHeadSha,
      sha: workingCommit,
      fullRef,
      expectedTip: null,
      alternateObjectDir: NodePath.join(bare, "objects"),
    });
    return { fullRef, stagedCommit, workingCommit, mayHoldMore };
  });
}

async function readCommit(git: Git, root: string, revision: string): Promise<string | null> {
  const found = (
    await git.text(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], {
      allowMissing: true,
      limit: 256,
    })
  ).trim();
  return oid.test(found) ? found : null;
}

/**
 * Moves the checked-out branch and its files from one commit to a later one. Git keeps HEAD and
 * the branch locked from before `findObstacle` runs until the branch has moved, so a switch or a
 * commit made meanwhile is refused instead of being moved along. Returns the obstacle, if any.
 */
async function moveCheckedOutBranch<Obstacle>(
  root: string,
  from: string,
  to: string,
  findObstacle: () => Promise<Obstacle | null>,
): Promise<Obstacle | null> {
  const child = NodeChildProcess.spawn(
    "git",
    ["--no-pager", "-C", root, "update-ref", "-m", "reclaim: Fast-forward", "--stdin"],
    // Stopped with SIGTERM, on which Git removes its locks.
    { env: { ...process.env, LC_ALL: "C" }, timeout: 3 * NETWORK_TIMEOUT_MS },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(0, 400);
  });
  child.stdin.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => {
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
  // Ending the input without a commit drops the transaction and its locks.
  const finish = () => {
    child.stdin.end();
    return closed;
  };
  const replies = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (command: string) => {
    child.stdin.write(`${command}\n`);
    if ((await replies.next()).value === `${command}: ok`) return;
    await finish();
    throw new WorktreePublishGitError(
      "git_command_failed",
      stderr.trim() || "Git could not move the branch.",
    );
  };
  try {
    try {
      await ask("start");
      child.stdin.write(`update HEAD ${to} ${from}\n`);
      await ask("prepare");
    } catch (error) {
      const obstacle = await findObstacle();
      if (obstacle !== null) return obstacle;
      throw error;
    }
    const obstacle = await findObstacle();
    if (obstacle !== null) return obstacle;
    // Otherwise a file that was only touched counts as edited.
    await runNetworkGit(root, ["update-index", "-q", "--refresh"], { allowMissing: true });
    // Refuses, before it writes anything, to replace an edited or untracked file.
    await runNetworkGit(root, ["read-tree", "-m", "-u", from, to]);
    await ask("commit");
    return null;
  } finally {
    await finish();
  }
}

export async function reclaimFastForwardLocalBranch(input: {
  readonly root: string;
  readonly branch: string;
  readonly handoffSha: string | null;
  readonly releaseSha: string | null;
  /** Where the handover went; null when an older server did not record it. */
  readonly destinationFingerprint: string | null;
  readonly fastForward: boolean;
}): Promise<{
  readonly fastForwarded: boolean;
  readonly localDiverged: boolean;
  readonly warning: string | null;
}> {
  const { root, branch, handoffSha, releaseSha } = input;
  const fullRef = `refs/heads/${branch}`;
  const openGit = () =>
    makeBoundedGit(performance.now() + 30_000, new AbortController().signal, 15_000);
  const skip = (reason: string) => ({
    fastForwarded: false,
    localDiverged: false,
    warning: `${reason}; skipped fast-forward.`,
  });

  const git = openGit();
  const readDivergence = async (outcome: string) => {
    const tip = await readCommit(git, root, fullRef);
    return handoffSha === null || tip === null || tip === handoffSha
      ? null
      : {
          fastForwarded: false,
          localDiverged: true,
          warning: `Local branch (${tip.slice(0, 8)}) diverged from handoff commit (${handoffSha.slice(0, 8)}); ${outcome}.`,
        };
  };
  if (!input.fastForward || releaseSha === null) {
    return (
      (await readDivergence("reconcile manually")) ?? {
        fastForwarded: false,
        localDiverged: false,
        warning: null,
      }
    );
  }
  if (handoffSha === null) return skip("The handoff commit was not recorded");

  // The checkout can have moved to other work since the handover, even at the handoff commit.
  const findObstacle = async () => {
    const git = openGit();
    const diverged = await readDivergence("skipped fast-forward");
    if (diverged !== null) return diverged;
    const checkedOut = (
      await git.text(root, ["symbolic-ref", "--quiet", "HEAD"], { allowMissing: true, limit: 4096 })
    ).trim();
    if (checkedOut !== fullRef) {
      const current = checkedOut.replace(/^refs\/heads\//, "").slice(0, 160);
      return skip(
        `The worktree has ${current || "a detached HEAD"} checked out, not ${branch.slice(0, 160)}`,
      );
    }
    for (const operation of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
      if ((await readCommit(git, root, operation)) !== null) {
        return skip("Local worktree has an unfinished merge or cherry-pick");
      }
    }
    const disclosure = await makeDisclosure(git, root, []);
    const status = await readWorkingStatusBuckets(git, root, disclosure.excludes);
    return status.staged.length > 0 || status.unstaged.length > 0
      ? skip("Local worktree has uncommitted tracked edits")
      : null;
  };

  const early = await findObstacle();
  if (early !== null) return early;
  const destination = await resolvePushRemote(git, root, branch);
  // Another repository can hold the released commit without the peer having pushed it here.
  if (destination.fingerprint !== input.destinationFingerprint) {
    return skip(
      input.destinationFingerprint === null
        ? "The handover did not record which address it was pushed to"
        : `This branch now pushes to another address (${destination.remoteDisplay.slice(0, 160)}) than at the handover`,
    );
  }
  const pushedTip = await readRemoteRefOid(root, destination, fullRef);
  await runNetworkGit(root, ["fetch", "--", DESTINATION, fullRef], { destination });
  const fetched = openGit();
  const contains = async (tip: string | null, sha: string) =>
    tip !== null &&
    (await readCommit(fetched, root, tip)) !== null &&
    (await readCommit(fetched, root, sha)) !== null &&
    (await fetched.text(root, ["rev-list", "-1", sha, `^${tip}`], { limit: 256 })).trim() === "";
  // The commit can also be here because another local branch has it.
  if (!(await contains(pushedTip, releaseSha))) {
    return skip(`The released commit (${releaseSha.slice(0, 8)}) is not on the pushed branch`);
  }
  if (!(await contains(releaseSha, handoffSha))) {
    return skip(`The released commit (${releaseSha.slice(0, 8)}) does not build on the handoff`);
  }
  return (
    (await moveCheckedOutBranch(root, handoffSha, releaseSha, findObstacle)) ?? {
      fastForwarded: true,
      localDiverged: false,
      warning: null,
    }
  );
}

export async function removeExactScratchPath(scratchPath: string): Promise<void> {
  const tmpReal = await NodeFSP.realpath(NodeOS.tmpdir()).catch(() => NodeOS.tmpdir());
  const normalized = NodePath.resolve(scratchPath);
  const rel = NodePath.relative(tmpReal, normalized);
  if (
    rel.startsWith("..") ||
    NodePath.isAbsolute(rel) ||
    !NodePath.basename(normalized).startsWith("jones-workspace-snapshot-")
  ) {
    return;
  }
  await NodeFSP.rm(normalized, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Compares a ref with a commit on the destination of an earlier push; "unknown" when it cannot be
 * read, or when nothing proves that the remote still pushes there: another repository's branches
 * say nothing about it.
 */
export async function compareRemoteRef(input: {
  readonly root: string;
  readonly remoteName: string;
  /** Null for a push recorded before fingerprints were kept. */
  readonly destinationFingerprint: string | null;
  readonly fullRef: string;
  readonly expectedSha: string;
}): Promise<"matches" | "differs" | "unknown"> {
  try {
    const controller = new AbortController();
    const git = makeBoundedGit(performance.now() + 10_000, controller.signal, 5_000);
    const destination = await resolveDestination(git, input.root, input.remoteName);
    if (destination.fingerprint !== input.destinationFingerprint) return "unknown";
    const observed = await readRemoteRefOid(input.root, destination, input.fullRef);
    return observed === input.expectedSha ? "matches" : "differs";
  } catch {
    return "unknown";
  }
}

/** The checked-out branch's short name, or null for a detached HEAD. Rejects when Git fails. */
export async function readCheckedOutBranch(root: string): Promise<string | null> {
  const controller = new AbortController();
  const git = makeBoundedGit(performance.now() + 10_000, controller.signal, 5_000);
  return readBranch(git, root);
}

/**
 * The digest of the repository's common directory, which keys takeover fences. Null means
 * it could not be resolved: a caller deciding whether a branch may be pushed must treat
 * that as unknown fence state and refuse, never as a branch without a fence.
 */
export async function computeCommonDirDigest(root: string): Promise<string | null> {
  try {
    const controller = new AbortController();
    const git = makeBoundedGit(performance.now() + 10_000, controller.signal, 5_000);
    const commonRaw = (
      await git.text(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        limit: 4096,
      })
    ).trim();
    if (!commonRaw) return null;
    const real = await NodeFSP.realpath(commonRaw).catch(() => commonRaw);
    return sha256(real);
  } catch {
    return null;
  }
}
