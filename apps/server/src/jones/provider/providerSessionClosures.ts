import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PrivateEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  OrchestrationV2WorkflowAgent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
} from "@t3tools/contracts";
import type { IdAllocatorV2Derive } from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { lateRetirementProof } from "@t3tools/provider-core/server/jones/lateRetirementProof";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "../cloud/shutdownBudget.ts";

type Task = OrchestrationV2Subagent;
type Node = OrchestrationV2ExecutionNode;
type Turn = OrchestrationV2ProviderTurn;
type Roots = ReadonlyMap<Node["id"], Node>;
type TaskItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>;

export interface ReleasedNativeTask {
  readonly task: Task;
  readonly node: Node | undefined;
  /** Evidence of a Codex resume only. It must never receive the new outcome. */
  readonly previousNode?: Node;
  readonly parentRoots?: Roots;
  readonly item: TaskItem | undefined;
  readonly member?: OrchestrationV2WorkflowAgent;
}

export function releasedTaskOutcome(
  { task, member, node }: ReleasedNativeTask,
  turn: OrchestrationV2ProviderTurn | undefined,
  now: DateTime.Utc,
) {
  const { status, completedAt, result } = task;
  if (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  )
    return { status, completedAt: completedAt ?? now, result } as const;
  // Codex publishes the answer on the running task, then ends the child turn,
  // root and parent node before updating the task and its item.
  if (turn?.completedAt != null && turn.status !== "running" && turn.status !== "pending") {
    return { status: turn.status, completedAt: turn.completedAt, result } as const;
  }
  // Claude publishes the coordinator snapshot before the member node, leaf root and task.
  // A Stop can turn a failed workflow tick into a cancelled member.
  if (member?.state === "completed" || member?.state === "failed") {
    return {
      status:
        member.state === "failed" && node?.status === "cancelled" ? "cancelled" : member.state,
      completedAt:
        member.completedAt === undefined
          ? (node?.completedAt ?? now)
          : DateTime.makeUnsafe(member.completedAt),
      result: member.result ?? result,
    } as const;
  }
  return { status: "interrupted", completedAt: now } as const;
}

export const belongsToReleasedTask = (
  task: Task,
  startedAt: DateTime.Utc,
  releasedAt: DateTime.Utc,
  toolRoot?: Node,
) =>
  DateTime.isLessThanOrEqualTo(startedAt, releasedAt) &&
  (task.completedAt === null || DateTime.isLessThanOrEqualTo(startedAt, task.completedAt)) &&
  // Reopening the task clears its end, but cannot extend an older child turn.
  (task.driver !== "codex" ||
    toolRoot?.completedAt == null ||
    DateTime.isLessThanOrEqualTo(startedAt, toolRoot.completedAt));

const sameTime = (a: DateTime.Utc | null, b: DateTime.Utc | null) =>
  a !== null && b !== null && DateTime.toEpochMillis(a) === DateTime.toEpochMillis(b);

const isCodexTerminal = (status: Node["status"] | Turn["status"]) =>
  status === "completed" || status === "failed" || status === "interrupted";

// The previous parent node stays terminal until the new child turn ends.
function previousCodexNode(
  task: Task,
  node: Node,
  parentProviderId: ProviderThreadId | null,
  parentRoots: Roots | undefined,
) {
  if (
    task.driver !== "codex" ||
    task.childThreadId === null ||
    task.providerThreadId === null ||
    task.providerThreadId === parentProviderId ||
    node.providerThreadId !== task.providerThreadId ||
    node.nativeItemRef?.driver !== task.driver ||
    node.nativeItemRef.nativeId === null ||
    node.nativeItemRef.nativeId !== task.nativeTaskRef?.nativeId ||
    !isCodexTerminal(node.status) ||
    node.completedAt === null ||
    task.startedAt === null ||
    DateTime.isGreaterThan(node.completedAt, task.startedAt)
  )
    return false;
  if (parentRoots === undefined)
    return (
      task.runId !== null &&
      node.runId !== null &&
      (node.runId !== task.runId || node.parentNodeId === task.parentNodeId)
    );
  const previous = parentRoots.get(node.rootNodeId);
  return (
    previous !== undefined &&
    previous.status === "completed" &&
    previous.completedAt !== null &&
    DateTime.isLessThanOrEqualTo(previous.completedAt, task.startedAt) &&
    previous.id === node.parentNodeId &&
    previous.providerTurnId === node.providerTurnId &&
    node.runId === null
  );
}

