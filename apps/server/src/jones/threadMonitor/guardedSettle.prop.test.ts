import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Arbitrary from "effect/Arbitrary";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { RecordedThreadProjection } from "../../orchestration-v2/RecordedTypes.ts";
import {
  monitorSettlementBlockerMessage,
  readMonitorSettlementBlocker,
  type MonitorSettlementBlocker,
} from "./guardedSettle.ts";

// Fixed seed: every run explores the same command sequences, so a failure always replays.
const SEED = 20_261_211;
// `size` lets generated command sequences reach their full length instead of the small default.
const check = (runs: number, size: number) => ({
  arbitrary: { seed: SEED, runs, size },
  timeout: 60_000,
});

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

type Blocker = MonitorSettlementBlocker | { readonly usageLimitRecoveryReason: string } | null;
type TaskStatus = OrchestrationV2Subagent["status"];
type DeliveryState = NonNullable<OrchestrationV2Subagent["completionDelivery"]>["state"];
type RequestStatus = OrchestrationV2RuntimeRequest["status"];

const ACTIVE_RUN = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const TERMINAL_RUN = new Set<OrchestrationV2RunStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const TERMINAL_TASK = new Set<TaskStatus>(["completed", "failed", "cancelled", "interrupted"]);
const FINAL_DELIVERY = new Set<DeliveryState>(["acknowledged", "delivered", "disposed"]);
const MAX_LOCAL_CHILDREN = 6;
const MAX_TASKS = 10;
const MAX_DEPTH = 2;

interface RunModel {
  readonly id: RunId;
  readonly ordinal: number;
  status: OrchestrationV2RunStatus;
}

interface TaskModel {
  readonly id: NodeId;
  readonly owner: ThreadModel;
  readonly child: ThreadModel | null;
  readonly remote: { stoppedThere: boolean | undefined } | null;
  status: TaskStatus;
  delivery: DeliveryState | undefined;
}

interface ThreadModel {
  readonly id: ThreadId;
  readonly parent: ThreadModel | null;
  readonly depth: number;
  updatedAtMs: number;
  readonly previousUpdatedAtMs: Array<number>;
  readonly runs: Array<RunModel>;
  /** The open usage-limit recovery row's reason, or null when none is open. */
  recovery: string | null;
  readonly requests: Array<{ readonly id: RuntimeRequestId; status: RequestStatus }>;
  /** Linked pull requests by number; true while a watch is armed. */
  readonly pullRequests: Map<number, boolean>;
  readonly tasks: Array<TaskModel>;
  settled: boolean;
}

const BASE = DateTime.makeUnsafe("2026-12-11T09:00:00Z");
const at = (ms: number) => DateTime.add(BASE, { milliseconds: ms });
const iso = (ms: number) => DateTime.formatIso(at(ms));
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "synthetic" };
const ROOT = ThreadId.make("thread:guard-root");

class World {
  readonly threads: Array<ThreadModel> = [];
  readonly tasks: Array<TaskModel> = [];
  readonly byId = new Map<ThreadId, ThreadModel>();
  readonly root: ThreadModel;
  private clock = 0;
  private ids = 0;

  constructor() {
    this.root = this.addThread(ROOT, null);
  }

  nextId(prefix: string) {
    return `${prefix}-${++this.ids}`;
  }

  addThread(id: ThreadId, parent: ThreadModel | null): ThreadModel {
    const thread: ThreadModel = {
      id,
      parent,
      depth: parent === null ? 0 : parent.depth + 1,
      updatedAtMs: ++this.clock * 1_000,
      previousUpdatedAtMs: [],
      runs: [],
      recovery: null,
      requests: [],
      pullRequests: new Map(),
      tasks: [],
      settled: false,
    };
    this.threads.push(thread);
    this.byId.set(id, thread);
    return thread;
  }

  /** Every recorded change to a thread advances its updatedAt, like a projected event. */
  touch(thread: ThreadModel) {
    thread.previousUpdatedAtMs.push(thread.updatedAtMs);
    thread.updatedAtMs = ++this.clock * 1_000;
  }

  addRun(thread: ThreadModel, status: OrchestrationV2RunStatus) {
    thread.runs.push({
      id: RunId.make(this.nextId(`run:${thread.id}`)),
      ordinal: thread.runs.length + 1,
      status,
    });
    // New work reopens a settled thread.
    thread.settled = false;
    this.touch(thread);
  }
}

