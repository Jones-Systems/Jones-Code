import { makeCommit } from "./Transactions.ts";
import { CommandId, MessageId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadRequestObservation } from "@t3tools/contracts/jones/threadResultDependency";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Probe from "../startRefusal/Probe.ts";
import { wakeEligible } from "./WakeObligations.ts";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";
import type * as Invocation from "../../mcp/McpInvocationContext.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as PeerMonitor from "../remoteDelegation/PeerMonitor.ts";
import { makeDependencyStore, type Dependency } from "./DependencyStore.ts";
import * as Changes from "./DependencyChanges.ts";
import * as RequestWatch from "./RequestWatch.ts";
import { ThreadRequestObserveTool } from "./tools.ts";
import { DependencyWakeCommit } from "./DependencyCommit.ts";
import { notification } from "./Wake.ts";
import { ADMISSION_HELD_NOTICE_MS, heldNotice } from "./HeldNotice.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";

// Local pacing for every follower, subscriber and retention retry: 1s, 2s, 4s ... capped at 60s.
// This never replaces PeerMonitor's shared per-peer delay; it only bounds how fast this module
// can loop when a failure carries no delay of its own.
const retryDelayMs = (attempt: number) => Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
const ARMED_PAGE_SIZE = 100;
const PRUNE_INTERVAL_MS = 60 * 60 * 1_000;
// The other computer refuses an expired link by its own clock, which may run ahead of this one.
const LINK_EXPIRY_CLOCK_SKEW = Duration.minutes(5);

export class DependencyReactor extends Context.Service<
  DependencyReactor,
  {
    readonly start: () => Effect.Effect<
      void,
      Orchestrator.OrchestratorV2Error,
      import("effect/Scope").Scope
    >;
  }
