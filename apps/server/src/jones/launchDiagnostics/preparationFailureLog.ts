import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

// Refusals the orchestrator writes itself. Any other text can quote private data.
const KNOWN_REFUSALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^The prepared checkout changed before (?:setup|release)\.$/u, "prepared_checkout_changed"],
  [/^Run \S+ is not awaiting workspace preparation\.$/u, "run_not_preparing"],
  [/^Thread \S+ is (?:deleted|archived)\.$/u, "thread_deleted_or_archived"],
  [/^Legacy (?:bootstrap )?release /u, "saved_launch_mismatch"],
];

/** The cause `failPreparedRun` receives when someone stops the preparation. */
const CANCELLED = "Worktree setup cancelled.";

export const isCancelledPreparation = (cause: unknown) => cause === CANCELLED;

function field(value: unknown, key: string): unknown {
  try {
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

const matching = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

function codeOf(node: unknown): string | undefined {
  const tag = field(node, "_tag");
  if (tag === "CheckoutError") {
    const reason = matching(field(node, "reason"), /^[a-z_]{1,40}$/u);
    return reason === undefined ? undefined : `checkout_${reason}`;
  }
  const errcode = field(node, "errcode");
  if (typeof errcode === "number" && Number.isInteger(errcode)) return `sqlite_${errcode}`;
  const text = tag === "OrchestratorCommandPreviouslyRejectedError" ? field(node, "detail") : node;
  if (typeof text === "string")
    return KNOWN_REFUSALS.find(([pattern]) => pattern.test(text))?.[1] ?? "unrecognized_text";
  return matching(field(node, "code"), /^E[A-Z0-9]{2,30}$/u);
}

/** The stage, innermost known code and error types of a failure, without any of its text. */
export function preparationFailureFields(input: unknown) {
  const seen = new Set<unknown>();
  const errorTypes: Array<string> = [];
  let stage: string | undefined;
  let causeCode: string | undefined;
  let current = input;
  while (current != null && !seen.has(current) && seen.size < 16) {
    seen.add(current);
    if (Cause.isCause(current)) {
      current = Cause.squash(current);
      continue;
    }
    const tag = matching(field(current, "_tag"), /^[A-Za-z0-9]{1,80}$/u);
    if (tag !== undefined) errorTypes.push(tag);
    if (tag === "ThreadLaunchError")
      stage ??= matching(field(current, "operation"), /^[a-z-]{1,40}$/u);
    causeCode = codeOf(current) ?? causeCode;
    current = field(current, "cause");
  }
  return { stage: stage ?? "unknown", causeCode: causeCode ?? "unclassified", errorTypes };
}

/** Logs why a launch stopped before its agent started. The saved failure keeps no cause code. */
export const logPreparationFailure = (input: {
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly cause: unknown;
}): Effect.Effect<void> =>
  isCancelledPreparation(input.cause)
    ? Effect.void
    : Effect.logWarning("Prepared launch failed before the agent started", {
        commandId: input.commandId,
        threadId: input.threadId,
        runId: input.runId,
        ...preparationFailureFields(input.cause),
      });