const pullRequest = (number: number, watched: boolean): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "Jones-Systems/Jones-Code",
  number,
  url: `https://github.com/Jones-Systems/Jones-Code/pull/${number}`,
  source: "manual",
  linkedAt: iso(0),
  snapshot: null,
  stack: null,
  ...(watched
    ? {
        watch: {
          startedAt: iso(0),
          headSha: null,
          failedChecks: [],
          passedChecks: [],
          passed: false,
          remarksThrough: iso(0),
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      }
    : {}),
});

const recordsOf = (thread: ThreadModel): RecordedThreadProjection => {
  const updatedAt = at(thread.updatedAtMs);
  return {
    thread: {
      id: thread.id,
      projectId: ProjectId.make("project:guard"),
      title: "Guarded settle model",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage:
        thread.parent === null
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: ROOT }
          : {
              parentThreadId: thread.parent.id,
              relationshipToParent: "subagent",
              rootThreadId: ROOT,
            },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: at(0),
      updatedAt,
      archivedAt: null,
      settledOverride: thread.settled ? "settled" : null,
      settledAt: thread.settled ? updatedAt : null,
      lastVisitedAt: null,
      deletedAt: null,
      pullRequests: Array.from(thread.pullRequests, ([number, watched]) =>
        pullRequest(number, watched),
      ),
    },
    runs: thread.runs.map((run) => ({
      id: run.id,
      threadId: thread.id,
      ordinal: run.ordinal,
      providerInstanceId: instanceId,
      modelSelection,
      userMessageId: MessageId.make(`message:${run.id}`),
      providerThreadId: null,
      rootNodeId: null,
      activeAttemptId: null,
      status: run.status,
      requestedAt: at(0),
      startedAt: null,
      completedAt: TERMINAL_RUN.has(run.status) ? updatedAt : null,
      checkpointId: null,
      contextHandoffId: null,
    })),
    attempts: [],
    nodes: [],
    subagents: thread.tasks.map((task): OrchestrationV2Subagent => ({
      id: task.id,
      threadId: thread.id,
      runId: null,
      parentNodeId: NodeId.make(`node:${thread.id}`),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: task.child?.id ?? null,
      ...(task.remote === null
        ? {}
        : {
            remoteChild: {
              environmentId: EnvironmentId.make("environment:remote"),
              threadId: ThreadId.make(`remote:${task.id}`),
              label: "Remote",
              ...(task.remote.stoppedThere === undefined
                ? {}
                : { stoppedThere: task.remote.stoppedThere }),
            },
          }),
      nativeTaskRef: null,
      prompt: "Synthetic task",
      title: null,
      model: null,
      status: task.status,
      ...(task.delivery === undefined
        ? {}
        : { completionDelivery: { state: task.delivery, observedByRunId: null } }),
      result: TERMINAL_TASK.has(task.status) ? "Result" : null,
      startedAt: at(0),
      completedAt: TERMINAL_TASK.has(task.status) ? updatedAt : null,
      updatedAt,
    })),
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: thread.requests.map((request) => ({
      id: request.id,
      nodeId: NodeId.make(`node:${request.id}`),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: request.status,
      responseCapability: { type: "message" },
      createdAt: at(0),
      resolvedAt: request.status === "pending" ? null : updatedAt,
    })),
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt,
  };
};

const storeOf = (world: World): Pick<ProjectionStoreV2Shape, "getThreadRecords"> => ({
  getThreadRecords: ((threadId: ThreadId) => {
    const thread = world.byId.get(threadId);
    return thread === undefined
      ? Effect.die(new Error(`The model has no thread ${threadId}.`))
      : Effect.sync(() => recordsOf(thread));
  }) as Pick<ProjectionStoreV2Shape, "getThreadRecords">["getThreadRecords"],
});

const guard = (world: World, thread: ThreadModel, expectedUpdatedAtMs: number) =>
  readMonitorSettlementBlocker(storeOf(world), thread.id, iso(expectedUpdatedAtMs), (threadId) =>
    Effect.sync(() => world.byId.get(threadId)?.recovery ?? null),
  );

const taskDuty = (task: TaskModel) =>
  !TERMINAL_TASK.has(task.status) || task.delivery === "pending" || task.delivery === "claimed";

