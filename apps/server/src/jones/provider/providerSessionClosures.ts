import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  OrchestrationV2WorkflowAgent,
  OrchestrationV2ProviderThread,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "../cloud/shutdownBudget.ts";

type Task = OrchestrationV2Subagent;
type TaskItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>;

export interface ReleasedNativeTask {
  readonly task: Task;
  readonly node: OrchestrationV2ExecutionNode | undefined;
  readonly item: TaskItem | undefined;
  readonly member?: OrchestrationV2WorkflowAgent;
}

export function releasedTaskOutcome({ task, member, node }: ReleasedNativeTask, now: DateTime.Utc) {
  const { status, completedAt, result } = task;
  if (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  )
    return { status, completedAt: completedAt ?? now, result } as const;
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
) =>
  DateTime.isLessThanOrEqualTo(startedAt, releasedAt) &&
  (task.completedAt === null || DateTime.isLessThanOrEqualTo(startedAt, task.completedAt));

const sameTime = (a: DateTime.Utc | null, b: DateTime.Utc | null) =>
  a !== null && b !== null && DateTime.toEpochMillis(a) === DateTime.toEpochMillis(b);

// The task is the durable link. An item and node may lag it by one adapter publication.
// Never treat a missing row as a wildcard for an unrelated live row.
export function matchesReleasedTask(
  { task, node, item, member }: ReleasedNativeTask,
  owner: Pick<OrchestrationV2ProviderThread, "driver" | "providerInstanceId">,
  parentProviderId: ProviderThreadId | null,
  releasedAt: DateTime.Utc,
) {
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
    return false;

  if (
    member !== undefined &&
    (member.state === "queued" ||
      member.childThreadId !== task.childThreadId ||
      task.providerThreadId !== null ||
      task.startedAt === null ||
      task.nativeTaskRef?.nativeId !== `${task.threadId}:agent:${member.index}` ||
      (member.startedAt !== undefined &&
        member.startedAt !== DateTime.toEpochMillis(task.startedAt)) ||
      (member.completedAt !== undefined &&
        member.completedAt < DateTime.toEpochMillis(task.startedAt)) ||
      node === undefined ||
      node.nativeItemRef?.driver !== task.driver ||
      node.nativeItemRef.nativeId !== task.nativeTaskRef.nativeId ||
      !sameTime(node.startedAt, task.startedAt))
  )
    return false;

  if (node !== undefined) {
    if (
      node.kind !== "subagent" ||
      (node.providerThreadId !== parentProviderId &&
        node.providerThreadId !== task.providerThreadId) ||
      (node.startedAt !== null && !belongsToReleasedTask(task, node.startedAt, releasedAt))
    )
      return false;
    // A Codex resume moves the task and item onto the new run. Its node keeps the
    // prior result until the new turn ends. Leave that completed snapshot untouched.
    if (
      node.runId !== task.runId &&
      !(
        task.driver === "codex" &&
        task.childThreadId !== null &&
        task.providerThreadId !== null &&
        task.providerThreadId !== parentProviderId &&
        task.runId !== null &&
        node.runId !== null &&
        node.providerThreadId === task.providerThreadId &&
        node.nativeItemRef?.driver === task.driver &&
        node.nativeItemRef.nativeId !== null &&
        node.nativeItemRef.nativeId === task.nativeTaskRef?.nativeId &&
        node.status === "completed" &&
        node.completedAt !== null &&
        task.startedAt !== null &&
        DateTime.isLessThanOrEqualTo(node.completedAt, task.startedAt)
      )
    )
      return false;
  }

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
) {
  const closures = yield* Effect.sync(() => new WeakMap<Scope.Closeable, Closure>());
  // Keep failures for subsequent sign-outs. A failed finalizer cannot prove retirement.
  const registered = new Map<Scope.Closeable, Closure>();
  let closingAll = false;
  const getClosure = (scope: Scope.Closeable) => {
    const existing = closures.get(scope);
    if (existing !== undefined) return existing;
    const closure: Closure = {
      completion: Deferred.makeUnsafe<void>(),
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
  const start = (scope: Scope.Closeable, close: Effect.Effect<void>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const closure = getClosure(scope);
        if (!closure.started) {
          begin(closure);
          yield* close.pipe(
            Effect.exit,
            Effect.tap((exit) =>
              Effect.sync(() => {
                if (Exit.isSuccess(exit)) registered.delete(scope);
                Deferred.doneUnsafe(closure.completion, exit);
              }),
            ),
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
        Deferred.isDoneUnsafe(closure.completion) ||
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
    // Subscriber drains can finish before close even starts. Only a timed-out
    // releaser needs to wait for the original finalizers, without starting another close.
    closedSuccessfully: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      options?: { readonly wait: true },
    ) {
      const closure = closures.get(scope);
      if (!closure?.started || (!options?.wait && !Deferred.isDoneUnsafe(closure.completion))) {
        return false;
      }
      return Exit.isSuccess(yield* Effect.exit(Deferred.await(closure.completion)));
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