>()("t3/jones/threadResultDependencies/DependencyReactor") {}
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const store = makeDependencyStore(sql, makeJonesTablePresence(sql));
  const probe = yield* Effect.serviceOption(Probe.Probe);
  const changes = yield* Changes.DependencyChanges;
  const watcher = yield* RequestWatch.RequestWatch;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const forwarding = yield* Forwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const peerMonitor = yield* PeerMonitor.make;
  const running = new Map<string, { generation: number; fiber?: Fiber.Fiber<void> }>();
  const mutate = makeCommit(sql, store, changes);
  const wake = Effect.fn("DependencyReactor.wake")(function* (dependency: Dependency) {
    const messageId = MessageId.make(yield* crypto.uuidV4());
    const value = notification(dependency);
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(yield* crypto.uuidV4()),
        messageId,
        threadId: dependency.waiterThreadId,
        text: `${value.summary}\n\n${value.detail}`,
        notification: value,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.provideService(DependencyWakeCommit, {
          dependencyId: dependency.dependencyId,
          generation: dependency.generation,
          waiterThreadId: dependency.waiterThreadId,
          messageId,
        }),
      );
  });
  // The waiter stays waiting. Fixed IDs keep this to one notice for a dependency generation.
  const tellHeld = Effect.fn("DependencyReactor.tellHeld")(function* (
    dependency: Dependency,
    heldMs: number,
  ) {
    const key = `${dependency.dependencyId}:${dependency.generation}`;
    const notice = heldNotice(dependency, heldMs);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:dependency-held:${key}`),
      messageId: MessageId.make(`message:dependency-held:${key}`),
      threadId: dependency.waiterThreadId,
      text: notice.text,
      notification: notice.notification,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });
  // An expired link and a revoked one refuse a call with the same code. Linking again renews the
  // first and leaves the request findable there, so only a refusal of a live link is final.
  const linkExpired = Effect.fn("DependencyReactor.linkExpired")(function* (
    environmentId: EnvironmentId,
  ) {
    const link = yield* links.get(environmentId);
    const cutoff = DateTime.addDuration(yield* DateTime.now, LINK_EXPIRY_CLOCK_SKEW);
    return Option.isSome(link) && DateTime.isLessThanOrEqualTo(link.value.expiresAt, cutoff);
  });
  const follow = Effect.fn("DependencyReactor.follow")(function* (initial: Dependency) {
    let token: string | undefined;
    let unreachable = 0;
    let heldSince: number | undefined;
    let heldTold = false;
    while (true) {
      const current = yield* store.get(initial.dependencyId);
      if (
        !current ||
        current.generation !== initial.generation ||
        current.state === "released" ||
        current.state === "delivered"
      )
        return;
      if (current.state === "resolved") {
        if (!wakeEligible(current)) return;
        yield* wake(current);
        return;
      }
      let observation: ThreadRequestObservation;
      if (current.targetEnvironmentId === null) {
        // Local subscribers sleep on facts/events, never on a model or a timer.
        const requests = yield* store.requests(current.targetThreadId);
        const request = requests.find((request) => request.requestId === current.requestId);
        if (!request) return;
        observation = yield* watcher.observe({
          originEnvironmentId: request.originEnvironmentId,
          operationId: current.operationId,
          targetThreadId: current.targetThreadId,
          ...(token === undefined ? {} : { afterToken: token }),
          timeoutMs: Infinity,
        });
      } else {
        if (current.scope === null) return;
        const scope: Invocation.McpThreadInvocationScope = {
          ...current.scope,
          issuedAt: DateTime.toEpochMillis(yield* DateTime.now),
          capabilities: new Set(["orchestration"]),
          client: undefined,
        };
        const target = EnvironmentId.make(current.targetEnvironmentId);
        const generation = links
          .currentGeneration(target)
          .pipe(Effect.map(Option.getOrUndefined), Effect.orDie);
        let expired = false;
        let askedOver: string | undefined;
        // Revalidate the surviving caller/mode limits and resolve the current link on every chunk.
        const observed = yield* peerMonitor(
          target,
          Effect.gen(function* () {
            // Read as it asks: the link may be renewed or replaced while a refusal is on its way.
            expired = yield* linkExpired(target).pipe(Effect.orDie);
            askedOver = yield* generation;
            return yield* forwarding.call(scope, ThreadRequestObserveTool, target, {
              operationId: current.operationId,
              ...(token === undefined ? {} : { afterToken: token }),
              fence: current.state === "sending",
              timeoutMs: 50_000,
            });
          }),
        ).pipe(Effect.result);
        if (observed._tag === "Failure") {
          if (
            (observed.failure.code === "capability_denied" &&
              !expired &&
              (yield* generation) === askedOver) ||
            observed.failure.code === "thread_not_found" ||
            observed.failure.code === "invalid_request"
          ) {
            yield* mutate(
              store.resolve(
                current.dependencyId,
                current.generation,
                "unknown",
                "Observation authority ended. Remote work may continue; its outcome is unknown.",
              ),
            );
            continue;
          }
          yield* mutate(store.observe(current.dependencyId, current.generation, "unreachable"));
          // Every other failure code carries no delay of its own; never spin on it.
          yield* Effect.sleep(retryDelayMs(unreachable));
          unreachable += 1;
          continue;
        }
        observation = observed.success;
      }
      unreachable = 0;
      token = observation.token;
      if (observation.state === "pending" && observation.observation === "admission_held") {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        heldSince ??= now;
        if (!heldTold && now - heldSince >= ADMISSION_HELD_NOTICE_MS) {
          heldTold = true;
          yield* tellHeld(current, now - heldSince);
        }
      } else heldSince = undefined;
      yield* mutate(
        Effect.gen(function* () {
          yield* store.observe(
            current.dependencyId,
            current.generation,
            observation.observation,
            observation.request ?? undefined,
          );
          if (observation.outcome !== null)
            yield* store.resolve(
              current.dependencyId,
              current.generation,
              observation.outcome,
              observation.result ?? "The request ended without an explicit result.",
            );
        }),
      );
    }
  });
  // A failed follower retries itself; follow() re-reads the dependency and exits once it is
  // released, delivered or replaced, so a retry never outlives its work.
  const followWithRetry = Effect.fn("DependencyReactor.followWithRetry")(function* (
    dependency: Dependency,
  ) {
    for (let attempt = 0; ; attempt++) {
      const exit = yield* Effect.exit(follow(dependency));
      if (Exit.isSuccess(exit)) return;
      if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt;
      const delayMs = retryDelayMs(attempt);
      yield* Effect.logWarning("Result dependency follower failed; retrying", {
        dependencyId: dependency.dependencyId,
        delayMs,
        cause: exit.cause,
      });
      yield* Effect.sleep(delayMs);
    }
  });
  const start = Effect.fn("DependencyReactor.start")(function* () {
    yield* bootWorkerStarted("thread-result-dependencies");
    const scope = yield* Effect.scope;
    // A completed acquisition fences publication even if stream execution starts later.
    // Failure propagates before any subscriber/follower is admitted; it is not readiness.
    const domainEvents = yield* orchestrator.acquireDomainEvents;
    const subscription = yield* changes.subscribe;
    const run = Effect.gen(function* () {
      const reconcile = Effect.fn("DependencyReactor.reconcile")(function* (
        threadIds?: ReadonlyArray<ThreadId>,
      ) {
        const dependencies =
          threadIds === undefined
            ? yield* store.dependencies()
            : (yield* Effect.forEach(threadIds, (id) => store.dependencies(id))).flat();
        for (const dependency of dependencies) {
          const previous = running.get(dependency.dependencyId);
          if (
            dependency.state === "released" ||
            dependency.state === "delivered" ||
            (dependency.state === "resolved" && !wakeEligible(dependency)) ||
            (previous?.generation !== undefined && previous.generation !== dependency.generation)
          ) {
            if (previous) {
              running.delete(dependency.dependencyId);
              if (previous.fiber) yield* Fiber.interrupt(previous.fiber);
            }
          }
          if (
            ["released", "delivered"].includes(dependency.state) ||
            (dependency.state === "resolved" && !wakeEligible(dependency)) ||
            running.has(dependency.dependencyId) ||
            changes.isSending(dependency.dependencyId)
          )
            continue;
          const entry: { generation: number; fiber?: Fiber.Fiber<void> } = {
            generation: dependency.generation,
          };
          running.set(dependency.dependencyId, entry);
          const fiber = yield* followWithRetry(dependency).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (running.get(dependency.dependencyId) === entry)
                  running.delete(dependency.dependencyId);
              }),
            ),
            Effect.forkIn(scope),
          );
          entry.fiber = fiber;
        }
        for (const threadId of threadIds ?? []) {
          if ((yield* store.duties(threadId)).outgoing !== 0) continue;
          yield* orchestrator.finalizeDelegatedTask(threadId);
        }
      });
      // A pass that fails before it admits a follower leaves nothing else to retry its work, so
      // it repeats here on the followers' backoff until it succeeds, without holding up the
      // subscriber. Each key has one retry loop; a failure while that loop reads runs it again.
      const retrying = new Map<string, { owed: boolean }>();
      const untilReconciled = Effect.fn("DependencyReactor.untilReconciled")(function* <E>(
        key: string,
        warning: string,
        pass: Effect.Effect<void, E>,
      ) {
        const fails = (delayMs: number) =>
          pass.pipe(
            Effect.as(false),
            Effect.catchCause((cause) =>
              Effect.logWarning(warning, { delayMs, cause }).pipe(Effect.as(true)),
            ),
          );
        if (!(yield* fails(retryDelayMs(0)))) return;
        const active = retrying.get(key);
        if (active !== undefined) {
          active.owed = true;
          return;
        }
        const entry = { owed: true };
        retrying.set(key, entry);
        yield* Effect.gen(function* () {
          for (let attempt = 0; entry.owed; attempt++) {
            yield* Effect.sleep(retryDelayMs(attempt));
            entry.owed = false;
            if (yield* fails(retryDelayMs(attempt + 1))) entry.owed = true;
          }
          retrying.delete(key);
        }).pipe(Effect.forkIn(scope));
      });
      // An unreadable gate leaves the hold armed, so the caller's retry can still release it.
      const releaseArmed = Effect.fn("DependencyReactor.releaseArmed")(function* (
        threadId: ThreadId,
        hold: Parameters<typeof store.wakes.finishArming>[0],
      ) {
        const admission = Option.isSome(probe) ? yield* probe.value.check(threadId) : "closed";
        if (admission === "unavailable")
          return yield* new Probe.StartAdmissionUnavailable({ threadId });
        yield* mutate(store.wakes.finishArming(hold, admission === "open"));
      });
      // The event that armed a hold is not delivered again after a restart or a resubscribe.
      const releaseAllArmed = Effect.fn("DependencyReactor.releaseAllArmed")(function* () {
        if (Option.isNone(probe)) return;
        let after = 0;
        while (true) {
          const holds = yield* store.wakes.listArmed(after, ARMED_PAGE_SIZE);
          for (const hold of holds) {
            const threadId = ThreadId.make(hold.thread_id);
            yield* untilReconciled(
              `armed:${hold.dependency_id}:${hold.release_sequence}`,
              "Armed dependency wake remains held; retrying",
              releaseArmed(threadId, hold).pipe(Effect.andThen(reconcile([threadId]))),
            );
          }
          if (holds.length < ARMED_PAGE_SIZE) return;
          after = holds.at(-1)!.release_sequence;
        }
      });
      const reconcileAll = untilReconciled(
        "all",
        "Dependency recovery failed; retrying",
        reconcile(),
      ).pipe(
        Effect.andThen(
          untilReconciled(
            "armed",
            "Armed dependency wake recovery failed; retrying",
            releaseAllArmed(),
          ),
        ),
      );
      // Run a subscriber for the life of the startup scope. If it ends or fails, back off and
      // resubscribe, then reconcile everything once so changes made while it was down are seen.
      // The first run uses the baseline acquired above, which fences startup.
      const supervise = Effect.fn("DependencyReactor.supervise")(function* (
        name: string,
        first: Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
        resubscribe: Effect.Effect<
          Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
          Orchestrator.OrchestratorV2Error,
          Scope.Scope
        >,
      ) {
        let run = first;
        for (let attempt = 0; ; attempt++) {
          const exit = yield* Effect.exit(run);
          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
            return yield* Effect.interrupt;
          const delayMs = retryDelayMs(attempt);
          yield* Effect.logWarning(`Dependency ${name} subscriber stopped; resubscribing`, {
            delayMs,
            ...(Exit.isFailure(exit) ? { cause: exit.cause } : {}),
          });
          yield* Effect.sleep(delayMs);
          run = Effect.scoped(
            resubscribe.pipe(Effect.flatMap((next) => reconcileAll.pipe(Effect.andThen(next)))),
          );
        }
      });
      const consumeChanges = (source: typeof subscription) =>
        Stream.fromSubscription(source).pipe(
          Stream.runForEach((change) =>
            untilReconciled(
              `threads:${change.threadIds.join(",")}`,
              "Dependency change reconciliation failed; retrying",
              reconcile(change.threadIds),
            ),
          ),
        );
      const consumeEvents = (source: typeof domainEvents) =>
        source.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" ||
              event.type === "run.updated" ||
              event.type === "thread.unarchived" ||
              event.type === "thread.unsettled",
          ),
          Stream.runForEach((event) =>
            untilReconciled(
              // Only this event can finish the holds it armed, so it never shares a retry.
              event.type === "provider-turn.updated"
                ? `event:${event.id}`
                : `threads:${event.threadId}`,
              "Dependency event reconciliation failed; retrying",
              Effect.gen(function* () {
                if (event.type === "provider-turn.updated") {
                  for (const hold of yield* store.wakes.armedBy(event.id)) {
                    yield* releaseArmed(event.threadId, hold);
                  }
                }
                yield* reconcile([event.threadId]);
              }),
            ),
          ),
        );
      yield* supervise(
        "changes",
        consumeChanges(subscription),
        changes.subscribe.pipe(Effect.map(consumeChanges)),
      ).pipe(Effect.forkScoped);
      yield* supervise(
        "event",
        consumeEvents(domainEvents),
        orchestrator.acquireDomainEvents.pipe(Effect.map(consumeEvents)),
      ).pipe(Effect.forkScoped);
      yield* sql
        .withTransaction(store.prune)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Dependency retention deferred", { cause }),
          ),
        );
      yield* reconcileAll;
      // Retention also runs while the server stays up; the startup pass alone never repeats.
      yield* Effect.sleep(PRUNE_INTERVAL_MS).pipe(
        Effect.andThen(
          sql
            .withTransaction(store.prune)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Dependency retention deferred", { cause }),
              ),
            ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
    });
    // Routes must finish acquisition before trial recovery can begin. Acquire the
    // observation baseline eagerly, then park all reconciliation until recovery
    // and activation finish so recovery cannot cancel an already delivered wake.
    const activation = yield* ServerActivation;
    if (activation === undefined) yield* run;
    else yield* forkParked(run);
  });
  return DependencyReactor.of({ start });
});
export const layer = Layer.effect(DependencyReactor, make);

export const layerWorker = Layer.effectDiscard(
  DependencyReactor.pipe(Effect.flatMap((reactor) => reactor.start())),
).pipe(Layer.provide(layer));
