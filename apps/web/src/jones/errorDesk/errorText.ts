import type { ErrorDeskIncident } from "@t3tools/contracts/jones/errorDesk";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

interface ErrorText {
  readonly title: string;
  /** What a person can do. Shown in place of Start fixer when the error needs a person. */
  readonly advice?: string;
}

const FILE_ACCESS: ErrorText = {
  title: msg("Jones Code was not allowed to use a file or folder it needs."),
  advice: msg("Check who can read and change the project folder and the Jones Code data folder."),
};
const DISK_FULL: ErrorText = {
  title: msg("The disk was full, so the thread could not start."),
  advice: msg("Free some disk space, then send the message again."),
};

/** The first match wins, so exact codes come before the families they belong to. */
const TEXTS: ReadonlyArray<readonly [RegExp, ErrorText]> = [
  [/^(enospc|edquot|sqlite_13)$/u, DISK_FULL],
  [/^(eacces|eperm|erofs|sqlite_(3|8|14)|provider_file_access_denied)$/u, FILE_ACCESS],
  [/^(emfile|enfile)$/u, { title: msg("This computer had too many files open.") }],
  [
    /^(sqlite_(5|6)|database_reader_busy)$/u,
    { title: msg("The database stayed busy for too long.") },
  ],
  [/^sqlite_/u, { title: msg("The database could not be read or changed.") }],
  [
    /^(checkout_|prepared_checkout_|saved_launch_)/u,
    { title: msg("The thread's checkout was not in the state it expected.") },
  ],
  [
    /^(runtime_use_|provider_runtime_binding_)/u,
    { title: msg("The link between a thread and its agent was lost or out of date.") },
  ],
  [/^reader_admission_/u, { title: msg("A thread could not be loaded in time.") }],
  [
    /^codex_account_mismatch$/u,
    {
      title: msg("Codex was signed in to a different account than the thread expected."),
      advice: msg("Sign in to the expected Codex account, or choose another account."),
    },
  ],
  [
    /^codex_session_/u,
    {
      title: msg("The conversation could not move to the other Codex account."),
      advice: msg("Check that both Codex accounts share the same sessions folder."),
    },
  ],
  [/^codex_account_/u, { title: msg("The Codex account could not be checked.") }],
  [
    /^codex_policy_refusal$/u,
    {
      title: msg("Your organization's Codex rules do not allow this thread's settings."),
      advice: msg("Choose settings the rules allow, or ask your administrator."),
    },
  ],
  [/^codex_/u, { title: msg("Codex could not take the message.") }],
  [
    /^claude_account_changed$/u,
    {
      title: msg("The Claude account changed before the message was sent."),
      advice: msg("Check which Claude account is signed in, then send the message again."),
    },
  ],
  [
    /^claude_(account|allowance)_/u,
    { title: msg("The Claude account or its usage could not be checked.") },
  ],
  [/^claude_/u, { title: msg("Claude could not take the message.") }],
  [/^handoff_/u, { title: msg("It is not known if the conversation summary reached the agent.") }],
  [
    /^provider_sign_in_needed$/u,
    {
      title: msg("The agent's account needs you to sign in."),
      advice: msg("Sign in to the provider in Settings, then send the message again."),
    },
  ],
  [
    /^account_verification_needed$/u,
    {
      title: msg("The provider wants you to verify your account."),
      advice: msg("Finish the account check on the provider's site, then send the message again."),
    },
  ],
  [
    /^request_too_large$/u,
    {
      title: msg("The message or its attachments were too large."),
      advice: msg("Send a shorter message or fewer attachments."),
    },
  ],
  [
    /^permission_error$/u,
    {
      title: msg("The provider refused access."),
      advice: msg("Check that the account can use the model you chose."),
    },
  ],
  [
    /^(switch_never_continued|continuation_)/u,
    { title: msg("A thread changed accounts but did not carry on afterwards.") },
  ],
  [/^transport_error$/u, { title: msg("The connection to the provider dropped.") }],
  [/^process_/u, { title: msg("The agent's process stopped unexpectedly.") }],
  [/^t3_workspace_missing$/u, { title: msg("The thread's folder was missing.") }],
  [
    /^recordings_folder_unavailable$/u,
    {
      title: msg("The Superwhisper recordings folder could not be used."),
      advice: msg("Check that Superwhisper is installed and that its recordings folder exists."),
    },
  ],
  [
    /^macos_access_missing$/u,
    {
      title: msg("macOS did not let Jones Code read the Superwhisper recordings."),
      advice: msg(
        "In System Settings, open Privacy & Security, then Files & Folders, and allow Jones Code.",
      ),
    },
  ],
  [
    /^recording_folder_missing$/u,
    { title: msg("A Superwhisper recording was deleted, or cancelled in Superwhisper.") },
  ],
  [
    /^delivery_unacknowledged$/u,
    { title: msg("It is not known if a Superwhisper recording's words reached the thread.") },
  ],
];

const PREPARATION: ErrorText = { title: msg("A thread's folder could not be prepared.") };
const THREAD_START: ErrorText = { title: msg("A message could not be started.") };
const SWITCH: ErrorText = {
  title: msg("A thread could not change its provider, model or account."),
};
const SUPERWHISPER: ErrorText = {
  title: msg("The words of a Superwhisper recording did not reach the thread."),
};
const OTHER: ErrorText = { title: msg("Something went wrong in Jones Code.") };
const PERSON_ADVICE = msg("This needs a person. The details show what was recorded.");

/** Plain words for an incident. A source or code this version does not know still gets a title. */
export function describeIncident(incident: ErrorDeskIncident, m: MessageResolver) {
  const text =
    TEXTS.find(([pattern]) => pattern.test(incident.code))?.[1] ??
    (incident.stage.startsWith("prepare_")
      ? PREPARATION
      : incident.source === "thread_start"
        ? THREAD_START
        : incident.source === "provider_switch"
          ? SWITCH
          : incident.source === "superwhisper"
            ? SUPERWHISPER
            : OTHER);
  const reported = incident.source === "manual" ? incident.latestSummary : undefined;
  return {
    title: reported ?? m(text.title),
    advice: incident.verdict === "needs_owner" ? m(text.advice ?? PERSON_ADVICE) : null,
  };
}

const STATES: Readonly<Record<string, string>> = {
  recorded: msg("Open"),
  pr_open: msg("Pull request open"),
  merged_waiting_install: msg("Fix merged, not installed yet"),
  installed_watching: msg("Fix installed, being checked"),
  verified_installed: msg("Fixed"),
  unproven: msg("Fix not proven"),
  regressed: msg("Came back after a fix"),
  dismissed: msg("Dismissed"),
};

/** A state a newer server added is shown by its own name. */
export function stateLabel(state: string, m: MessageResolver): string {
  const known = Object.hasOwn(STATES, state) ? STATES[state] : undefined;
  if (known !== undefined) return m(known);
  const words = state.replaceAll("_", " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