/** Live duties recorded on the thread itself, by the blocker each one reports. */
const ownDuties = (thread: ThreadModel): Set<MonitorSettlementBlocker> => {
  const duties = new Set<MonitorSettlementBlocker>();
  if (thread.requests.some((request) => request.status === "pending")) duties.add("request");
  if (thread.runs.some((run) => ACTIVE_RUN.has(run.status))) duties.add("run");
  if (Array.from(thread.pullRequests.values()).some(Boolean)) duties.add("background");
  if (thread.tasks.some(taskDuty)) duties.add("child");
  return duties;
};

/** Whether this task's remote or local subtree still prevents settling its owner. */
const taskOutstanding = (task: TaskModel): boolean =>
  (task.remote !== null && task.remote.stoppedThere !== true) ||
  (task.child !== null && !settleable(task.child, true));

/** Settling needs no duty anywhere below, and every local descendant already settled. */
function settleable(thread: ThreadModel, descendant: boolean): boolean {
  return (
    ownDuties(thread).size === 0 &&
    thread.recovery === null &&
    (!descendant || thread.settled) &&
    !thread.tasks.some(taskOutstanding)
  );
}

/** Every blocker the descendant walk could honestly report for this thread. */
const descendantBlockers = (thread: ThreadModel) => {
  const kinds = new Set<MonitorSettlementBlocker>();
  const reasons = new Set<string>();
  const visit = (owner: ThreadModel) => {
    for (const task of owner.tasks) {
      if (task.remote !== null && task.remote.stoppedThere !== true) kinds.add("unavailable");
      const child = task.child;
      if (child === null) continue;
      if (child.recovery !== null) reasons.add(child.recovery);
      if (ownDuties(child).size > 0 || child.tasks.some(taskOutstanding)) kinds.add("child");
      if (!child.settled) kinds.add("unavailable");
      visit(child);
    }
  };
  visit(thread);
  return { kinds, reasons };
};

interface Coverage {
  readonly blockers: Map<string, number>;
  descendantRecovery: number;
  stale: number;
  pausedRunHeld: number;
  pausedRunReported: number;
  settledChildren: number;
  drained: number;
}

const makeCoverage = (): Coverage => ({
  blockers: new Map(),
  descendantRecovery: 0,
  stale: 0,
  pausedRunHeld: 0,
  pausedRunReported: 0,
  settledChildren: 0,
  drained: 0,
});

const blockerKey = (blocker: Blocker) =>
  blocker === null ? "settle" : typeof blocker === "string" ? blocker : "usage-limit";

/** The safety, explicit-disposition and completeness invariants for one guarded thread. */
const verify = (thread: ThreadModel, blocker: Blocker, coverage: Coverage) => {
  coverage.blockers.set(blockerKey(blocker), (coverage.blockers.get(blockerKey(blocker)) ?? 0) + 1);
  const label = `${thread.id} answered ${JSON.stringify(blocker)}`;
  if (blocker !== null) assert.isAbove(monitorSettlementBlockerMessage(blocker).length, 0);
  const paused = thread.runs.some((run) => run.status === "waiting");
  if (thread.recovery !== null) {
    // Usage-limit recovery is reported explicitly before any other work is read.
    assert.deepStrictEqual(blocker, { usageLimitRecoveryReason: thread.recovery }, label);
    if (paused) coverage.pausedRunHeld++;
    return;
  }
  if (settleable(thread, false)) {
    assert.isNull(blocker, `${label}, but nothing is outstanding`);
    return;
  }
  assert.isNotNull(blocker, `${thread.id} settled with a live duty`);
  const own = ownDuties(thread);
  if (own.size > 0) {
    assert.isTrue(typeof blocker === "string" && own.has(blocker), label);
    if (paused && !own.has("request")) {
      // A paused run whose recovery row closed first is still active work, never stranded.
      assert.strictEqual(blocker, "run", label);
      coverage.pausedRunReported++;
    }
    return;
  }
  const below = descendantBlockers(thread);
  if (typeof blocker === "string") assert.isTrue(below.kinds.has(blocker), label);
  else assert.isTrue(below.reasons.has(blocker!.usageLimitRecoveryReason), label);
  const outstanding = thread.tasks.filter(taskOutstanding);
  const only = outstanding.length === 1 ? outstanding[0]!.child : null;
  if (only !== null && only.recovery !== null) {
    // With one outstanding subtree, its open recovery is the explicit disposition.
    assert.deepStrictEqual(blocker, { usageLimitRecoveryReason: only.recovery }, label);
    coverage.descendantRecovery++;
  }
};

