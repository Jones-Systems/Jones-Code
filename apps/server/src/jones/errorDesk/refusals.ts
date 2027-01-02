import type { ErrorDeskSource, ErrorDeskVerdict } from "@t3tools/contracts/jones/errorDesk";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as SqlError from "effect/sql/SqlError";

import {
  BACKGROUND_WORK_REFUSALS,
  userFacingDatabaseErrorMessage,
} from "../../orchestration-v2/UserFacingErrors.ts";

/** A refused command that was a fault, or that nobody has explained yet. */
export interface Refusal {
  readonly source: ErrorDeskSource;
  readonly subsystem: string;
  readonly stage: string;
  readonly code: string;
  readonly driverOrPlatform: string;
  readonly verdict: ErrorDeskVerdict;
  /** The same command can work a moment later, which makes this refusal ordinary. */
  readonly passing: boolean;
}

/** Commands that change a thread's provider, model or account. */
const SWITCHES: ReadonlySet<string> = new Set(["provider.switch", "thread.model-selection.set"]);
/** Commands that lead to a run, each with the stage it is named by. */
const LAUNCHES: ReadonlyMap<string, string> = new Map([
  ["thread.create", "create_thread"],
  ["message.dispatch", "send_message"],
  ["delegated_task.request", "delegate_task"],
]);
export const COLLECTED_COMMANDS: ReadonlyArray<string> = [...SWITCHES, ...LAUNCHES.keys()];

type Known = Pick<Refusal, "code" | "verdict">;

/** Built from the errors themselves, so the table keeps step with the app's wording. */
const DATABASE_REFUSALS: ReadonlyMap<string, Known> = (() => {
  const known = new Map<string, Known>();
  const add = (cause: unknown, code: string, verdict: ErrorDeskVerdict) => {
    const reason = new SqlError.UnknownError({ cause });
    const sentence = userFacingDatabaseErrorMessage(new SqlError.SqlError({ reason }));
    if (sentence !== undefined) known.set(sentence, { code, verdict });
  };
  add(undefined, "sqlite_unlisted", "unknown");
  add(new SqliteReaderAdmissionError({ reason: "queue-full" }), "database_reader_busy", "fault");
  // Busy, locked, I/O, corrupt and not a database; then read-only, full and cannot open.
  for (const errcode of [5, 6, 10, 11, 26]) add({ errcode }, `sqlite_${errcode}`, "fault");
  for (const errcode of [8, 13, 14]) add({ errcode }, `sqlite_${errcode}`, "needs_owner");
  return known;
})();

const CODEX_SWITCH_REFUSALS: ReadonlyMap<string, Known> = new Map<string, Known>([
  [
    "Cannot switch Codex accounts because the saved conversation is not compatible with the target account. Check that both accounts share the Codex sessions directory.",
    { code: "codex_session_incompatible", verdict: "needs_owner" },
  ],
  [
    "Cannot switch Codex accounts without a valid saved conversation. Check that both accounts share the Codex sessions directory.",
    { code: "codex_session_missing", verdict: "fault" },
  ],
]);

/** Switches the app turns down on purpose, whose sentences can name a thread or provider. */
const EXPECTED_SWITCH_REFUSALS: ReadonlyArray<RegExp> = [
  /^The target provider instance is unavailable\.$/u,
  /^The active ACP session does not expose a model-switch capability\.$/u,
  /^No orchestration provider adapter is registered for /u,
  /^The legacy Grok Build ACP integration was retired\./u,
  /^No orchestration projection exists for thread /u,
  /^Wait for the thread to finish rewinding before changing providers\.$/u,
  /^Workspace preparation is still running on /u,
  /^Thread \S+ has an active turn\. /u,
  /^This thread (?:is moving|moved) to /u,
  /^This subagent is run by its provider /u,
  / cannot receive the context handoff needed for this switch\.$/u,
  /^Command produced no domain events\.$/u,
  /^Claude goals cannot /u,
];
const backgroundWork: ReadonlySet<string> = new Set(Object.values(BACKGROUND_WORK_REFUSALS));

/** What a receipt holds when the failure underneath had no words of its own. */
const NO_REASON =
  /^(?:Failed to dispatch orchestration command|Provider adapter failed while dispatching) /u;

/**
 * Names a refused command from the sentence on its receipt, which is compared and never stored.
 * Receipts hold no code. A launch refused in words the desk does not know is taken as a designed
 * refusal, because nearly all of them are; an unknown refusal to switch is kept as unknown.
 */
export function classifyRefusal(commandType: string, error: string | null): Refusal | null {
  const sentence = error ?? "";
  const switching = {
    source: "provider_switch",
    subsystem: "selection",
    stage: "switch_refused",
  } as const;
  // A message can carry the switch, so these are switches whatever the command was.
  const codex = CODEX_SWITCH_REFUSALS.get(sentence);
  if (codex !== undefined)
    return { ...switching, ...codex, driverOrPlatform: "codex", passing: false };

  const launch = LAUNCHES.get(commandType);
  if (launch === undefined && !SWITCHES.has(commandType)) return null;
  const place =
    launch === undefined
      ? switching
      : ({ source: "thread_start", subsystem: "launch", stage: launch } as const);
  const found = (known: Known, passing: boolean): Refusal => ({
    ...place,
    ...known,
    driverOrPlatform: "none",
    passing,
  });
  const database = DATABASE_REFUSALS.get(sentence);
  if (database !== undefined) return found(database, true);
  if (sentence === "The provider adapter did not classify the selection change.")
    return found({ code: "selection_unclassified", verdict: "fault" }, false);
  if (sentence === "" || NO_REASON.test(sentence))
    return found({ code: "no_reason", verdict: "unknown" }, true);
  if (
    launch !== undefined ||
    backgroundWork.has(sentence) ||
    EXPECTED_SWITCH_REFUSALS.some((expected) => expected.test(sentence))
  )
    return null;
  return found({ code: "unlisted_refusal", verdict: "unknown" }, true);
}