// Validate the durable task and each present parent-side row independently.
// Keep an earlier terminal snapshot separate from the node we may end.
export function identifyReleasedTask(
  records: ReleasedNativeTask,
  owner: Pick<OrchestrationV2ProviderThread, "driver" | "providerInstanceId">,
  parentProviderId: ProviderThreadId | null,
  releasedAt: DateTime.Utc,
): ReleasedNativeTask | undefined {
  const { task, node, item, member, parentRoots } = records;
  if (
    task.origin !== "provider_native" ||
    task.remoteChild !== undefined ||
    task.driver !== owner.driver ||
    task.providerInstanceId !== owner.providerInstanceId ||
    task.status === "idle" ||
    (task.childThreadId === null &&
      task.providerThreadId !== null &&
      task.providerThreadId !== parentProviderId) ||
    DateTime.isGreaterThan(task.startedAt ?? task.updatedAt, releasedAt)
  )
    return;
  const parent = parentRoots?.get(task.parentNodeId);
  if (parentRoots !== undefined) {
    if (
      parent === undefined ||
      node === undefined ||
      (item !== undefined && item.providerTurnId !== parent.providerTurnId) ||
      (task.startedAt === null && member === undefined)
    )
      return;
  }
  if (node !== undefined) {
    if (
      node.kind !== "subagent" ||
      (node.providerThreadId !== parentProviderId &&
        node.providerThreadId !== task.providerThreadId) ||
      (node.startedAt !== null && !belongsToReleasedTask(task, node.startedAt, releasedAt))
    )
      return;
    // A /goal successor can advance just the parent turn, keeping the run and root.
    const changedTurn =
      task.driver === "codex" &&
      task.runId !== null &&
      item?.providerTurnId != null &&
      node.providerTurnId !== null &&
      item.providerTurnId !== node.providerTurnId;
    if (node.runId !== task.runId || node.parentNodeId !== task.parentNodeId || changedTurn) {
      if (!previousCodexNode(task, node, parentProviderId, parentRoots)) return;
      records = { ...records, previousNode: node, node: undefined };
    } else if (
      parentRoots !== undefined &&
      (node.rootNodeId !== task.parentNodeId || node.providerTurnId !== parent?.providerTurnId)
    )
      return;
  }
  if (member !== undefined) {
    // Claude publishes the coordinator snapshot and both nodes before replacing
    // a queued member task. Its leaf must independently corroborate this start.
    const start = task.startedAt ?? node?.startedAt;
    if (
      task.driver !== "claudeAgent" ||
      member.state === "queued" ||
      member.childThreadId !== task.childThreadId ||
      task.providerThreadId !== null ||
      start == null ||
      node === undefined ||
      task.nativeTaskRef?.nativeId !== `${task.threadId}:agent:${member.index}` ||
      (member.startedAt !== undefined && member.startedAt !== DateTime.toEpochMillis(start)) ||
      (member.completedAt !== undefined && member.completedAt < DateTime.toEpochMillis(start)) ||
      node.nativeItemRef?.driver !== task.driver ||
      node.nativeItemRef.nativeId !== task.nativeTaskRef.nativeId ||
      !sameTime(node.startedAt, start)
    )
      return;
    if (task.startedAt === null) {
      if (task.status !== "pending" || node.status !== member.state) return;
      records = { ...records, task: { ...task, startedAt: start } };
    }
  }
  return matchesTaskItem(task, node, item, parentProviderId, releasedAt) ? records : undefined;
}

function matchesTaskItem(
  task: Task,
  node: Node | undefined,
  item: TaskItem | undefined,
  parentProviderId: ProviderThreadId | null,
  releasedAt: DateTime.Utc,
) {
  if (item === undefined) return true;
  if (
    item.origin !== "provider_native" ||
    item.remoteChild !== undefined ||
    item.driver !== task.driver ||
    item.providerInstanceId !== task.providerInstanceId ||
    item.runId !== task.runId ||
    item.nodeId !== task.id ||
    item.providerThreadId === null ||
    (item.providerThreadId !== parentProviderId &&
      item.providerThreadId !== task.providerThreadId) ||
    item.nativeItemRef?.driver !== task.nativeTaskRef?.driver ||
    !belongsToReleasedTask(task, item.startedAt ?? item.updatedAt, releasedAt)
  )
    return false;
  if (
    item.childThreadId === task.childThreadId &&
    item.nativeItemRef?.nativeId === task.nativeTaskRef?.nativeId
  )
    return true;

  // Muse derives both stable row IDs from the turn and original item. It reveals
  // the agent ID, then the child session ID, writing task, node and item in order.
  return (
    task.driver === "muse" &&
    task.providerThreadId === parentProviderId &&
    item.childThreadId === null &&
    item.nativeItemRef?.driver === task.driver &&
    item.nativeItemRef.nativeId !== null &&
    task.nativeTaskRef?.nativeId != null &&
    node !== undefined &&
    node.parentNodeId === task.parentNodeId &&
    node.providerTurnId !== null &&
    node.providerTurnId === item.providerTurnId &&
    node.nativeItemRef?.driver === task.driver &&
    (node.nativeItemRef.nativeId === task.nativeTaskRef.nativeId ||
      node.nativeItemRef.nativeId === item.nativeItemRef.nativeId) &&
    sameTime(item.startedAt, task.startedAt) &&
    sameTime(node.startedAt, task.startedAt) &&
    DateTime.isLessThanOrEqualTo(item.updatedAt, task.updatedAt)
  );
}

// After the root ends, routing can reject Muse's new transcript fork while
// accepting its parent updates. The native session identifies the intended fork
// and the launch run and turn identify the parent. A conflicting fork still wins.
export function ownsMuseParent(
  { task, node, item }: ReleasedNativeTask,
  parentProviderId: ProviderThreadId,
  derive: IdAllocatorV2Derive,
) {
  const { driver, providerInstanceId, nativeTaskRef } = task;
  return (
    driver === "muse" &&
    task.runId !== null &&
    task.providerThreadId === parentProviderId &&
    nativeTaskRef?.driver === driver &&
    nativeTaskRef.nativeId !== null &&
    task.childThreadId ===
      derive.subagentThread({
        driver,
        providerInstanceId,
        nativeThreadId: nativeTaskRef.nativeId,
      }) &&
    node !== undefined &&
    node.providerThreadId === parentProviderId &&
    node.providerTurnId !== null &&
    node.rootNodeId === task.parentNodeId &&
    node.nativeItemRef?.driver === driver &&
    sameTime(node.startedAt, task.startedAt) &&
    (node.nativeItemRef.nativeId === nativeTaskRef.nativeId ||
      (item?.childThreadId === null &&
        node.nativeItemRef.nativeId === item.nativeItemRef?.nativeId)) &&
    (item === undefined ||
      (item.providerTurnId === node.providerTurnId && sameTime(item.startedAt, task.startedAt)))
  );
}

type ChildRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerThreads" | "nodes" | "providerTurns" | "turnItems"
>;

// The first turn's root comes from the spawn item. Later turns, including
// those observed by a fresh adapter, use the native turn ID instead.
function isDerivedCodexTurn(
  task: Task,
  turn: OrchestrationV2ProviderTurn,
  derive: IdAllocatorV2Derive,
) {
  const { driver } = task;
  const nativeTurnId = turn.nativeTurnRef?.nativeId;
  const rootSource = turn.ordinal === 1 ? task.nativeTaskRef?.nativeId : nativeTurnId;
  return (
    driver === "codex" &&
    turn.nativeTurnRef?.driver === driver &&
    nativeTurnId != null &&
    rootSource != null &&
    turn.id === derive.providerTurn({ driver, nativeTurnId }) &&
    turn.nodeId ===
      derive.nodeFromProviderItem({ driver, nativeItemId: `${rootSource}:thread-root` })
  );
}

// The app fork identifies the original task. Even without a restart, Codex
// can retain that task across runs and /goal turns.
function ownsOriginalParent(
  { task, node, previousNode, item }: ReleasedNativeTask,
  child: ChildRecords,
) {
  const fork = child.thread.forkedFrom;
  if (fork?.type !== "node" || fork.nodeId !== task.id) return false;
  if (task.driver !== "codex" || task.runId === null) return true;
  const parentId = item?.providerTurnId ?? node?.providerTurnId;
  if (parentId == null) return true;
  const provider = child.providerThreads.find((entry) => entry.id === task.providerThreadId);
  const registrationId = provider?.forkedFrom?.providerTurnId;
  // Older projections lack a registration turn. Preserve their partial-start
  // recovery unless the item and node explicitly name different turns.
  if (registrationId == null)
    return previousNode === undefined || previousNode.providerTurnId === parentId;
  return previousNode === undefined && registrationId === parentId;
}

// Codex registers the provider fork once per adapter. Only a move to another
// parent turn needs the parent's persisted turns to corroborate that registration.
export function releasedParentTurnIds(records: ReleasedNativeTask, child: ChildRecords | null) {
  const { task, node, previousNode, item } = records;
  if (child === null || task.driver !== "codex" || ownsOriginalParent(records, child)) return [];
  const provider = child.providerThreads.find((entry) => entry.id === task.providerThreadId);
  const registrationId = provider?.forkedFrom?.providerTurnId;
  const parentId = item?.providerTurnId ?? node?.providerTurnId;
  if (registrationId == null || parentId == null || registrationId === parentId) return [];
  const previousId = previousNode?.providerTurnId;
  return previousId == null ? [registrationId, parentId] : [registrationId, previousId, parentId];
}

const codexSecond = (time: DateTime.Utc) => Math.floor(DateTime.toEpochMillis(time) / 1000) * 1000;

const matchesTerminalTurn = (node: Node, turn: Turn) =>
  node.status === turn.status &&
  sameTime(node.startedAt, turn.startedAt) &&
  sameTime(node.completedAt, turn.completedAt);

// The fork belongs to the parent active when this adapter registered the child.
// Later parents replace the task and item at start, but the node only at the end.
function matchesCodexParentMove(
  parentTurns: ReadonlyArray<Turn>,
  provider: OrchestrationV2ProviderThread,
  task: Task,
  parentId: TaskItem["providerTurnId"] | undefined,
  witness: Node,
  previous: boolean,
) {
  const registration = parentTurns.find(
    (entry) => entry.id === provider.forkedFrom?.providerTurnId,
  );
  const parent = parentTurns.find((entry) => entry.id === parentId);
  const owner = parentTurns.find((entry) => entry.id === witness.providerTurnId);
  return (
    registration !== undefined &&
    registration.providerThreadId === provider.forkedFrom?.providerThreadId &&
    registration.startedAt !== null &&
    DateTime.isLessThanOrEqualTo(registration.startedAt, provider.createdAt) &&
    (registration.completedAt === null ||
      DateTime.toEpochMillis(registration.completedAt) >= codexSecond(provider.createdAt)) &&
    parent?.providerThreadId === registration.providerThreadId &&
    parent.nodeId === task.parentNodeId &&
    parent.ordinal > registration.ordinal &&
    owner?.providerThreadId === registration.providerThreadId &&
    owner.nodeId === witness.parentNodeId &&
    owner.ordinal >= registration.ordinal &&
    (!previous || owner.ordinal < parent.ordinal)
  );
}