type Command =
  | { readonly _tag: "startRun"; readonly thread: number; readonly variant: number }
  | { readonly _tag: "usageLimit"; readonly thread: number; readonly run: number }
  | { readonly _tag: "recovery"; readonly thread: number; readonly variant: number }
  | {
      readonly _tag: "runUpdate";
      readonly thread: number;
      readonly run: number;
      readonly variant: number;
    }
  | { readonly _tag: "openRequest"; readonly thread: number }
  | {
      readonly _tag: "closeRequest";
      readonly thread: number;
      readonly request: number;
      readonly variant: number;
    }
  | {
      readonly _tag: "watch";
      readonly thread: number;
      readonly pr: number;
      readonly variant: number;
    }
  | { readonly _tag: "launchChild"; readonly thread: number }
  | { readonly _tag: "launchRemote"; readonly thread: number }
  | { readonly _tag: "taskTerminal"; readonly task: number; readonly variant: number }
  | { readonly _tag: "deliver"; readonly task: number; readonly variant: number }
  | { readonly _tag: "remoteStop"; readonly task: number; readonly variant: number }
  | { readonly _tag: "settle"; readonly thread: number }
  | { readonly _tag: "staleSettle"; readonly snapshot: number };

// Relative weights. Every step is followed by a settle check of every thread regardless.
const WEIGHTED: ReadonlyArray<
  readonly [number, (a: number, b: number, variant: number) => Command]
> = [
  [6, (a, _b, variant) => ({ _tag: "startRun", thread: a, variant })],
  [7, (a, b) => ({ _tag: "usageLimit", thread: a, run: b })],
  [9, (a, _b, variant) => ({ _tag: "recovery", thread: a, variant })],
  [16, (a, b, variant) => ({ _tag: "runUpdate", thread: a, run: b, variant })],
  [5, (a) => ({ _tag: "openRequest", thread: a })],
  [7, (a, b, variant) => ({ _tag: "closeRequest", thread: a, request: b, variant })],
  [7, (a, b, variant) => ({ _tag: "watch", thread: a, pr: b, variant })],
  [7, (a) => ({ _tag: "launchChild", thread: a })],
  [4, (a) => ({ _tag: "launchRemote", thread: a })],
  [8, (a, _b, variant) => ({ _tag: "taskTerminal", task: a, variant })],
  [8, (a, _b, variant) => ({ _tag: "deliver", task: a, variant })],
  [4, (a, _b, variant) => ({ _tag: "remoteStop", task: a, variant })],
  [8, (a) => ({ _tag: "settle", thread: a })],
  [4, (_a, b) => ({ _tag: "staleSettle", snapshot: b })],
];
const TOTAL_WEIGHT = WEIGHTED.reduce((sum, [weight]) => sum + weight, 0);

const command: Arbitrary.Arbitrary<Command> = Arbitrary.map(
  Arbitrary.all([int(0, TOTAL_WEIGHT - 1), int(0, 31), int(0, 31), int(0, 4)]),
  ([kind, a, b, variant]): Command => {
    let remaining = kind;
    for (const [weight, make] of WEIGHTED) {
      if (remaining < weight) return make(a, b, variant);
      remaining -= weight;
    }
    throw new Error("The command weights do not cover the generated kind.");
  },
);

const nth = <A>(values: ReadonlyArray<A>, index: number): A | undefined =>
  values.length === 0 ? undefined : values[index % values.length];

const START_STATUSES = ["running", "running", "queued", "preparing", "starting"] as const;
// Resume after a reset, or reach an explicit terminal disposition.
const RUN_UPDATES = ["running", "completed", "failed", "cancelled", "interrupted"] as const;
const TASK_TERMINALS = ["completed", "failed", "cancelled", "interrupted", "completed"] as const;
const HELD_REASONS = ["unknown_reset", "held_capacity"] as const;
const FINAL_DELIVERIES = ["delivered", "acknowledged", "disposed", "delivered"] as const;

