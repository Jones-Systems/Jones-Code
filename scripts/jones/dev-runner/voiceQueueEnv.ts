// @effect-diagnostics nodeBuiltinImport:off - The dev runner's environment policy is synchronous and resolves real filesystem paths before any Effect runtime serves the child process.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Voice-review and work-queue variables a dev server must not inherit from a shell that
 * carries live values. Removal is the default; only a fixture under the dev home passes.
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
 * Resolves symlinks of the deepest existing ancestor and appends the rest
 * lexically, so a path that does not exist yet still compares against a
 * real, canonical directory. Falls back to a lexical resolve when no ancestor
 * can be resolved.
 */
export function canonicalPath(path: string): string {
  const absolute = NodePath.resolve(path);
  const pending: string[] = [];
  for (let current = absolute; ; current = NodePath.dirname(current)) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), ...pending.reverse());
    } catch {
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

function isLoopbackHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * Applies the policy to `env` in place and returns the removed names, sorted.
 * Values are never returned or logged.
 *
 * @param fixtureHome The dev home when it is explicit and not the live home;
 *   `undefined` otherwise, which removes both families.
 */
export function stripInheritedVoiceQueueEnv(
  env: MutableEnv,
  fixtureHome: string | undefined,
): readonly string[] {
  const names = Object.keys(env).filter((name) => VOICE_QUEUE_ENV_PATTERN.test(name));
  if (names.length === 0) return [];

  const remove = new Set<string>(names);
  if (present(fixtureHome)) {
    const fixtureDirectory = NodePath.join(canonicalPath(fixtureHome), FIXTURE_DIRECTORY_NAME);
    const inFixture = (value: string | undefined) =>
      present(value) && isStrictlyInside(fixtureDirectory, canonicalPath(value));

    const voiceIsFixture =
      present(env[VOICE_BROKER_URL]) &&
      isLoopbackHttpUrl(env[VOICE_BROKER_URL]) &&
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
): string | undefined {
  const removed = stripInheritedVoiceQueueEnv(env, fixtureHome);
  return removed.length === 0
    ? undefined
    : `[dev-runner] removed inherited voice-review and work-queue variables from the dev server environment: ${removed.join(", ")}`;
}