function ownsResumedCodexFork(
  { task, node, previousNode, item }: ReleasedNativeTask,
  child: ChildRecords,
  parentProviderId: ProviderThreadId | null,
  turn: Turn | undefined,
  prior: Turn | undefined,
  parentTurns: ReadonlyArray<Turn>,
  derive: IdAllocatorV2Derive,
) {
  const fork = child.thread.forkedFrom;
  if (fork?.type !== "node") return false;

  // Codex's interacted activity after restart gets a new task ID. createOnly
  // keeps the app thread's original fork while the provider records the new parent.
  if (turn === undefined || turn.ordinal <= 1 || !isDerivedCodexTurn(task, turn, derive))
    return false;
  const { driver } = task;
  const provider = child.providerThreads.find((entry) => entry.id === task.providerThreadId);
  const nativeThreadId = provider?.nativeThreadRef?.nativeId;
  const nativeItemId = task.nativeTaskRef?.nativeId;
  const witness = node ?? previousNode;
  if (
    provider?.nativeThreadRef?.driver !== driver ||
    nativeThreadId == null ||
    provider.id !== derive.providerThread({ driver, nativeThreadId }) ||
    child.thread.id !== derive.subagentThread({ driver, nativeThreadId }) ||
    provider.forkedFrom?.providerThreadId !== parentProviderId ||
    provider.forkedFrom.providerTurnId === undefined ||
    witness?.providerThreadId !== provider.id ||
    witness.providerTurnId === null ||
    witness.nativeItemRef?.driver !== driver ||
    witness.nativeItemRef.nativeId === null ||
    nativeItemId == null ||
    !nativeItemId.endsWith(`:${nativeThreadId}`) ||
    (witness.nativeItemRef.nativeId !== nativeItemId &&
      `${witness.nativeItemRef.nativeId}:${nativeThreadId}` !== nativeItemId) ||
    task.id !== derive.nodeFromProviderItem({ driver, nativeItemId }) ||
    (item !== undefined &&
      (item.providerThreadId !== provider.id ||
        item.providerTurnId === null ||
        (node !== undefined && item.providerTurnId !== node.providerTurnId) ||
        item.id !== derive.turnItemFromProviderItem({ driver, nativeItemId })))
  )
    return false;
  const registrationId = provider.forkedFrom.providerTurnId;
  const parentId = item?.providerTurnId ?? node?.providerTurnId;
  const moved = previousNode !== undefined || parentId !== registrationId;
  // A restarted adapter can also repeat under its registration turn. Until
  // the parent node is replaced it must describe the immediate predecessor.
  if (moved || (witness.completedAt !== null && !matchesTerminalTurn(witness, turn))) {
    if (
      prior === undefined ||
      (item !== undefined && !sameTime(item.startedAt, task.startedAt)) ||
      witness.nativeItemRef.nativeId !== nativeItemId ||
      witness.rootNodeId !== witness.parentNodeId ||
      (!matchesTerminalTurn(witness, prior) &&
        (previousNode !== undefined || !matchesTerminalTurn(witness, turn))) ||
      (moved &&
        !matchesCodexParentMove(
          parentTurns,
          provider,
          task,
          parentId,
          witness,
          previousNode !== undefined,
        ))
    )
      return false;
  }
  return child.nodes.some((root) => {
    const original = root.nativeItemRef?.nativeId;
    return (
      root.kind === "root_turn" &&
      root.runId === null &&
      root.rootNodeId === root.id &&
      root.providerThreadId === provider.id &&
      root.nativeItemRef?.driver === driver &&
      original != null &&
      fork.nodeId === derive.nodeFromProviderItem({ driver, nativeItemId: original }) &&
      root.id === derive.nodeFromProviderItem({ driver, nativeItemId: `${original}:thread-root` })
    );
  });
}

