import {
  type CommandId,
  EventId,
  type ProjectId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import type { TurnItemPositionStoreV2Shape } from "../../orchestration-v2/TurnItemPositionStore.ts";
import type * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "../../sourceControl/threadPullRequests.ts";

// Public commands can supply arbitrary string keys and command IDs, but not this symbol.
export const pullRequestSettlement = Symbol("pullRequestSettlement");
type TerminalState = "merged" | "closed";
export interface PullRequestSettlement {
  readonly sequence: number;
  /** The sequence guard still applies when the forge cannot confirm the reason. */
  readonly verifiedState: TerminalState | null;
}

// Public sync can supply both the snapshot and the display URL. Use only the link key to
// address the forge, and bind its answer to the terminal event that won settlement.
export const verifyLinkedSettlement = Effect.fn("PullRequestSettlement.verifyLinked")(function* (
  projectId: ProjectId,
  { host, repository, number, snapshot }: ThreadPullRequestLink,
  readSummary: PullRequestService.PullRequestService["Service"]["summary"],
) {
  if (snapshot === null || snapshot.state === "open") return null;
  const key = normalizeThreadPullRequestKey({ host, repository, number });
  const summary = yield* readSummary(
    { projectId, ...key, allowStale: false },
    { bypassCache: true, recoverTransientFailure: false },
  ).pipe(Effect.orElseSucceed(() => null));
  if (summary?.state !== snapshot.state || summary.number !== key.number) return null;
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(summary.url);
  if (parsed === null || !threadPullRequestKeysEqual(key, parsed.link)) return null;
  // Some forges address a repository by its bare name even when the URL carries its full path.
  const selector = sourceControlDefinitions.repositorySelector({
    provider: summary.provider,
    displayName: key.repository,
  });
  const observedRepository = summary.repository.toLowerCase();
  if (observedRepository !== key.repository && observedRepository !== selector?.toLowerCase())
    return null;
  const timestamp = summary.state === "merged" ? "mergedAt" : "closedAt";
  return Date.parse(summary[timestamp] ?? "") === Date.parse(snapshot[timestamp] ?? "")
    ? summary.state
    : null;
});

// Allocate in the command transaction after the other items have their final positions.
export const settlementNotice = Effect.fn("PullRequestSettlement.notice")(function* (
  commandId: CommandId,
  { threadId, occurredAt }: Pick<OrchestrationV2DomainEvent, "threadId" | "occurredAt">,
  state: TerminalState,
  allocate: TurnItemPositionStoreV2Shape["allocate"],
) {
  const id = TurnItemId.make(`turn-item:pr-settlement:${commandId}`);
  const ordinal = yield* allocate({
    threadId,
    turnItemId: id,
    runId: null,
    placement: "thread_end",
  });
  return {
    id: EventId.make(`event:pr-settlement:${commandId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt,
    payload: {
      id,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      type: "system_notice",
      status: "completed",
      level: "info",
      title: "Automatic settlement",
      message: `Jones Code automatically settled this thread because the pull request ${state}.`,
      startedAt: occurredAt,
      completedAt: occurredAt,
      updatedAt: occurredAt,
    },
  } satisfies OrchestrationV2DomainEvent;
});
