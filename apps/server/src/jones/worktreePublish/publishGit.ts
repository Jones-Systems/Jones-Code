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
import { makeDisclosure, MAX_PATHS } from "../workspaceInspection/disclosure.ts";
import { makeBoundedGit, nul, oid, workingStatus, type Git } from "../workspaceInspection/git.ts";
import {
  blobSizes,
  indexEntries,
  lfsPointer,
  MAX_TREE_BYTES,
  safePath,
  safeSymlink,
  treeEntries,
  visitBlobs,
  withSnapshotGit,
  type Entry,
} from "../workspaceInspection/snapshotGit.ts";
import {
  inferRemoteVisibility,
  isSupportedPushUrl,
  remoteUrlFingerprint,
  sanitizeRemoteDisplay,
  sanitizeTransferBranchSlug,
  scanBytesForSecrets,
  scanTextForSecrets,
} from "./secretScan.ts";

const MAX_UNPUSHED_COMMITS = 256;
const MAX_SUBJECTS = 20;
const MAX_UNTRACKED_FILE_BYTES = 10 * 1024 * 1024;
const MAX_MANIFEST_ENTRIES = 500;
const NETWORK_TIMEOUT_MS = 60_000;
const DEFAULT_BRANCH_NAMES = new Set(["main", "master"]);

/**
 * What a failed clean-branch push may have done to the remote, as pushCleanBranch reports
 * it: "unchanged" when nothing was sent or the remote read back unchanged, "unknown" when a
 * push was sent and its effect could not be confirmed. An unknown outcome is kept for
 * reconciliation rather than reported as failed. Other operations leave it "unchanged".
 */