// Only the current execution supplies the outcome. A retained tool
// belongs to the specific turn that started it, even after a reopen.
export function identifyReleasedExecution(
  records: ReleasedNativeTask,
  child: ChildRecords | null,
  linkedId: ProviderThreadId | null,
  parentProviderId: ProviderThreadId | null,
  releasedAt: DateTime.Utc,
  derive: IdAllocatorV2Derive,
  parentTurns: ReadonlyArray<Turn>,
) {
  const { task, member, node, previousNode } = records;
  const roots = new Map<Node["id"], Node>();
  const nodes = new Map<Node["id"], Node>();
  for (const root of child?.nodes ?? []) {
    nodes.set(root.id, root);
    if (
      root.kind === "root_turn" &&
      root.runId === null &&
      root.rootNodeId === root.id &&
      root.providerThreadId === linkedId &&
      (linkedId !== null || root.providerTurnId === null) &&
      root.nativeItemRef?.driver === task.driver &&
      root.nativeItemRef.nativeId === task.nativeTaskRef?.nativeId &&
      root.startedAt !== null &&
      belongsToReleasedTask(task, root.startedAt, releasedAt) &&
      (member === undefined ||
        (sameTime(task.startedAt, root.startedAt) &&
          (task.status !== "pending" || root.status === node?.status)))
    )
      roots.set(root.id, root);
  }
  const verifyResume = child !== null && !ownsOriginalParent(records, child);
  const turn = currentCodexTurn(
    records,
    roots,
    nodes,
    child?.providerTurns ?? [],
    releasedAt,
    verifyResume,
    derive,
  );
  // At reopen the old terminal rows can be identical to a new answerless
  // outcome, down to the second. A different previous parent node proves the
  // move. Otherwise even the original fork needs the order of the durable writes.
  const ambiguous =
    turn !== undefined &&
    task.completedAt === null &&
    task.result === null &&
    sameTime(turn.completedAt, task.startedAt) &&
    roots.get(turn.nodeId)?.completedAt != null &&
    (node === undefined || node.completedAt !== null) &&
    (!verifyResume || previousNode === undefined || matchesTerminalTurn(previousNode, turn));
  const completed = new Map<Turn["id"], Turn>();
  let prior: Turn | undefined;
  if (child !== null && task.driver === "codex" && linkedId !== null && task.startedAt !== null) {
    // Codex reopens the task before writing its next turn. Its start already
    // bounds earlier origins, even when there is no current turn to settle.
    for (const entry of child.providerTurns) {
      const root = roots.get(entry.nodeId);
      if (
        entry.providerThreadId === linkedId &&
        entry.runAttemptId === null &&
        isCodexTerminal(entry.status) &&
        entry.startedAt !== null &&
        entry.completedAt !== null &&
        DateTime.isLessThanOrEqualTo(entry.startedAt, entry.completedAt) &&
        (entry.id === turn?.id
          ? (task.status === "completed" && sameTime(entry.completedAt, task.completedAt)) ||
            (task.status === "running" && task.completedAt === null)
          : (turn === undefined || entry.ordinal < turn.ordinal) &&
            DateTime.isLessThanOrEqualTo(entry.completedAt, task.startedAt)) &&
        root?.providerTurnId === entry.id &&
        matchesTerminalTurn(root, entry) &&
        isDerivedCodexTurn(task, entry, derive)
      ) {
        // Any of these terminal turns can own the preceding parent node. Only
        // a successful turn can leave tools running past its rounded end.
        if (entry.status === "completed") completed.set(entry.id, entry);
        if (turn !== undefined && entry.ordinal === turn.ordinal - 1) prior = entry;
      }
    }
  }
  if (
    verifyResume &&
    !ownsResumedCodexFork(records, child, parentProviderId, turn, prior, parentTurns, derive)
  )
    return;
  // Legacy and nested forks may have no registration turn to verify. An
  // unsuccessful predecessor still needs the exact preceding child turn and root.
  if (
    !verifyResume &&
    previousNode !== undefined &&
    previousNode.status !== "completed" &&
    (prior === undefined || !matchesTerminalTurn(previousNode, prior))
  )
    return;
  const retainedTools = new Map<Node["id"], OrchestrationV2TurnItem["id"]>();
  if (child !== null && completed.size > 0) {
    for (const item of child.turnItems) {
      if (item.nodeId === null || item.providerTurnId === null) continue;
      const entry = nodes.get(item.nodeId);
      const owner = completed.get(item.providerTurnId);
      if (
        entry !== undefined &&
        owner !== undefined &&
        retainedCodexTool(owner, entry, item, releasedAt, derive)
      )
        retainedTools.set(entry.id, item.id);
    }
  }
  // A turn without its root can be interrupted, but cannot supply an outcome.
  const unwritten = turn !== undefined && !nodes.has(turn.nodeId);
  return {
    roots,
    nodes,
    retainedTools,
    turn: unwritten ? undefined : turn,
    checkTerminalOrder: ambiguous ? { turn, originalParent: !verifyResume } : undefined,
    unwrittenTurnId: unwritten ? turn.id : undefined,
  };
}

// Only a joined runless turn can supply an outcome ahead of the task. A running
// turn can prove a start one write earlier, before its derived root exists.
function currentCodexTurn(
  { task }: ReleasedNativeTask,
  roots: Roots,
  nodes: Roots,
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  releasedAt: DateTime.Utc,
  verifyResume: boolean,
  derive: IdAllocatorV2Derive,
) {
  if (task.driver !== "codex" || task.providerThreadId === null) return;
  let current: OrchestrationV2ProviderTurn | undefined;
  for (const turn of turns) {
    if (
      turn.providerThreadId !== task.providerThreadId ||
      turn.runAttemptId !== null ||
      !sameTime(turn.startedAt, task.startedAt) ||
      (turn.status === "running" &&
        !nodes.has(turn.nodeId) &&
        !isDerivedCodexTurn(task, turn, derive))
    )
      continue;
    if (current === undefined || turn.ordinal > current.ordinal) current = turn;
  }
  if (
    current === undefined ||
    current.nativeTurnRef?.driver !== task.driver ||
    current.nativeTurnRef.nativeId === null
  )
    return;
  const root = roots.get(current.nodeId);
  if (root === undefined) {
    if (
      !nodes.has(current.nodeId) &&
      (verifyResume || roots.size > 0) &&
      current.ordinal > 1 &&
      current.status === "running" &&
      current.completedAt === null &&
      task.status === "running"
    )
      return current;
    return;
  }
  if (root.providerTurnId !== current.id || !sameTime(root.startedAt, current.startedAt)) return;
  if (current.completedAt !== null) {
    if (
      task.startedAt === null ||
      DateTime.isLessThan(current.completedAt, task.startedAt) ||
      DateTime.isGreaterThan(current.completedAt, releasedAt) ||
      (root.completedAt !== null &&
        (root.status !== current.status || !sameTime(root.completedAt, current.completedAt)))
    )
      return;
  }
  return current;
}

