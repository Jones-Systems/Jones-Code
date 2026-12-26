import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { latestIsoTimestamp } from "../taskRoster/liveness.ts";
import type { SlotLeafEnding } from "./SlotPoolPorts.ts";

/**
 * Whether a leaf has really ended, from its task here. Everything that frees a slot asks this.
 *
 * A task on a linked computer can finish here first: it reads failed or cancelled while the agent
 * there may still be running. Until that computer confirms that it stopped, the leaf hasn't ended.
 */
export function leafEnding(
  task: Pick<
    OrchestrationV2Subagent,
    "status" | "driver" | "remoteChild" | "result" | "startedAt" | "completedAt" | "updatedAt"
  >,
  stopConfirmed = task.remoteChild?.stoppedThere === true,
): SlotLeafEnding {
  const { status } = task;
  if (
    status !== "completed" &&
    status !== "failed" &&
    status !== "cancelled" &&
    status !== "interrupted"
  )
    return { kind: "open" };
  const isRemote = task.remoteChild !== undefined || task.driver === "remote";
  const cutShort = status === "cancelled" || status === "interrupted";
  const mayStillRun =
    task.remoteChild?.stoppedThere === false ||
    (isRemote && cutShort) ||
    // Without a thread there, the launch itself was refused.
    (task.remoteChild !== undefined && status === "failed");
  const lastEvidenceAt = latestIsoTimestamp([task.completedAt, task.updatedAt, task.startedAt]);
  if (mayStillRun && !stopConfirmed) {
    return {
      kind: "unconfirmed",
      error: "The agent's task ended here, but its computer has not confirmed that it stopped.",
      lastEvidenceAt,
    };
  }
  return {
    kind: "ended",
    status,
    error:
      status === "failed" ? task.result?.trim().slice(0, 500) || "Delegated leaf failed." : null,
    lastEvidenceAt,
  };
}
