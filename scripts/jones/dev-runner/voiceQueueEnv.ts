// oxlint-disable effecttsgo/node-builtin-import -- The dev runner's environment policy is synchronous and resolves real filesystem paths before any Effect runtime serves the child process.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * Voice-review and work-queue variables a dev server must not inherit from a shell that
 * carries live values. Removal is the default; only a fixture under an explicit dev home passes.
 */
export const VOICE_QUEUE_ENV_PATTERN = /^T3CODE_(VOICE_REVIEW|WORK_QUEUE_METADATA)_/;

const VOICE_FAMILY_PATTERN = /^T3CODE_VOICE_REVIEW_/;
const QUEUE_FAMILY_PATTERN = /^T3CODE_WORK_QUEUE_METADATA_/;

/** Removed even beside a valid fixture: the fixture never sets them and they bind live identity. */
export const ALWAYS_REMOVED_VOICE_ENV_NAMES = [
  "T3CODE_VOICE_REVIEW_NATIVE_BINDING",
  "T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS",
  "T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES",
] as const;

const VOICE_BROKER_URL = "T3CODE_VOICE_REVIEW_BROKER_URL";
const VOICE_TOKEN_FILE = "T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE";
const QUEUE_ARTIFACT_PATH = "T3CODE_WORK_QUEUE_METADATA_PATH";

/** The directory the fixture CLI owns inside its home (`broker.ts`). */
export const FIXTURE_DIRECTORY_NAME = "fixture";

type MutableEnv = Record<string, string | undefined>;

/**
 * Realpaths the deepest existing ancestor and appends the rest lexically. Returns `undefined`
 * when an existing entry cannot be resolved, such as a dangling link whose target could appear
 * later outside the directory it seems to sit in.
 */
export function canonicalPath(path: string): string | undefined {
  const absolute = NodePath.resolve(path);
  const pending: string[] = [];
  for (let current = absolute; ; current = NodePath.dirname(current)) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), ...pending.reverse());
    } catch {
      if (lstatOrNull(current) !== null) return undefined;
      if (NodePath.dirname(current) === current) return absolute;
      pending.push(NodePath.basename(current));
    }
  }
}

/** True only for a path strictly inside `directory`; `..` segments and sibling prefixes are outside. */
export function isStrictlyInside(directory: string, candidate: string): boolean {
  const relative = NodePath.relative(directory, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}

/**
 * The broker URLs the server accepts over plain http (`apps/server/src/voiceReview/config.ts`):
 * `http://127.0.0.1[:port]` or `http://[::1][:port]`, with no credentials, path, query or fragment.
 */
function isFixtureBrokerUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return false;
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

function lstatOrNull(path: string): NodeFS.Stats | null {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return null;
  }
}

function statOrNull(path: string): NodeFS.Stats | null {
  try {
    return NodeFS.statSync(path);
  } catch {
    return null;
  }
}

const sameFile = (left: NodeFS.Stats | null, right: NodeFS.Stats | null) =>
  left !== null && right !== null && left.dev === right.dev && left.ino === right.ino;

/**
 * Both account-home sources, as the fixture CLI uses them (`liveUserHomes` in `broker.ts`):
 * `os.homedir()` follows `$HOME`, and `os.userInfo().homedir` reads the account entry.
 */
export function accountHomes(): readonly string[] {
  const homes = [NodeOS.homedir()];
  try {
    homes.push(NodeOS.userInfo().homedir);
  } catch {
    // No passwd entry: `os.homedir()` is the only source.
  }
  return [...new Set(homes.filter((home) => home !== ""))];
}

/**
 * True when `home` is an account's live `~/.t3` or lies inside its `userdata`, by file identity
 * (device and inode) or canonical path, so a symlinked alias or case variant cannot pass.
 */
export function isLiveT3Home(home: string, homes: readonly string[]): boolean {
  const canonicalHome = canonicalPath(home);
  if (canonicalHome === undefined) return true;
  const chain: NodeFS.Stats[] = [];
  for (let path = canonicalHome; ; path = NodePath.dirname(path)) {
    const info = statOrNull(path);
    if (info !== null) chain.push(info);
    if (NodePath.dirname(path) === path) break;
  }
  const homeInfo = statOrNull(canonicalHome);
  for (const accountHome of homes) {
    const liveRoot = NodePath.join(accountHome, ".t3");
    const liveUserdata = NodePath.join(liveRoot, "userdata");
    const canonicalLiveRoot = canonicalPath(liveRoot);
    const canonicalUserdata = canonicalPath(liveUserdata);
    if (canonicalHome === canonicalLiveRoot) return true;
    if (sameFile(homeInfo, statOrNull(liveRoot))) return true;
    if (
      canonicalUserdata !== undefined &&
      (canonicalHome === canonicalUserdata || isStrictlyInside(canonicalUserdata, canonicalHome))
    )
      return true;
    const userdataInfo = statOrNull(liveUserdata);
    if (chain.some((info) => sameFile(info, userdataInfo))) return true;
  }
  return false;
}

/**
 * Applies the policy to `env` in place and returns the removed names, sorted; never values.
 * `fixtureHome` is the `--home-dir` home or `undefined`, which removes both families.
 * `liveAccountHomes` name the accounts whose `~/.t3` is never a fixture home.
 */
export function stripInheritedVoiceQueueEnv(
  env: MutableEnv,
  fixtureHome: string | undefined,
  liveAccountHomes: readonly string[] = accountHomes(),
): readonly string[] {
  const names = Object.keys(env).filter((name) => VOICE_QUEUE_ENV_PATTERN.test(name));
  if (names.length === 0) return [];

  const remove = new Set<string>(names);
  const canonicalHome = present(fixtureHome) ? canonicalPath(fixtureHome) : undefined;
  if (
    present(fixtureHome) &&
    canonicalHome !== undefined &&
    !isLiveT3Home(fixtureHome, liveAccountHomes)
  ) {
    const fixtureDirectory = NodePath.join(canonicalHome, FIXTURE_DIRECTORY_NAME);
    const inFixture = (value: string | undefined) => {
      if (!present(value)) return false;
      const canonicalValue = canonicalPath(value);
      return canonicalValue !== undefined && isStrictlyInside(fixtureDirectory, canonicalValue);
    };

    const voiceIsFixture =
      present(env[VOICE_BROKER_URL]) &&
      isFixtureBrokerUrl(env[VOICE_BROKER_URL]) &&
      inFixture(env[VOICE_TOKEN_FILE]);
    const queueIsFixture = inFixture(env[QUEUE_ARTIFACT_PATH]);

    for (const name of names) {
      if (VOICE_FAMILY_PATTERN.test(name) && voiceIsFixture) remove.delete(name);
      if (QUEUE_FAMILY_PATTERN.test(name) && queueIsFixture) remove.delete(name);
    }
  }
  for (const name of ALWAYS_REMOVED_VOICE_ENV_NAMES) {
    if (name in env) remove.add(name);
  }

  const removed = [...remove].toSorted();
  for (const name of removed) delete env[name];
  return removed;
}

/**
 * The dev runner's one hook: applies the policy and returns the log line, or
 * `undefined` when nothing was removed. The line names variables, never values.
 */
export function applyVoiceQueueEnvPolicy(
  env: MutableEnv,
  fixtureHome: string | undefined,
  liveAccountHomes: readonly string[] = accountHomes(),
): string | undefined {
  const removed = stripInheritedVoiceQueueEnv(env, fixtureHome, liveAccountHomes);
  return removed.length === 0
    ? undefined
    : `[dev-runner] removed inherited voice-review and work-queue variables from the dev server environment: ${removed.join(", ")}`;
}