export type RemoteOutcome = "unchanged" | "unknown";

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class WorktreePublishGitError extends Error {
  readonly code: string;
  readonly remoteOutcome: RemoteOutcome;
  /** The Git command was killed at its time limit, so the remote may have finished it anyway. */
  readonly timedOut: boolean;
  constructor(
    code: string,
    message: string,
    options: { readonly remoteOutcome?: RemoteOutcome; readonly timedOut?: boolean } = {},
  ) {
    super(message);
    this.name = "WorktreePublishGitError";
    this.code = code;
    this.remoteOutcome = options.remoteOutcome ?? "unchanged";
    this.timedOut = options.timedOut ?? false;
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
  /** Keeps the local record of the remote current; empty when it fetches from somewhere else. */
  readonly fetchRefspecs: readonly string[];
}

/** A remote that exists only for one Git command and names exactly the pinned destination. */
const DESTINATION = "jones-publish-destination";

function destinationEnv(destination: PushDestination, updateTracking: boolean): NodeJS.ProcessEnv {
  const { url, fetchRefspecs } = destination;
  const entries: ReadonlyArray<readonly [string, string]> = [
    [`remote.${DESTINATION}.url`, url],
    // Git applies the longest matching rewrite rule, so these two keep the address as it is.
    [`url.${url}.insteadOf`, url],
    [`url.${url}.pushInsteadOf`, url],
    ...(updateTracking ? fetchRefspecs : []).map(
      (refspec) => [`remote.${DESTINATION}.fetch`, refspec] as const,
    ),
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
  /** Defines DESTINATION for this command. */
  readonly destination?: PushDestination;
  /** Records a pushed branch in the owner's remote-tracking references. */
  readonly updateTracking?: boolean;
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
    const env: NodeJS.ProcessEnv = {
      ...(options.destination === undefined
        ? process.env
        : destinationEnv(options.destination, options.updateTracking === true)),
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
      ["--no-pager", "--no-optional-locks", "-C", cwd, ...args],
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
              { timedOut: error.killed === true },
            ),
          );
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function readConfig(git: Git, root: string, key: string): Promise<string[]> {
  const text = await git.text(root, ["config", "--null", "--get-all", key], {
    allowMissing: true,
    limit: 16 * 1024,
  });
  return nul(text);
}

async function resolvePushRemote(git: Git, root: string, branch: string): Promise<PushDestination> {
  const branchPushRemote = (await readConfig(git, root, `branch.${branch}.pushRemote`)).at(-1);
  const pushDefault = (await readConfig(git, root, "remote.pushDefault")).at(-1);
  const branchRemote = (await readConfig(git, root, `branch.${branch}.remote`)).at(-1);
  const allRemotes = (await git.text(root, ["remote"], { allowMissing: true, limit: 8192 }))
    .trim()
    .split("\n")
    .filter(Boolean);

  const remoteName =
    branchPushRemote ??
    pushDefault ??
    branchRemote ??
    (allRemotes.includes("origin")
      ? "origin"
      : allRemotes.length === 1
        ? allRemotes[0]
        : undefined);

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
    return [...new Set(stdout.split("\n").map((url) => url.trim()))].filter(Boolean);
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
  return {
    remoteName,
    url: pushUrl,
    remoteDisplay: sanitizeRemoteDisplay(pushUrl),
    fingerprint: remoteUrlFingerprint(pushUrl),
    repositoryFingerprint: remoteUrlFingerprint(originUrl),
    fetchRefspecs:
      fetchUrl === pushUrl ? await readConfig(git, root, `remote.${remoteName}.fetch`) : [],
  };
}

interface DestinationHeads {
  readonly heads: ReadonlyMap<string, string>;
  /** Null when the destination names none, as an empty repository does. */
  readonly defaultBranch: string | null;
}

async function readDestinationHeads(
  root: string,
  destination: PushDestination,
): Promise<DestinationHeads> {
  const { stdout } = await runNetworkGit(
    root,
    ["ls-remote", "--symref", "--", DESTINATION, "HEAD", "refs/heads/*"],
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
  const known = await readKnown();
  // Someone else can have moved these two on. Fetch them without changing any reference.
  const missing = [...new Set([branch, defaultBranch])].filter((name) => {
    const tip = name === null ? undefined : heads.get(name);
    return tip !== undefined && !known.includes(tip);
  });
  if (missing.length === 0) return known;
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
  return readKnown();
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
  const output = await git.text(root, ["check-attr", "-z", "--stdin", "filter", "text", "eol"], {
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
  readonly stageRecords: string;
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
  return { stageRecords, hasUnmerged, hasUnsupportedFlags };
}

function sha256(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function statusCodeToKind(code: string): WorktreePublishFileEntry["status"] {
  if (code === "A") return "added";
  if (code === "D") return "deleted";
  if (code === "R" || code === "C") return "renamed";
  return "modified";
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
  readonly fileStatFingerprints: ReadonlyMap<string, string>;
}

/** Reads every commit a push would add to the destination. Rejects when one cannot be read. */
async function scanUnpushedCommits(
  git: Git,
  root: string,
  headSha: string,
  confirmed: readonly string[],
  deniedRoots: readonly string[],
): Promise<{
  readonly count: number;
  readonly subjects: string[];
  readonly secretWarnings: WorktreePublishSecretWarning[];
  readonly blockers: string[];
}> {
  const commitLines = (
    await git.text(root, ["rev-list", `--max-count=${MAX_UNPUSHED_COMMITS + 1}`, "--stdin"], {
      input: `${[headSha, ...confirmed.map((sha) => `^${sha}`)].join("\n")}\n`,
      limit: 256 * 1024,
    })
  )
    .trim()
    .split("\n")
    .filter((line) => oid.test(line));

  const blockers: string[] = [];
  if (commitLines.length > MAX_UNPUSHED_COMMITS) {
    blockers.push(
      `More than ${MAX_UNPUSHED_COMMITS} unpushed commits; push manually to inspect before sharing.`,
    );
    return {
      count: commitLines.length,
      subjects: [],
      secretWarnings: [],
      blockers,
    };
  }

  const subjects: string[] = [];
  if (commitLines.length > 0) {
    const logOut = await git.text(
      root,
      [
        "log",
        `--max-count=${Math.min(commitLines.length, MAX_SUBJECTS)}`,
        "--format=%h %s",
        ...commitLines.slice(0, MAX_SUBJECTS),
        "--no-walk=unsorted",
      ],
      { allowMissing: true, limit: 64 * 1024 },
    );
    for (const line of logOut.trim().split("\n").filter(Boolean)) {
      subjects.push(line.slice(0, 200));
    }
  }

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
  const omittedFiles: WorktreePublishOmittedEntry[] = [];
  const fileStatFingerprints = new Map<string, string>();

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

  const symbolicBranch = (
    await git.text(ctx.root, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowMissing: true,
      limit: 512,
    })
  ).trim();
  const branch = symbolicBranch.length > 0 ? symbolicBranch : null;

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
        confirmed = await confirmedOnDestination(git, ctx.root, destination, remote, branch);
        if (remoteTipSha === null) {
          isFastForward = headSha !== null;
        } else if (headSha !== null) {
          if (remoteTipSha === headSha) {
            isFastForward = true;
          } else {
            const ancestorCheck = await git
              .text(ctx.root, ["merge-base", "--is-ancestor", remoteTipSha, headSha], {
                allowMissing: true,
                limit: 128,
              })
              .then(() => true)
              .catch(() => false);
            // merge-base --is-ancestor exits 0 for true, 1 for false (allowMissing swallows 1)
            const exactExitZero = await new Promise<boolean>((resolve) => {
              NodeChildProcess.execFile(
                "git",
                [
                  "--no-pager",
                  "--no-optional-locks",
                  "-C",
                  ctx.root,
                  "merge-base",
                  "--is-ancestor",
                  remoteTipSha!,
                  headSha,
                ],
                { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, timeout: 10_000 },
                (err) => resolve(err === null),
              );
            });
            isFastForward = ancestorCheck && exactExitZero;
          }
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
      unpushedSubjects = commitScan.subjects;
      secretWarnings.push(...commitScan.secretWarnings);
      blockers.push(...commitScan.blockers);
    } catch {
      blockers.push(
        "The unpushed commits could not be checked for secrets; push manually after inspecting them.",
      );
    }
  }

  // Inspect working tree status
  const disclosure = await makeDisclosure(git, ctx.root, ctx.deniedRoots);
  const rawStatus = await git.text(ctx.root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored=matching",
    "-z",
  ]);
  const statusParsed = await readWorkingStatusBuckets(git, ctx.root, disclosure.excludes);
  const ignoredCount = statusParsed.ignoredCount;

  const stagedFiles: WorktreePublishFileEntry[] = [];
  const unstagedFiles: WorktreePublishFileEntry[] = [];
  const untrackedCandidates: WorktreePublishFileEntry[] = [];
  const suggestedSet = new Set(ctx.suggestedUntrackedPaths);

  // Check attributes on all dirty/untracked paths
  const dirtyAndUntracked = [
    ...new Set([...statusParsed.staged, ...statusParsed.unstaged, ...statusParsed.untracked]),
  ].slice(0, MAX_PATHS);
  const filteredAttrPaths = await checkFilterOrEolAttrs(git, ctx.root, dirtyAndUntracked);
  const ignoredCheckSet = await disclosure.ignored(dirtyAndUntracked);

  // Classify staged changes
  const stagedDiffRaw =
    headSha !== null
      ? await git.text(ctx.root, ["diff", "--cached", "--name-status", "--no-renames", "-z"], {
          allowMissing: true,
        })
      : "";
  const stagedTokens = nul(stagedDiffRaw);
  for (let i = 0; i + 1 < stagedTokens.length; i += 2) {
    const code = stagedTokens[i]!;
    const filePath = stagedTokens[i + 1]!;
    const kind = statusCodeToKind(code);
    const unsafe = safePath(ctx.root, filePath, ctx.deniedRoots);
    if (unsafe !== null) {
      omittedFiles.push({ path: filePath, reason: unsafe, detail: "Staged change excluded" });
      continue;
    }
    if (filteredAttrPaths.has(filePath)) {
      omittedFiles.push({
        path: filePath,
        reason: "git_filter",
        detail: "Path uses a Git clean/smudge filter",
      });
      continue;
    }
    if (kind !== "deleted") {
      const stagedBytes = await git
        .bytes(ctx.root, ["show", `:${filePath}`], {
          allowMissing: true,
          limit: MAX_UNTRACKED_FILE_BYTES,
        })
        .catch(() => null);
      if (stagedBytes !== null) {
        if (lfsPointer(stagedBytes)) {
          omittedFiles.push({ path: filePath, reason: "lfs_pointer", detail: "Git LFS pointer" });
          continue;
        }
        const findings = scanBytesForSecrets(stagedBytes, "staged", filePath);
        if (findings.length > 0) {
          secretWarnings.push(...findings);
          omittedFiles.push({
            path: filePath,
            reason: "secret_suspected",
            detail: `Matched ${findings[0]!.rule}`,
          });
          continue;
        }
      }
    }
    if (stagedFiles.length < MAX_MANIFEST_ENTRIES) {
      stagedFiles.push({ path: filePath, status: kind, sizeBytes: null });
    }
  }

  // Classify unstaged tracked changes
  const unstagedDiffRaw = await git.text(
    ctx.root,
    ["diff", "--name-status", "--no-renames", "-z"],
    { allowMissing: true },
  );
  const unstagedTokens = nul(unstagedDiffRaw);
  for (let i = 0; i + 1 < unstagedTokens.length; i += 2) {
    const code = unstagedTokens[i]!;
    const filePath = unstagedTokens[i + 1]!;
    const kind = statusCodeToKind(code);
    const unsafe = safePath(ctx.root, filePath, ctx.deniedRoots);
    if (unsafe !== null) {
      omittedFiles.push({ path: filePath, reason: unsafe, detail: "Unstaged change excluded" });
      continue;
    }
    if (filteredAttrPaths.has(filePath)) {
      omittedFiles.push({
        path: filePath,
        reason: "git_filter",
        detail: "Path uses a Git clean/smudge filter",
      });
      continue;
    }
    let sizeBytes: number | null = null;
    if (kind !== "deleted") {
      const st = await disclosure.state(filePath);
      if (st.kind === "unsafe_path" || st.kind === "unsafe_type") {
        omittedFiles.push({ path: filePath, reason: st.kind });
        continue;
      }
      if (st.kind === "file") {
        sizeBytes = Number(st.stats.size);
        fileStatFingerprints.set(filePath, snapshot(st.stats));
        if (st.stats.size > BigInt(MAX_UNTRACKED_FILE_BYTES)) {
          omittedFiles.push({
            path: filePath,
            reason: "size_limit",
            detail: "Exceeds 10 MiB limit",
          });
          continue;
        }
        const rawBytes = await readBounded(
          NodePath.join(ctx.root, filePath),
          MAX_UNTRACKED_FILE_BYTES,
        ).catch(() => null);
        if (rawBytes === null) {
          omittedFiles.push({ path: filePath, reason: "changed_during_read" });
          continue;
        }
        if (lfsPointer(rawBytes)) {
          omittedFiles.push({ path: filePath, reason: "lfs_pointer" });
          continue;
        }
        const findings = scanBytesForSecrets(rawBytes, "working", filePath);
        if (findings.length > 0) {
          secretWarnings.push(...findings);
          omittedFiles.push({
            path: filePath,
            reason: "secret_suspected",
            detail: `Matched ${findings[0]!.rule}`,
          });
          continue;
        }
      }
    }
    if (unstagedFiles.length < MAX_MANIFEST_ENTRIES) {
      unstagedFiles.push({ path: filePath, status: kind, sizeBytes });
    }
  }

  // Classify untracked files (NEVER auto-included; owner may opt in to safe non-ignored candidates)
  for (const filePath of statusParsed.untracked.slice(0, MAX_MANIFEST_ENTRIES)) {
    const unsafe = safePath(ctx.root, filePath, ctx.deniedRoots);
    if (unsafe !== null) {
      omittedFiles.push({
        path: filePath,
        reason: unsafe,
        detail: "Protected or unsafe untracked path",
      });
      continue;
    }
    if (ignoredCheckSet.has(filePath)) {
      omittedFiles.push({ path: filePath, reason: "ignored" });
      continue;
    }
    if (filteredAttrPaths.has(filePath)) {
      omittedFiles.push({ path: filePath, reason: "git_filter" });
      continue;
    }
    const st = await disclosure.state(filePath);
    if (st.kind !== "file") {
      omittedFiles.push({
        path: filePath,
        reason: st.kind === "unsafe_path" ? "unsafe_path" : "unsafe_type",
      });
      continue;
    }
    if (st.stats.size > BigInt(MAX_UNTRACKED_FILE_BYTES)) {
      omittedFiles.push({ path: filePath, reason: "size_limit", detail: "Exceeds 10 MiB limit" });
      continue;
    }
    const rawBytes = await readBounded(
      NodePath.join(ctx.root, filePath),
      MAX_UNTRACKED_FILE_BYTES,
    ).catch(() => null);
    if (rawBytes === null) {
      omittedFiles.push({ path: filePath, reason: "changed_during_read" });
      continue;
    }
    if (lfsPointer(rawBytes)) {
      omittedFiles.push({ path: filePath, reason: "lfs_pointer" });
      continue;
    }
    const findings = scanBytesForSecrets(rawBytes, "untracked", filePath);
    if (findings.length > 0) {
      secretWarnings.push(...findings);
      omittedFiles.push({
        path: filePath,
        reason: "secret_suspected",
        detail: `Matched ${findings[0]!.rule}`,
      });
      continue;
    }
    fileStatFingerprints.set(filePath, snapshot(st.stats));
    untrackedCandidates.push({
      path: filePath,
      status: "untracked",
      sizeBytes: Number(st.stats.size),
      ...(suggestedSet.has(filePath) ? { suggested: true } : {}),
    });
  }

  const hasDirtyTracked = statusParsed.staged.length > 0 || statusParsed.unstaged.length > 0;

  // Compute deterministic binding digest covering exact checkout state + remote tip + policy
  const bindingPayload = JSON.stringify({
    v: 1,
    requestId: ctx.requestId,
    sessionId: ctx.sessionId,
    checkoutId: ctx.checkoutId,
    commonDirDigest,
    branch,
    headSha,
    remoteName: destination?.remoteName ?? null,
    pushUrlFingerprint: destination?.fingerprint ?? null,
    remoteTipSha,
    intent: ctx.intent,
    policyRevision: ctx.policyRevision,
    indexDigest: sha256(indexState.stageRecords),
    statusDigest: sha256(rawStatus),
    fileStats: [...fileStatFingerprints.entries()].sort(([a], [b]) => a.localeCompare(b)),
    omitted: omittedFiles.map((o) => `${o.reason}:${o.path}`).sort(),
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
    hasDirtyTracked,
    stagedFiles,
    unstagedFiles,
    untrackedCandidates,
    omittedFiles: omittedFiles.slice(0, MAX_MANIFEST_ENTRIES),
    ignoredCount,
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
    fileStatFingerprints,
  };
}

export async function pushCleanBranch(input: {
  readonly root: string;
  readonly destination: PushDestination;
  readonly branch: string;
  readonly pinnedHeadSha: string;
  readonly expectedRemoteTipSha: string | null;
}): Promise<{ readonly verifiedSha: string; readonly fullRef: string }> {
  const fullRef = `refs/heads/${input.branch}`;
  const observedBefore = await readRemoteRefOid(input.root, input.destination, fullRef);
  if (observedBefore !== input.expectedRemoteTipSha) {
    throw new WorktreePublishGitError(
      "remote_tip_changed",
      `Remote branch '${input.branch}' changed since preflight. Refresh and review again.`,
    );
  }
  const pushed = observedBefore !== input.pinnedHeadSha;
  if (pushed) {
    try {
      await runNetworkGit(
        input.root,
        [
          "push",
          "--porcelain",
          "--no-follow-tags",
          "--no-recurse-submodules",
          "--",
          DESTINATION,
          `${input.pinnedHeadSha}:${fullRef}`,
        ],
        { destination: input.destination, updateTracking: true },
      );
    } catch (cause) {
      // A push can fail after the remote accepted it, for example when the connection drops
      // or the time limit kills it. Only a fresh read showing the preflight tip settles the
      // failure as one that left the remote unchanged.
      const failure =
        cause instanceof WorktreePublishGitError
          ? cause
          : new WorktreePublishGitError("git_command_failed", "Git push failed.");
      const observed = await readRemoteRefOid(input.root, input.destination, fullRef).catch(
        () => undefined,
      );
      if (observed === input.pinnedHeadSha) return { verifiedSha: observed, fullRef };
      if (observed === observedBefore && !failure.timedOut) throw failure;
      throw new WorktreePublishGitError(
        "push_outcome_unknown",
        `Push of '${input.branch}' failed, and the remote branch could not be confirmed unchanged: ${failure.message}`,
        { remoteOutcome: "unknown" },
      );
    }
  }
  const remoteOutcome: RemoteOutcome = pushed ? "unknown" : "unchanged";
  let observedAfter: string | null;
  try {
    observedAfter = await readRemoteRefOid(input.root, input.destination, fullRef);
  } catch (cause) {
    throw new WorktreePublishGitError(
      "push_verification_failed",
      `Remote branch '${input.branch}' could not be read after the push: ${cause instanceof Error ? cause.message : "Git command failed."}`,
      { remoteOutcome },
    );
  }
  if (observedAfter !== input.pinnedHeadSha) {
    throw new WorktreePublishGitError(
      "push_verification_failed",
      `Remote branch '${input.branch}' did not match expected commit after push.`,
      { remoteOutcome },
    );
  }
  return { verifiedSha: observedAfter, fullRef };
}

async function writeScratchCommit(
  git: Git,
  bare: string,
  scratch: string,
  name: string,
  parent: string,
  entries: ReadonlyMap<string, Entry>,
  message: string,
): Promise<string> {
  const indexFile = NodePath.join(scratch, `${name}.index`);
  if (entries.size > 0) {
    await git.bytes(bare, ["update-index", "-z", "--index-info"], {
      indexFile,
      input: [...entries.values()]
        .map((entry) => `${entry.mode} ${entry.id}\t${entry.path}\0`)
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

export async function pushWipSnapshot(input: {
  readonly requestId: string;
  readonly root: string;
  readonly deniedRoots: readonly string[];
  readonly destination: PushDestination;
  readonly branch: string;
  readonly pinnedHeadSha: string;
  readonly approvedUntrackedPaths: readonly string[];
  readonly expectedFileStats: ReadonlyMap<string, string>;
}): Promise<{
  readonly fullRef: string;
  readonly stagedCommit: string;
  readonly workingCommit: string;
  readonly omissionCounts: WorktreePublishOmissionCount[];
  readonly includedUntrackedCount: number;
}> {
  const controller = new AbortController();
  const git = makeBoundedGit(performance.now() + 120_000, controller.signal, 45_000);
  const fullRef = sanitizeTransferBranchSlug(input.branch, input.requestId);

  // Create-only transfer ref: refuse if occupied
  const existingRef = await readRemoteRefOid(input.root, input.destination, fullRef);
  if (existingRef !== null) {
    throw new WorktreePublishGitError(
      "transfer_ref_collision",
      `Transfer ref '${fullRef}' already exists on remote '${input.destination.remoteName}'.`,
    );
  }

  const omissionMap = new Map<WorktreePublishOmissionReason, number>();
  const addOmission = (reason: WorktreePublishOmissionReason, n = 1) => {
    if (n > 0) omissionMap.set(reason, (omissionMap.get(reason) ?? 0) + n);
  };

  const disclosure = await makeDisclosure(git, input.root, input.deniedRoots);
  const headEntries = await treeEntries(git, input.root, input.pinnedHeadSha);
  const headMap = new Map(headEntries.map((e) => [e.path, e]));

  const indexState = await readIndexState(git, input.root);
  if (indexState.hasUnmerged || indexState.hasUnsupportedFlags) {
    throw new WorktreePublishGitError(
      "index_unsupported",
      "Checkout index has conflicts or unsupported flags.",
    );
  }
  const stagedRawEntries = indexEntries(indexState.stageRecords);
  const stagedRawMap = new Map(stagedRawEntries.map((e) => [e.path, e]));
  const statusParsed = await readWorkingStatusBuckets(git, input.root, disclosure.excludes);

  const allDirtyPaths = [
    ...new Set([...statusParsed.staged, ...statusParsed.unstaged, ...input.approvedUntrackedPaths]),
  ];
  const filteredAttrPaths = await checkFilterOrEolAttrs(git, input.root, allDirtyPaths);
  const ignoredSet = await disclosure.ignored(allDirtyPaths);

  const result = await withSnapshotGit(
    git,
    input.root,
    input.deniedRoots,
    async (bare, scratch) => {
      // 1. Build staged tree map starting from HEAD entries so omitted tracked paths stay at HEAD (never deleted!)
      const stagedMap = new Map(headMap);
      const stagedChangedPaths = [...new Set([...headMap.keys(), ...stagedRawMap.keys()])].filter(
        (p) => {
          const h = headMap.get(p);
          const s = stagedRawMap.get(p);
          return h?.id !== s?.id || h?.mode !== s?.mode;
        },
      );

      const stagedEntriesToInspect = stagedChangedPaths
        .map((p) => stagedRawMap.get(p))
        .filter((e): e is Entry => e !== undefined && e.mode !== "160000");
      const stagedSizes = await blobSizes(git, input.root, stagedEntriesToInspect);
      const stagedBlobBytes = new Map<string, Buffer>();
      await visitBlobs(git, input.root, stagedSizes, (id, bytes) => {
        stagedBlobBytes.set(id, bytes);
      });

      for (const filePath of stagedChangedPaths) {
        const headEntry = headMap.get(filePath);
        const stagedEntry = stagedRawMap.get(filePath);
        const unsafe = safePath(input.root, filePath, input.deniedRoots);
        if (unsafe !== null) {
          addOmission(unsafe);
          continue;
        }
        if (filteredAttrPaths.has(filePath)) {
          addOmission("git_filter");
          continue;
        }
        if (stagedEntry === undefined) {
          // Staged deletion of tracked file
          stagedMap.delete(filePath);
          continue;
        }
        if (stagedEntry.mode === "160000") {
          // Keep HEAD gitlink; never traverse submodules
          addOmission("submodule");
          continue;
        }
        const bytes = stagedBlobBytes.get(stagedEntry.id);
        if (bytes === undefined) {
          addOmission("unsafe_type");
          continue;
        }
        if (stagedEntry.mode === "120000") {
          if (safeSymlink(input.root, filePath, bytes, input.deniedRoots) === null) {
            addOmission("unsafe_path");
            continue;
          }
        } else {
          if (bytes.byteLength > MAX_UNTRACKED_FILE_BYTES) {
            addOmission("size_limit");
            continue;
          }
          if (lfsPointer(bytes)) {
            addOmission("lfs_pointer");
            continue;
          }
          if (scanBytesForSecrets(bytes, "staged", filePath).length > 0) {
            addOmission("secret_suspected");
            continue;
          }
        }
        stagedMap.set(filePath, stagedEntry);
        void headEntry;
      }

      const stagedCommit = await writeScratchCommit(
        git,
        bare,
        scratch,
        "staged",
        input.pinnedHeadSha,
        stagedMap,
        `Jones WIP snapshot (staged) from ${input.branch}`,
      );

      // 2. Build working tree map starting from stagedMap
      const workingMap = new Map(stagedMap);
      let totalAddedBytes = 0;

      const hashWorkingBlob = async (bytes: Buffer): Promise<string> => {
        totalAddedBytes += bytes.byteLength;
        if (totalAddedBytes > MAX_TREE_BYTES) {
          throw new WorktreePublishGitError(
            "wip_size_limit",
            "WIP snapshot exceeds maximum transfer size.",
          );
        }
        const hashed = (
          await git.text(bare, ["hash-object", "-w", "--stdin"], { input: bytes, limit: 128 })
        ).trim();
        if (!oid.test(hashed)) {
          throw new WorktreePublishGitError("wip_build_failed", "Failed to hash working blob.");
        }
        return hashed;
      };

      // Apply unstaged tracked changes
      for (const filePath of statusParsed.unstaged) {
        const unsafe = safePath(input.root, filePath, input.deniedRoots);
        if (unsafe !== null) {
          addOmission(unsafe);
          continue;
        }
        if (filteredAttrPaths.has(filePath)) {
          addOmission("git_filter");
          continue;
        }
        const existing = workingMap.get(filePath);
        if (existing?.mode === "160000") {
          addOmission("submodule");
          continue;
        }
        const st = await disclosure.state(filePath);
        if (st.kind === "missing") {
          workingMap.delete(filePath);
          continue;
        }
        if (st.kind === "symlink") {
          const linkTarget = await NodeFSP.readlink(NodePath.join(input.root, filePath)).catch(
            () => null,
          );
          if (linkTarget === null) {
            addOmission("unsafe_path");
            continue;
          }
          const linkBytes = Buffer.from(linkTarget, "utf8");
          if (safeSymlink(input.root, filePath, linkBytes, input.deniedRoots) === null) {
            addOmission("unsafe_path");
            continue;
          }
          const id = await hashWorkingBlob(linkBytes);
          workingMap.set(filePath, { path: filePath, mode: "120000", id });
          continue;
        }
        if (st.kind !== "file") {
          addOmission(st.kind === "unsafe_path" ? "unsafe_path" : "unsafe_type");
          continue;
        }
        if (st.stats.size > BigInt(MAX_UNTRACKED_FILE_BYTES)) {
          addOmission("size_limit");
          continue;
        }
        const expectedStat = input.expectedFileStats.get(filePath);
        if (expectedStat !== undefined && snapshot(st.stats) !== expectedStat) {
          throw new WorktreePublishGitError(
            "stale_preflight",
            `File '${filePath}' changed since preflight. Refresh and review again.`,
          );
        }
        const rawBytes = await readBounded(
          NodePath.join(input.root, filePath),
          MAX_UNTRACKED_FILE_BYTES,
        ).catch(() => null);
        if (rawBytes === null) {
          addOmission("changed_during_read");
          continue;
        }
        const after = await disclosure.state(filePath);
        if (after.kind !== "file" || snapshot(after.stats) !== snapshot(st.stats)) {
          throw new WorktreePublishGitError(
            "worktree_busy",
            `File '${filePath}' changed during snapshot capture.`,
          );
        }
        if (lfsPointer(rawBytes)) {
          addOmission("lfs_pointer");
          continue;
        }
        if (scanBytesForSecrets(rawBytes, "working", filePath).length > 0) {
          addOmission("secret_suspected");
          continue;
        }
        const mode = (st.stats.mode & 0o111n) !== 0n ? "100755" : "100644";
        const id = await hashWorkingBlob(rawBytes);
        workingMap.set(filePath, { path: filePath, mode, id });
      }

      // Apply ONLY owner-explicitly-approved safe untracked paths
      let includedUntrackedCount = 0;
      const untrackedSet = new Set(statusParsed.untracked);
      const approvedSet = new Set(input.approvedUntrackedPaths);

      for (const filePath of statusParsed.untracked) {
        if (!approvedSet.has(filePath)) {
          // Untracked files not explicitly approved stay excluded (count omitted only if protected/ignored)
          continue;
        }
        const unsafe = safePath(input.root, filePath, input.deniedRoots);
        if (unsafe !== null) {
          addOmission(unsafe);
          continue;
        }
        if (ignoredSet.has(filePath)) {
          addOmission("ignored");
          continue;
        }
        if (filteredAttrPaths.has(filePath)) {
          addOmission("git_filter");
          continue;
        }
        const st = await disclosure.state(filePath);
        if (st.kind !== "file") {
          addOmission(st.kind === "unsafe_path" ? "unsafe_path" : "unsafe_type");
          continue;
        }
        if (st.stats.size > BigInt(MAX_UNTRACKED_FILE_BYTES)) {
          addOmission("size_limit");
          continue;
        }
        const expectedStat = input.expectedFileStats.get(filePath);
        if (expectedStat !== undefined && snapshot(st.stats) !== expectedStat) {
          throw new WorktreePublishGitError(
            "stale_preflight",
            `Approved untracked file '${filePath}' changed since preflight.`,
          );
        }
        const rawBytes = await readBounded(
          NodePath.join(input.root, filePath),
          MAX_UNTRACKED_FILE_BYTES,
        ).catch(() => null);
        if (rawBytes === null) {
          addOmission("changed_during_read");
          continue;
        }
        const after = await disclosure.state(filePath);
        if (after.kind !== "file" || snapshot(after.stats) !== snapshot(st.stats)) {
          throw new WorktreePublishGitError(
            "worktree_busy",
            `Approved untracked file '${filePath}' changed during snapshot capture.`,
          );
        }
        if (lfsPointer(rawBytes)) {
          addOmission("lfs_pointer");
          continue;
        }
        if (scanBytesForSecrets(rawBytes, "untracked", filePath).length > 0) {
          addOmission("secret_suspected");
          continue;
        }
        const mode = (st.stats.mode & 0o111n) !== 0n ? "100755" : "100644";
        const id = await hashWorkingBlob(rawBytes);
        workingMap.set(filePath, { path: filePath, mode, id });
        includedUntrackedCount += 1;
      }

      // Guard against any approved path that disappeared before capture
      for (const approvedPath of approvedSet) {
        if (!untrackedSet.has(approvedPath)) {
          throw new WorktreePublishGitError(
            "stale_preflight",
            `Approved untracked file '${approvedPath}' is no longer untracked.`,
          );
        }
      }

      const workingCommit = await writeScratchCommit(
        git,
        bare,
        scratch,
        "working",
        stagedCommit,
        workingMap,
        `Jones WIP snapshot (working tree) from ${input.branch}`,
      );

      // Push workingCommit from source worktree with GIT_ALTERNATE_OBJECT_DIRECTORIES pointing to scratch bare repo.
      // The commit disappears with the scratch repository, so no local reference may record it.
      const pushFailure = await runNetworkGit(
        input.root,
        [
          "push",
          "--porcelain",
          "--no-follow-tags",
          "--no-recurse-submodules",
          "--",
          DESTINATION,
          `${workingCommit}:${fullRef}`,
        ],
        {
          destination: input.destination,
          alternateObjectDir: NodePath.join(bare, "objects"),
        },
      ).then(
        () => null,
        (failure: unknown) => ({ failure }),
      );

      // One read decides: a lost answer can hide a stored snapshot. If the read fails too, Git's own
      // answer to the push stands.
      const stored = await readRemoteRefOid(input.root, input.destination, fullRef).catch(
        () => undefined,
      );
      if (stored !== workingCommit && (stored !== undefined || pushFailure !== null)) {
        if (pushFailure !== null) throw pushFailure.failure;
        throw new WorktreePublishGitError(
          "push_verification_failed",
          `Transfer ref '${fullRef}' did not match expected snapshot commit after push.`,
        );
      }

      const omissionCounts: WorktreePublishOmissionCount[] = [...omissionMap.entries()].map(
        ([reason, count]) => ({ reason, count }),
      );
      return {
        fullRef,
        stagedCommit,
        workingCommit,
        omissionCounts,
        includedUntrackedCount,
      };
    },
  );

  return result;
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
  await runNetworkGit(root, ["fetch", "--", DESTINATION, fullRef], { destination });
  const fetched = openGit();
  if ((await readCommit(fetched, root, releaseSha)) === null) {
    return skip(`The released commit (${releaseSha.slice(0, 8)}) is not on the pushed branch`);
  }
  const missing = await fetched.text(root, ["rev-list", "-1", handoffSha, `^${releaseSha}`], {
    limit: 256,
  });
  if (missing.trim() !== "") {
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
 * read, or when the remote now pushes to another repository, whose branches prove nothing.
 */
export async function compareRemoteRef(input: {
  readonly root: string;
  readonly remoteName: string;
  /** Null for a push recorded before fingerprints were kept; its display name is compared. */
  readonly destinationFingerprint: string | null;
  readonly remoteDisplay: string | null;
  readonly fullRef: string;
  readonly expectedSha: string;
}): Promise<"matches" | "differs" | "unknown"> {
  try {
    const controller = new AbortController();
    const git = makeBoundedGit(performance.now() + 10_000, controller.signal, 5_000);
    const destination = await resolveDestination(git, input.root, input.remoteName);
    const same =
      input.destinationFingerprint === null
        ? destination.remoteDisplay === input.remoteDisplay
        : destination.fingerprint === input.destinationFingerprint;
    if (!same) return "unknown";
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
  const branch = (
    await git.text(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowMissing: true,
      limit: 512,
    })
  ).trim();
  return branch.length > 0 ? branch : null;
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