const apply = Effect.fnUntraced(function* (world: World, step: Command, coverage: Coverage) {
  switch (step._tag) {
    case "startRun": {
      world.addRun(nth(world.threads, step.thread)!, START_STATUSES[step.variant]!);
      return;
    }
    case "usageLimit": {
      const thread = nth(world.threads, step.thread)!;
      const run = nth(
        thread.runs.filter((candidate) => candidate.status === "running"),
        step.run,
      );
      if (run === undefined) return;
      run.status = "waiting";
      thread.recovery = "waiting_reset";
      world.touch(thread);
      return;
    }
    case "recovery": {
      // A reset closes the row or holds it with an explicit reason, in either order
      // relative to the paused run's own resume or terminal update.
      const thread = nth(world.threads, step.thread)!;
      if (thread.recovery === null) return;
      thread.recovery = step.variant < 3 ? null : HELD_REASONS[step.variant - 3]!;
      world.touch(thread);
      return;
    }
    case "runUpdate": {
      const thread = nth(world.threads, step.thread)!;
      // Late or duplicate updates never revive a terminal run, so only live runs move.
      const run = nth(
        thread.runs.filter((candidate) => !TERMINAL_RUN.has(candidate.status)),
        step.run,
      );
      if (run === undefined) return;
      run.status = RUN_UPDATES[step.variant]!;
      world.touch(thread);
      return;
    }
    case "openRequest": {
      const thread = nth(world.threads, step.thread)!;
      thread.requests.push({
        id: RuntimeRequestId.make(world.nextId(`request:${thread.id}`)),
        status: "pending",
      });
      world.touch(thread);
      return;
    }
    case "closeRequest": {
      const thread = nth(world.threads, step.thread)!;
      const request = nth(
        thread.requests.filter((candidate) => candidate.status === "pending"),
        step.request,
      );
      if (request === undefined) return;
      request.status = (["resolved", "expired", "cancelled"] as const)[step.variant % 3]!;
      world.touch(thread);
      return;
    }
    case "watch": {
      const thread = nth(world.threads, step.thread)!;
      thread.pullRequests.set((step.pr % 3) + 1, step.variant % 2 === 0);
      world.touch(thread);
      return;
    }
    case "launchChild": {
      const owner = nth(world.threads, step.thread)!;
      if (
        owner.depth >= MAX_DEPTH ||
        world.threads.length > MAX_LOCAL_CHILDREN ||
        world.tasks.length >= MAX_TASKS
      )
        return;
      const child = world.addThread(ThreadId.make(world.nextId("thread:guard-child")), owner);
      world.addRun(child, "running");
      const task: TaskModel = {
        id: NodeId.make(world.nextId("task")),
        owner,
        child,
        remote: null,
        status: "running",
        delivery: undefined,
      };
      owner.tasks.push(task);
      world.tasks.push(task);
      world.touch(owner);
      return;
    }
    case "launchRemote": {
      const owner = nth(world.threads, step.thread)!;
      if (world.tasks.length >= MAX_TASKS) return;
      const task: TaskModel = {
        id: NodeId.make(world.nextId("task")),
        owner,
        child: null,
        remote: { stoppedThere: undefined },
        status: "running",
        delivery: undefined,
      };
      owner.tasks.push(task);
      world.tasks.push(task);
      world.touch(owner);
      return;
    }
    case "taskTerminal": {
      // A duplicate or late completion notification leaves the first outcome in place.
      const task = nth(
        world.tasks.filter((candidate) => !TERMINAL_TASK.has(candidate.status)),
        step.task,
      );
      if (task === undefined) return;
      task.status = TASK_TERMINALS[step.variant]!;
      if (task.status === "completed" || task.status === "failed") task.delivery = "pending";
      world.touch(task.owner);
      return;
    }
    case "deliver": {
      // A redelivered result never reopens one already delivered, acknowledged or disposed.
      const task = nth(
        world.tasks.filter(
          (candidate) =>
            candidate.delivery !== undefined && !FINAL_DELIVERY.has(candidate.delivery),
        ),
        step.task,
      );
      if (task === undefined) return;
      task.delivery =
        step.variant === 0
          ? task.delivery === "pending"
            ? "claimed"
            : "delivered"
          : FINAL_DELIVERIES[step.variant - 1]!;
      world.touch(task.owner);
      return;
    }
    case "remoteStop": {
      const task = nth(
        world.tasks.filter((candidate) => candidate.remote !== null),
        step.task,
      );
      if (task === undefined) return;
      // `false` records a Stop still owed there, which keeps coverage incomplete.
      task.remote!.stoppedThere = step.variant !== 0;
      world.touch(task.owner);
      return;
    }
    case "settle": {
      const thread = nth(world.threads, step.thread)!;
      const blocker: Blocker = yield* guard(world, thread, thread.updatedAtMs);
      verify(thread, blocker, coverage);
      if (blocker !== null) return;
      // Settling is idempotent: the guard answers the same again before the settle lands.
      assert.isNull(yield* guard(world, thread, thread.updatedAtMs));
      thread.settled = true;
      if (thread !== world.root) coverage.settledChildren++;
      world.touch(thread);
      return;
    }
    case "staleSettle": {
      const root = world.root;
      const snapshot = nth(root.previousUpdatedAtMs, step.snapshot);
      if (snapshot === undefined) return;
      const blocker: Blocker = yield* guard(world, root, snapshot);
      assert.deepStrictEqual(
        blocker,
        root.recovery === null ? "stale" : { usageLimitRecoveryReason: root.recovery },
        `a snapshot from ${snapshot} settled ${root.id} at ${root.updatedAtMs}`,
      );
      if (blocker === "stale") coverage.stale++;
      return;
    }
  }
});

