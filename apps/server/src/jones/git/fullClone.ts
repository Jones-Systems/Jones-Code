import type { GitCommandError } from "@t3tools/contracts/git";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/*
 * Project clones are full. Offline Git (`GIT_NO_LAZY_FETCH=1`, used before a safe
 * fast-forward) cannot fetch a partial clone's missing objects, so its updates fail, and a
 * shallow clone lacks the history merges and freshness checks read. Linked worktrees share one
 * object store, so a full clone costs its space once per repository.
 */

const partialCloneOptions = ["filter", "also-filter-submodules"];
const shallowCloneOptions = ["depth", "shallow-since", "shallow-exclude", "shallow-submodules"];
// Settings that make Git fetch missing objects on demand, as lowercase names. Git also reads this
// pattern, as a POSIX extended expression, so it uses plain groups.
const partialCloneSettingPattern =
  "^(remote\\..+\\.(partialclonefilter|promisor)|extensions\\.partialclone|core\\.partialclonefilter)$";
const partialCloneSetting = new RegExp(partialCloneSettingPattern);
// Short options that take a value; inside a cluster such as `-bmain`, the rest is that value.
const shortOptionsWithValue = new Set(["b", "C", "c", "j", "o", "u"]);

const refusal = (option: string, kind: "partial" | "shallow") =>
  `Jones Code makes full Git clones; ${option} would make a ${kind} clone.`;

const settingRefusal = (assignment: string, option: string) => {
  const key = assignment.split("=", 1)[0]!.toLowerCase();
  return partialCloneSetting.test(key) ? refusal(`${option} ${assignment}`, "partial") : null;
};

/**
 * Why `args` for `git [global options] clone ...` would not make a full clone, or null when they
 * would. Git accepts any unambiguous prefix of a long option, so `--filt=blob:none` counts as
 * `--filter`; a prefix Git would reject as ambiguous is refused too. Everything after `--` is an
 * operand, such as the URL or destination, and is not read as an option.
 */
export const partialCloneRefusal = (args: ReadonlyArray<string>): string | null => {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--") return null;
    if (argument.startsWith("--")) {
      const separator = argument.indexOf("=");
      const name = separator === -1 ? argument.slice(2) : argument.slice(2, separator);
      const inline = separator === -1 ? undefined : argument.slice(separator + 1);
      if (name === "") continue;
      if (partialCloneOptions.some((option) => option.startsWith(name)))
        return refusal(argument, "partial");
      if (shallowCloneOptions.some((option) => option.startsWith(name)))
        return refusal(argument, "shallow");
      // `--config-env=<key>=<variable>` reads the value from the environment.
      if (name === "config-env" || "config".startsWith(name)) {
        const assignment = inline ?? args[++index] ?? "";
        const refused = settingRefusal(assignment, `--${name}`);
        if (refused !== null) return refused;
      }
      continue;
    }
    if (!argument.startsWith("-") || argument === "-") continue;
    for (let position = 1; position < argument.length; position++) {
      const option = argument[position]!;
      if (!shortOptionsWithValue.has(option)) continue;
      const stuck = argument.slice(position + 1);
      const value = stuck === "" ? (args[++index] ?? "") : stuck;
      if (option === "c") {
        const refused = settingRefusal(value, "-c");
        if (refused !== null) return refused;
      }
      break;
    }
  }
  return null;
};

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
export class CloneCompletenessUnavailable extends Data.TaggedError("CloneCompletenessUnavailable")<{
  readonly message: string;
}> {}

/** What makes an existing repository incomplete. Empty and false mean a full clone. */
export interface CloneCompleteness {
  readonly shallow: boolean;
  /** Local settings that let Git fetch missing objects on demand, as `key=value`. */
  readonly partialCloneSettings: ReadonlyArray<string>;
}

type GitRead = (
  args: ReadonlyArray<string>,
) => Effect.Effect<{ readonly exitCode: number; readonly stdout: string }, GitCommandError>;

/**
 * Reads, without changing anything or fetching, whether the repository `run` addresses is shallow
 * or a partial clone. `run` executes Git in that repository and reports nonzero exits rather than
 * failing; an unreadable answer fails instead of passing as a full clone.
 */
export const inspectCloneCompleteness = Effect.fn("CloneCompleteness.inspect")(function* (
  run: GitRead,
) {
  const shallow = yield* run(["rev-parse", "--is-shallow-repository"]);
  const shallowAnswer = shallow.stdout.trim();
  if (shallow.exitCode !== 0 || (shallowAnswer !== "true" && shallowAnswer !== "false"))
    return yield* new CloneCompletenessUnavailable({
      message: "Git could not report whether the clone is shallow.",
    });
  // Exit 1 means no setting matched.
  const settings = yield* run([
    "config",
    "--local",
    "--null",
    "--get-regexp",
    partialCloneSettingPattern,
  ]);
  if (settings.exitCode !== 0 && settings.exitCode !== 1)
    return yield* new CloneCompletenessUnavailable({
      message: "Git could not read the clone's settings.",
    });
  const partialCloneSettings = settings.stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return newline === -1
        ? { key: entry, value: "true" }
        : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
    })
    // `remote.<name>.promisor` only counts when set; a filter or extension always does.
    .filter(
      ({ key, value }) =>
        !key.toLowerCase().endsWith(".promisor") || !/^(?:false|no|off|0)$/i.test(value),
    )
    .map(({ key, value }) => `${key}=${value}`);
  return { shallow: shallowAnswer === "true", partialCloneSettings };
});