// The task ID survives a reopen, the child turn ID does not. Compare the
// current stretch of task updates with the first start and end of that turn.
export const verifyReleasedExecution = Effect.fn("ProviderSessionClosures.verifyReleasedExecution")(
  function* <E>(
    task: Task,
    execution: ReturnType<typeof identifyReleasedExecution>,
    read: (input: {
      threadId: Task["threadId"];
      eventType: "subagent.updated" | "provider-turn.updated";
    }) => Stream.Stream<
      { sequence: number; event: OrchestrationV2DomainEvent | OrchestrationV2PrivateEvent },
      E
    >,
  ) {
    if (execution?.checkTerminalOrder === undefined) return execution;
    if (task.childThreadId === null) return;
    const { turn, originalParent } = execution.checkTerminalOrder;
    const updates = yield* read({ threadId: task.threadId, eventType: "subagent.updated" }).pipe(
      Stream.runFold(
        (): { first: number; last: number; task: Task } | undefined => undefined,
        (active, { event, sequence }) => {
          if (event.type !== "subagent.updated" || event.payload.id !== task.id) return active;
          const row = event.payload;
          if (
            row.status !== task.status ||
            row.childThreadId !== task.childThreadId ||
            row.providerThreadId !== task.providerThreadId ||
            row.runId !== task.runId ||
            row.parentNodeId !== task.parentNodeId ||
            !sameTime(row.startedAt, task.startedAt)
          )
            return;
          return { first: active?.first ?? sequence, last: sequence, task: row };
        },
      ),
    );
    if (updates === undefined || !sameTime(updates.task.updatedAt, task.updatedAt)) return;
    const history = yield* read({
      threadId: task.childThreadId,
      eventType: "provider-turn.updated",
    }).pipe(
      Stream.filter(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.id === turn.id,
      ),
      Stream.takeUntil(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.completedAt !== null,
      ),
      Stream.runCollect,
    );
    const start = history[0];
    const end = history.at(-1);
    const matches = (row: Turn) =>
      row.providerThreadId === turn.providerThreadId &&
      row.nodeId === turn.nodeId &&
      row.ordinal === turn.ordinal &&
      row.runAttemptId === null &&
      row.nativeTurnRef?.driver === task.driver &&
      row.nativeTurnRef.nativeId === turn.nativeTurnRef?.nativeId &&
      sameTime(row.startedAt, turn.startedAt);
    if (
      end?.event.type !== "provider-turn.updated" ||
      !matches(end.event.payload) ||
      end.event.payload.status !== turn.status ||
      !sameTime(end.event.payload.completedAt, turn.completedAt)
    )
      return;
    if (end.sequence < updates.first) {
      // Before the new turn exists only the original fork independently
      // identifies the reopened task. Never copy the previous outcome onto it.
      return originalParent ? { ...execution, turn: undefined } : undefined;
    }
    // Pruning can leave a terminal replay without its original start or end.
    if (
      start?.event.type === "provider-turn.updated" &&
      matches(start.event.payload) &&
      start.event.payload.status === "running" &&
      start.event.payload.completedAt === null &&
      updates.first < start.sequence &&
      updates.last < end.sequence
    )
      return execution;
  },
);

// Codex turns use Unix seconds, while tool positions use the local clock.
// The adapter retains commands and tools with a persistent input flag.
function retainedCodexTool(
  turn: OrchestrationV2ProviderTurn,
  node: Node,
  item: OrchestrationV2TurnItem,
  releasedAt: DateTime.Utc,
  derive: IdAllocatorV2Derive,
) {
  if (
    item.type !== "command_execution" &&
    !(
      item.type === "dynamic_tool" &&
      item.input !== null &&
      typeof item.input === "object" &&
      !Array.isArray(item.input) &&
      Reflect.get(item.input, "persistent") === true
    )
  )
    return false;
  const start = node.startedAt;
  const driver = node.nativeItemRef?.driver;
  const nativeItemId = node.nativeItemRef?.nativeId;
  return (
    node.kind === "tool_call" &&
    node.rootNodeId === turn.nodeId &&
    node.parentNodeId === turn.nodeId &&
    node.providerThreadId === turn.providerThreadId &&
    node.providerTurnId === turn.id &&
    driver === "codex" &&
    nativeItemId != null &&
    node.id === derive.nodeFromProviderItem({ driver, nativeItemId }) &&
    item.id === derive.turnItemFromProviderItem({ driver, nativeItemId }) &&
    item.threadId === node.threadId &&
    item.providerThreadId === turn.providerThreadId &&
    item.providerTurnId === turn.id &&
    item.nativeItemRef?.driver === driver &&
    item.nativeItemRef.nativeId === nativeItemId &&
    start !== null &&
    sameTime(start, item.startedAt) &&
    DateTime.isLessThanOrEqualTo(start, releasedAt) &&
    turn.completedAt !== null &&
    codexSecond(start) === DateTime.toEpochMillis(turn.completedAt)
  );
}

export type CredentialBinding = NonNullable<ProviderAuthController["credentialBinding"]>;

export interface ProviderSessionClosureMatch {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding?: CredentialBinding | undefined;
}

interface Registration extends ProviderSessionClosureMatch {
  readonly scope: Scope.Closeable;
  readonly providerSessionId: ProviderSessionId | undefined;
  /** Present once native startup may run; done when the session goes live or starts closing. */
  startup: Deferred.Deferred<void> | undefined;
}