const verifyAll = Effect.fnUntraced(function* (world: World, coverage: Coverage) {
  for (const thread of world.threads)
    verify(thread, yield* guard(world, thread, thread.updatedAtMs), coverage);
});

/**
 * Clears duties in phases, checking every thread after each: open recoveries, unstopped
 * remotes and unsettled children each still refuse alone. Settling bottom-up then succeeds,
 * so the guard never strands a finished tree.
 */
const drain = Effect.fnUntraced(function* (world: World, coverage: Coverage) {
  for (const thread of world.threads) {
    for (const run of thread.runs) if (ACTIVE_RUN.has(run.status)) run.status = "completed";
    for (const request of thread.requests)
      if (request.status === "pending") request.status = "resolved";
    for (const number of thread.pullRequests.keys()) thread.pullRequests.set(number, false);
    world.touch(thread);
  }
  for (const task of world.tasks) {
    if (!TERMINAL_TASK.has(task.status)) task.status = "completed";
    if (task.delivery !== undefined && !FINAL_DELIVERY.has(task.delivery))
      task.delivery = "delivered";
    world.touch(task.owner);
  }
  yield* verifyAll(world, coverage);
  for (const thread of world.threads) thread.recovery = null;
  yield* verifyAll(world, coverage);
  for (const task of world.tasks) if (task.remote !== null) task.remote.stoppedThere = true;
  yield* verifyAll(world, coverage);
  const deepestFirst = [...world.threads].sort((left, right) => right.depth - left.depth);
  for (const thread of deepestFirst) {
    const blocker = yield* guard(world, thread, thread.updatedAtMs);
    assert.isNull(blocker, `${thread.id} stayed blocked after every duty cleared`);
    if (thread === world.root) continue;
    thread.settled = true;
    world.touch(thread);
    yield* verifyAll(world, coverage);
  }
  coverage.drained++;
});

const runModel = Effect.fnUntraced(function* (
  commands: ReadonlyArray<Command>,
  coverage: Coverage = makeCoverage(),
) {
  const world = new World();
  world.addRun(world.root, "running");
  for (const step of commands) {
    yield* apply(world, step, coverage);
    yield* verifyAll(world, coverage);
  }
  yield* drain(world, coverage);
  return coverage;
});

const commands = Arbitrary.array(command, { minLength: 10, maxLength: 80 });

describe("guarded settle stateful model (properties)", () => {
  it.effect.prop(
    "runs, usage-limit pauses and resets, children, results, requests and watches never settle with a live duty",
    [commands],
    ([sequence]) => runModel(sequence),
    check(150, 100),
  );

  it.effect("the sampled sequences reach every duty, disposition and settlement path", () =>
    Effect.gen(function* () {
      const coverage = makeCoverage();
      for (const sequence of yield* Arbitrary.sampleEffect(commands, {
        seed: SEED,
        count: 150,
        size: 100,
      }))
        yield* runModel(sequence, coverage);
      for (const kind of [
        "settle",
        "usage-limit",
        "request",
        "run",
        "background",
        "child",
        "unavailable",
      ])
        assert.isAbove(coverage.blockers.get(kind) ?? 0, 0, `no ${kind} answer was exercised`);
      assert.isAbove(coverage.descendantRecovery, 0, "no descendant recovery was isolated");
      assert.isAbove(coverage.stale, 0, "no stale snapshot was refused as stale");
      assert.isAbove(coverage.pausedRunHeld, 0, "no paused run was held by recovery");
      assert.isAbove(coverage.pausedRunReported, 0, "no paused run outlived its recovery row");
      assert.isAbove(coverage.settledChildren, 0, "no child settled mid-sequence");
      assert.strictEqual(coverage.drained, 150);
    }),
  );
});
