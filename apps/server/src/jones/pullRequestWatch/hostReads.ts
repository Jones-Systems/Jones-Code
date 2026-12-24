import { PullRequestOperationError, SourceControlProviderKind } from "@t3tools/contracts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import type * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { bounded } from "./bounded.ts";

/** Longer than the 30 seconds a host request gets, since one read can make several. */
const HOST_READ_LIMIT = "90 seconds";

/** The reads `PullRequestWatchSource` makes of a host. */
type HostReads = Pick<
  PullRequestService.PullRequestService["Service"],
  "detail" | "activity" | "threadComments" | "watchFingerprint" | "invalidate" | "changes"
>;

// `failed` is what a transport failure reports, so the watch is kept and read again next sweep.
const unanswered = (operation: string, detail: string) =>
  new PullRequestOperationError({
    operation,
    detail,
    cause: new PullRequestProviderError({
      provider: SourceControlProviderKind.make("unknown"),
      operation,
      reason: "failed",
      detail,
    }),
  });

/**
 * Host reads are shared: a batch or a cache gives every caller the exit of one fiber, so a read can
 * end interrupted although nobody interrupted this caller. Passed on, that looks like shutdown and
 * stops whoever asked. Code after a fiber's own interrupt does not run, so an interrupt seen here
 * always belongs to the read, and both it and a read that never ends become ordinary failures.
 */
const answered = <A, E>(
  operation: string,
  read: Effect.Effect<A, E>,
): Effect.Effect<A, E | PullRequestOperationError> =>
  bounded(read, HOST_READ_LIMIT).pipe(
    Effect.catchCauseIf(Cause.hasInterruptsOnly, () =>
      Effect.fail(unanswered(operation, "The shared host read was interrupted.")),
    ),
    Effect.flatMap(
      Effect.fromOption(() =>
        unanswered(operation, `The host did not answer in ${HOST_READ_LIMIT}.`),
      ),
    ),
  );

/** Host reads that always answer or fail in bounded time. */
export const makeHostReadsAnswer = (source: HostReads): HostReads => ({
  detail: (...args) => answered("detail", source.detail(...args)),
  activity: (...args) => answered("activity", source.activity(...args)),
  threadComments: (...args) => answered("threadComments", source.threadComments(...args)),
  watchFingerprint: (...args) => answered("watchFingerprint", source.watchFingerprint(...args)),
  // Unfinished, it leaves cached answers in place for the minute they live.
  invalidate: (...args) =>
    answered("invalidate", source.invalidate(...args)).pipe(
      Effect.catch((error) =>
        Effect.logWarning("pull request watch cache invalidation failed", { error }),
      ),
    ),
  changes: source.changes,
});
