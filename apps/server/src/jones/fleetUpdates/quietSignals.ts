import type { BackgroundPolicySnapshot } from "@t3tools/contracts/background";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { BackgroundPolicy } from "../../background/BackgroundPolicy.ts";
import { TerminalManager } from "../../terminal/Manager.ts";
import { keepRunning } from "../liveness/keepRunning.ts";
import type { HostWorkSnapshot } from "../updates/followerPolicy.ts";
import { readHostWork } from "../updates/hostWork.ts";
import { UpdateAdmissionFence } from "../updates/UpdateAdmissionFence.ts";

/** What an automatic activation waits on. Each read is current when it is made. */
export interface FleetQuietSignals {
  /** Epoch milliseconds of the latest client or terminal activity on this server. */
  readonly lastInputAt: Effect.Effect<number>;
  readonly runningTerminals: Effect.Effect<number>;
  readonly work: Effect.Effect<HostWorkSnapshot | "unavailable">;
}

/**
 * An unexpired client lease marked `recentlyInteracted` counts as input now. The manager also
 * records PTY writes and spawns as they happen, before client reporting or subprocess polling
 * can catch up. The idle window restarts with the server.
 */
export const makeFleetQuietSignals = Effect.gen(function* () {
  const background = yield* BackgroundPolicy;
  const terminals = yield* TerminalManager;
  const sql = yield* SqlClient.SqlClient;
  const fence = yield* Effect.serviceOption(UpdateAdmissionFence);
  const fencedWork = Option.isSome(fence)
    ? Effect.all({
        activeProviderUpdates: fence.value.activeProviderUpdateCount,
        activeClones: fence.value.activeCloneCount,
      })
    : Effect.succeed({});
  let lastInput = yield* Clock.currentTimeMillis;
  const note = (snapshot: BackgroundPolicySnapshot) => {
    for (const lease of snapshot.leases)
      if (lease.recentlyInteracted)
        lastInput = Math.max(lastInput, DateTime.toEpochMillis(lease.updatedAt));
  };
  const outerScope = yield* Effect.scope;
  let initialScope: Scope.Closeable | undefined = yield* Scope.fork(outerScope);
  const initial = yield* background.subscribe.pipe(Scope.provide(initialScope));
  note(initial.latest);
  let pendingChanges: typeof initial.changes | undefined = initial.changes;
  yield* keepRunning(
    "fleet-updates.quiet-signals",
    Effect.scoped(
      Effect.gen(function* () {
        let changes: typeof initial.changes;
        if (pendingChanges !== undefined && initialScope !== undefined) {
          changes = pendingChanges;
          const ownedScope = initialScope;
          pendingChanges = undefined;
          initialScope = undefined;
          yield* Effect.addFinalizer((exit) => Scope.close(ownedScope, exit));
        } else {
          const subscription = yield* background.subscribe;
          note(subscription.latest);
          changes = subscription.changes;
        }
        yield* Stream.runForEach(changes, (snapshot) => Effect.sync(() => note(snapshot)));
      }),
    ),
  );
  const running = new Map<string, boolean>();
  const key = (threadId: string, terminalId: string) => JSON.stringify([threadId, terminalId]);
  const unsubscribe = yield* terminals.subscribeMetadata((event) =>
    Effect.sync(() => {
      if (event.type === "snapshot") {
        running.clear();
        for (const terminal of event.terminals)
          running.set(key(terminal.threadId, terminal.terminalId), terminal.hasRunningSubprocess);
      } else if (event.type === "upsert") {
        running.set(
          key(event.terminal.threadId, event.terminal.terminalId),
          event.terminal.hasRunningSubprocess,
        );
      } else {
        running.delete(key(event.threadId, event.terminalId));
      }
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  return {
    lastInputAt: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const snapshot = yield* background.snapshot;
      note(snapshot);
      const interacting = snapshot.leases.some(
        (lease) => lease.recentlyInteracted && DateTime.toEpochMillis(lease.expiresAt) > now,
      );
      const terminalActivityAt = yield* terminals.lastActivityAt;
      return Math.max(interacting ? now : lastInput, terminalActivityAt ?? lastInput);
    }),
    runningTerminals: Effect.sync(() => [...running.values()].filter(Boolean).length),
    work: readHostWork.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.zipWith(fencedWork, (work, fenced) => ({ ...work, ...fenced })),
      Effect.orElseSucceed(() => "unavailable" as const),
    ),
  } satisfies FleetQuietSignals;
});
