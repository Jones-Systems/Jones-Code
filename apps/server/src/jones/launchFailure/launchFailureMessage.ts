import { redactProviderFailureText } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import { userFacingDatabaseErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";

// Their own messages name only a command or a thread, never the reason.
const WRAPPER_TAGS = new Set([
  "CheckoutError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandRejectedError",
  "OrchestratorDispatchError",
  "OrchestratorProjectionError",
  "OrchestratorProviderAdapterError",
]);

const FOLDER_CHANGED =
  "The folder or branch changed while it was being prepared. Start the task again.";

// Refusals the orchestrator writes itself. Other text can quote private data, so it stays out.
const KNOWN_REFUSALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^The prepared checkout changed before (?:setup|release)\.$/u, FOLDER_CHANGED],
  [
    /^Run \S+ is not awaiting workspace preparation\.$/u,
    "This run is no longer waiting to start. Check the thread, and start the task again if it did not run.",
  ],
  [
    /^Thread \S+ is (?:deleted|archived)\.$/u,
    "The thread was deleted or archived. Start a new thread.",
  ],
  [
    /^Legacy (?:bootstrap )?release /u,
    "The saved launch details no longer match. Start the task again.",
  ],
];

const CHECKOUT_REFUSALS: Readonly<Record<string, string>> = {
  conflict:
    "Another operation is using this folder. Wait for it to finish, then start the task again.",
  identity: "The prepared folder no longer matches this launch. Start the task again.",
  replay:
    "An earlier step of this launch has no confirmed result. Check the thread before you start the task again.",
  stale: FOLDER_CHANGED,
  storage: "The server could not save the prepared folder. Start the task again.",
  unknown:
    "An earlier step of this launch has no confirmed result. Check the thread before you start the task again.",
};

const GITHUB_TOKEN = /\b(?:gh[a-z]_|github_pat_)[A-Za-z0-9_]{16,}/gu;

function field(value: unknown, key: string): unknown {
  try {
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function causeChain(input: unknown): ReadonlyArray<unknown> {
  const chain: Array<unknown> = [];
  let current = input;
  while (chain.length < 16 && current != null && !chain.includes(current)) {
    if (Cause.isCause(current)) {
      current = Cause.squash(current);
      continue;
    }
    chain.push(current);
    current = field(current, "cause");
  }
  return chain;
}

function refusal(node: unknown): string | undefined {
  const tag = field(node, "_tag");
  if (tag === "CheckoutError") {
    const reason = field(node, "reason");
    return typeof reason === "string" && Object.hasOwn(CHECKOUT_REFUSALS, reason)
      ? CHECKOUT_REFUSALS[reason]
      : undefined;
  }
  const text = tag === "OrchestratorCommandPreviouslyRejectedError" ? field(node, "detail") : node;
  return typeof text === "string"
    ? KNOWN_REFUSALS.find(([pattern]) => pattern.test(text))?.[1]
    : undefined;
}

function detail(cause: unknown): string {
  const chain = causeChain(cause);
  const outer = chain[0];
  const outerTag = field(outer, "_tag");
  if (typeof outerTag !== "string" || !WRAPPER_TAGS.has(outerTag)) {
    const text = outer instanceof Error ? outer.message : String(outer);
    return redactProviderFailureText(text).replace(GITHUB_TOKEN, "[REDACTED]");
  }
  for (const node of chain) {
    const known = refusal(node);
    if (known !== undefined) return known;
  }
  const database = userFacingDatabaseErrorMessage(outer);
  if (database !== undefined) return database;
  // Error class names are written in source, so they identify the fault without its data.
  const names = chain
    .map((node) => field(node, "_tag"))
    .filter((tag) => typeof tag === "string" && /^[A-Za-z]{1,80}$/u.test(tag));
  return `The server could not finish this step (${names.join(" > ")}). Start the task again; if it fails again, check the server logs.`;
}

/** What a thread shows when its workspace preparation fails: the stage, a safe reason, and the next step. */
export function launchFailureMessage(input: {
  readonly stage?: string;
  readonly cause: unknown;
}): string {
  const during = input.stage === undefined ? "" : ` during ${input.stage.replaceAll("-", " ")}`;
  return `Workspace preparation failed${during}: ${detail(input.cause)}`;
}
