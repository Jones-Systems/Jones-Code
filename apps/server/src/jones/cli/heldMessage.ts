import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  parseStartHold,
  QueuedRunHold,
  type StartBlocker,
} from "@t3tools/contracts/jones/queuedRunHold";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

const causes: Readonly<Record<string, string>> = {
  stop: "the thread was stopped",
  restart: "the server restarted",
  provider_failure: "the provider failed",
  inherited: "it was sent behind messages that were already held",
  checkout: "the thread's checkout is missing",
};

const startCauses: Readonly<Record<StartBlocker, string>> = {
  restart: "an earlier restart has not finished",
  writer: "the previous agent has not confirmed that it stopped",
  background: "the previous agent still has background work",
  subagents: "the previous agent's subagents may still be working",
  exit: "the previous agent has not finished",
  shared_folder: "another agent is working in the thread's folder",
  control: "an earlier request to the agent was never confirmed",
  continuity: "the thread's saved state could not be checked",
  goal: "the thread's goal needs attention",
};

/**
 * Whether a held message starts only once someone acts. A restart hold ends with the restart's
 * continuation, and a checkout hold with any later run, so a run in progress can still end those.
 * The server starts a waiting start by itself.
 */
export const needsRelease = (hold: QueuedRunHold | undefined, threadHasActiveRun: boolean) =>
  hold !== undefined &&
  parseStartHold(hold.reason)?.waits !== true &&
  !(threadHasActiveRun && (hold.reason === "restart" || hold.reason === "checkout"));

/** Exit code 2, as for a thread waiting on an answer: a person has to act, and no run failed. */
export class ThreadMessageHeldError extends Schema.TaggedError<ThreadMessageHeldError>()(
  "ThreadMessageHeldError",
  { threadId: ThreadId, hold: QueuedRunHold },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 2;

  override get message(): string {
    const blocker = parseStartHold(this.hold.reason)?.blocker;
    const cause =
      (blocker === undefined ? causes[this.hold.reason] : startCauses[blocker]) ??
      "the thread's queue is paused";
    const since = this.hold.heldAt === null ? "" : ` since ${this.hold.heldAt}`;
    return this.hold.reason === "checkout"
      ? `The message to thread ${this.threadId} is held${since} and has not started: ${cause}. Open the thread in T3 Code to recover the checkout.`
      : `The message to thread ${this.threadId} is held${since} and has not started: ${cause}. Open the thread in T3 Code and choose Resume. The server cancels a message sent from the CLI that stays held, after 24 hours by default.`;
  }
}