interface Closure {
  /** Done after the close exits and, for a registered scope, after its finalizers have run. */
  readonly completion: Deferred.Deferred<void>;
  /** Whether the finalizers are known to have worked. A failed close can still prove it late. */
  readonly proved: Deferred.Deferred<boolean>;
  readonly registration: Registration | undefined;
  started: boolean;
  clearedGenerations?: Map<ProviderThreadId, { generation: string; revision: number }>;
}

export const matchesProviderSessionCredentials = (
  owner: ProviderSessionClosureMatch,
  target: ProviderSessionClosureMatch,
) =>
  target.credentialBinding === undefined
    ? owner.instanceId === target.instanceId && owner.credentialBinding === undefined
    : owner.credentialBinding?.owner === target.credentialBinding.owner &&
      owner.credentialBinding.key === target.credentialBinding.key;

/**
 * One joinable close per provider session scope. A scope is registered when it is created,
 * before native startup, and every teardown path resolves that same completion.
 */
export const makeProviderSessionClosures = Effect.fnUntraced(function* (
  beforeWait: Effect.Effect<void>,
  retirement?: {
    readonly proved: (scope: Scope.Closeable) => Effect.Effect<void>;
    readonly unproved: (scope: Scope.Closeable, cause: Cause.Cause<never>) => Effect.Effect<void>;
  },
) {
  const closures = yield* Effect.sync(() => new WeakMap<Scope.Closeable, Closure>());
  // Keep failures for subsequent sign-outs. A failed finalizer cannot prove retirement by itself.
  const registered = new Map<Scope.Closeable, Closure>();
  let closingAll = false;
  const getClosure = (scope: Scope.Closeable) => {
    const existing = closures.get(scope);
    if (existing !== undefined) return existing;
    const closure: Closure = {
      completion: Deferred.makeUnsafe<void>(),
      proved: Deferred.makeUnsafe<boolean>(),
      registration: undefined,
      started: false,
    };
    closures.set(scope, closure);
    return closure;
  };
  const begin = (closure: Closure) => {
    closure.started = true;
    const startup = closure.registration?.startup;
    if (startup !== undefined) Deferred.doneUnsafe(startup, Exit.void);
  };
  const settle = (scope: Scope.Closeable, closure: Closure, exit: Exit.Exit<void>) => {
    const prove = Effect.suspend(() => retirement?.proved(scope) ?? Effect.void).pipe(
      Effect.andThen(
        Effect.sync(() => {
          registered.delete(scope);
          Deferred.doneUnsafe(closure.proved, Exit.succeed(true));
        }),
      ),
    );
    if (Exit.isSuccess(exit)) return prove;
    const proof = lateRetirementProof(exit.cause);
    if (proof === undefined)
      return Effect.suspend(() => retirement?.unproved(scope, exit.cause) ?? Effect.void).pipe(
        Effect.andThen(Deferred.succeed(closure.proved, false)),
        Effect.asVoid,
      );
    // The close keeps its failure. Only its own finalizers' original work can settle it now.
    return proof.pipe(
      Effect.andThen(prove),
      Effect.andThen(
        Effect.logInfo("orchestration-v2.provider-session-retirement-proved-late", {
          providerSessionId: closure.registration?.providerSessionId,
        }),
      ),
      Effect.forkDetach({ startImmediately: true }),
      Effect.asVoid,
    );
  };
  const start = (scope: Scope.Closeable, close: Effect.Effect<void>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const closure = getClosure(scope);
        if (!closure.started) {
          begin(closure);
          yield* close.pipe(
            Effect.exit,
            Effect.flatMap((exit) =>
              settle(scope, closure, exit).pipe(
                Effect.exit,
                Effect.map((settled) => (Exit.isSuccess(exit) ? settled : exit)),
              ),
            ),
            Effect.tap((exit) => Effect.sync(() => Deferred.doneUnsafe(closure.completion, exit))),
            Effect.forkDetach({ startImmediately: true }),
          );
        }
        return closure.completion;
      }),
    );

  return {
    register: (
      scope: Scope.Closeable,
      owner: ProviderSessionClosureMatch,
      providerSessionId?: ProviderSessionId,
    ) =>
      Effect.suspend(() => {
        if (closingAll) return Effect.interrupt;
        const closure: Closure = {
          completion: Deferred.makeUnsafe<void>(),
          proved: Deferred.makeUnsafe<boolean>(),
          registration: {
            instanceId: owner.instanceId,
            credentialBinding: owner.credentialBinding,
            scope,
            providerSessionId,
            startup: undefined,
          },
          started: false,
        };
        closures.set(scope, closure);
        registered.set(scope, closure);
        return Effect.void;
      }),
    /** Marks that native startup may begin using the captured credentials. */
    beginStartup: (scope: Scope.Closeable) =>
      Effect.suspend(() => {
        const closure = closures.get(scope);
        if (closure?.registration === undefined || closure.started) return Effect.interrupt;
        closure.registration.startup ??= Deferred.makeUnsafe<void>();
        return Effect.void;
      }),
    markLive: (scope: Scope.Closeable) =>
      Effect.sync(() => {
        const startup = closures.get(scope)?.registration?.startup;
        if (startup !== undefined) Deferred.doneUnsafe(startup, Exit.void);
      }),
    start,
    // A finalizer can clear its own generation. Only its committed boundary write
    // proves which generation the resulting identity revision retired.
    recordGenerationClear(
      scope: Scope.Closeable,
      generation: string,
      event: OrchestrationV2DomainEvent | undefined,
    ) {
      const closure = closures.get(scope);
      if (
        !closure?.started ||
        Deferred.isDoneUnsafe(closure.proved) ||
        event?.type !== "provider-thread.updated"
      )
        return;
      const identity = event.payload.runtimeIdentity;
      if (identity?.runtimeGeneration !== undefined || identity?.evidenceRevision === undefined)
        return;
      closure.clearedGenerations ??= new Map();
      closure.clearedGenerations.set(event.payload.id, {
        generation,
        revision: identity.evidenceRevision,
      });
    },
    clearedGeneration(
      scope: Scope.Closeable,
      generation: string,
      current: OrchestrationV2ProviderThread,
    ) {
      const cleared = closures.get(scope)?.clearedGenerations?.get(current.id);
      return (
        current.runtimeIdentity?.runtimeGeneration === undefined &&
        cleared?.generation === generation &&
        cleared.revision === current.runtimeIdentity?.evidenceRevision
      );
    },
    // Subscriber drains can finish before close even starts. Only a releaser whose close timed
    // out or failed needs to wait for the original finalizers, without starting another close.
    closedSuccessfully: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      options?: { readonly wait: true },
    ) {
      const closure = closures.get(scope);
      if (!closure?.started || (!options?.wait && !Deferred.isDoneUnsafe(closure.proved))) {
        return false;
      }
      return yield* Deferred.await(closure.proved);
    }),
    /** Parent shutdown starts the same joinable close for children that still need a closer. */
    closeAll: Effect.fnUntraced(function* (close: (scope: Scope.Closeable) => Effect.Effect<void>) {
      closingAll = true;
      const scopes = [...registered].filter(([, closure]) => !closure.started);
      const completions = yield* Effect.forEach(scopes, ([scope]) => start(scope, close(scope)));
      const exits = yield* Effect.forEach(completions, (completion) =>
        Deferred.await(completion).pipe(Effect.exit),
      );
      yield* Exit.asVoidAll(exits);
    }),
    /**
     * Waits until no session matching the captured owner can still hold its credentials.
     * Startups settle first; any session that went live is released before its close is joined.
     */
    retire: Effect.fnUntraced(function* <E>(
      match: ProviderSessionClosureMatch,
      releaseLive: Effect.Effect<void, E>,
      isLive: (scope: Scope.Closeable) => Effect.Effect<boolean>,
    ) {
      for (;;) {
        yield* releaseLive;
        let releaseAgain = false;
        const pending: Array<{
          readonly scope: Scope.Closeable;
          readonly startup: Deferred.Deferred<void>;
          readonly completion: Closure["completion"];
        }> = [];
        for (const { registration, completion } of registered.values()) {
          // A scope that never began native startup holds no credentials.
          if (
            registration?.startup === undefined ||
            !matchesProviderSessionCredentials(registration, match)
          )
            continue;
          const { scope, startup } = registration;
          if (yield* isLive(scope)) releaseAgain = true;
          else pending.push({ scope, startup, completion });
        }
        const wentLive = yield* Effect.forEach(
          pending,
          ({ scope, startup, completion }) =>
            Deferred.await(startup).pipe(
              Effect.andThen(isLive(scope)),
              Effect.flatMap((live) =>
                live ? Effect.succeed(true) : Deferred.await(completion).pipe(Effect.as(false)),
              ),
            ),
          { concurrency: "unbounded" },
        );
        if (!releaseAgain && !wentLive.includes(true)) return;
      }
    }),
    /**
     * Joins the closes of one session whose captured owner matches, including a close that a
     * concurrent release owns but has not started yet. A failed close fails the join. A startup
     * that goes live instead is left to retirement.
     */
    joinReleased: Effect.fnUntraced(function* (
      providerSessionId: ProviderSessionId,
      match: ProviderSessionClosureMatch,
      isLive: (scope: Scope.Closeable) => Effect.Effect<boolean>,
    ) {
      const pending = [...registered.values()].flatMap(({ registration, completion }) =>
        registration?.providerSessionId === providerSessionId &&
        registration.startup !== undefined &&
        matchesProviderSessionCredentials(registration, match)
          ? [{ scope: registration.scope, startup: registration.startup, completion }]
          : [],
      );
      yield* Effect.forEach(
        pending,
        ({ scope, startup, completion }) =>
          Deferred.await(startup).pipe(
            Effect.andThen(isLive(scope)),
            Effect.flatMap((live) => (live ? Effect.void : Deferred.await(completion))),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }),
    closeWithin: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      close: Effect.Effect<void>,
      annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
    ) {
      const completion = yield* start(scope, close);
      yield* beforeWait;
      const result = yield* Deferred.await(completion).pipe(
        Effect.exit,
        Effect.timeoutOption(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS),
      );
      if (Option.isSome(result)) return result;
      yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
        ...annotations,
        timeoutMs: PROVIDER_SCOPE_CLOSE_TIMEOUT_MS,
      });
      yield* Deferred.await(completion).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Exit.isFailure(exit)
            ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                ...annotations,
                cause: exit.cause,
              })
            : Effect.logInfo(
                "orchestration-v2.provider-session-scope-close-completed-late",
                annotations,
              ),
        ),
        Effect.forkDetach,
      );
      return result;
    }),
  };
});
