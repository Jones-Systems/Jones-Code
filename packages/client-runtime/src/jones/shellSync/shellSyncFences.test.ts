import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { recordServerClock, toServerClock } from "../../clock.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../../connection/model.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as ConnectionWakeups from "../../connection/wakeups.ts";
import * as Persistence from "../../platform/persistence.ts";
import * as RpcSession from "../../rpc/session.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import { makeEnvironmentShellState } from "../../state/environmentShells.ts";
import * as EnvironmentThreads from "../../state/environmentThreads.ts";
import * as ShellSnapshotLoader from "../../state/shellSnapshotHttp.ts";
import { threadFamilyRowsMissingFromShell } from "../../state/threadFamilies.ts";
import { v2ShellSnapshot, v2ThreadShell } from "../../state/orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({
      shellResumeCompletionMarker: true,
      environment: { serverVersion: "1.0.0" },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    socketOpened: Effect.void,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

/** A shell cache that keeps only what a test seeds and records shell saves. */
const shellCache = (
  saveShell: Persistence.EnvironmentCacheStore["Service"]["saveShell"],
  cachedShell?: Persistence.CachedShellSnapshot,
) =>
  Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeed(Option.fromUndefinedOr(cachedShell)),
    saveShell,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    saveThreadIfNewer: () => Effect.succeed(false),
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });

const makePersistenceHarness = Effect.fn("test.makeShellPersistenceHarness")(function* (
  saveShell: Persistence.EnvironmentCacheStore["Service"]["saveShell"],
  config: Partial<ServerConfig> = {},
  loadSnapshot?: ShellSnapshotLoader.ShellSnapshotLoader["Service"]["load"],
  cachedShell?: Persistence.CachedShellSnapshot,
) {
  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
  const subscribeInputs = yield* Queue.unbounded<unknown>();
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
      Stream.unwrap(Queue.offer(subscribeInputs, input).pipe(Effect.as(Stream.fromQueue(events)))),
  } as unknown as WsRpcProtocolClient;
  const baseSession = session(client);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(
      Option.some({
        ...baseSession,
        initialConfig: baseSession.initialConfig.pipe(
          Effect.map((initial) => ({ ...initial, ...config })),
        ),
      }),
    ),
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const cache = shellCache(saveShell, cachedShell);
  const threads = EnvironmentThreads.EnvironmentThreads.of({
    changes: () => Stream.never,
    loadEarlier: () => Effect.die("unused"),
    reconcilePendingWork: () => Effect.void,
    saveLatestPage: () => Effect.void,
    forget: () => Effect.void,
  });
  const state = yield* makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(EnvironmentThreads.EnvironmentThreads, threads),
    Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
      load: loadSnapshot ?? (() => Effect.succeedNone),
    }),
    Effect.provideService(ConnectionWakeups.ConnectionWakeups, {
      changes: Stream.fromQueue(wakeups),
    }),
  );
  const send = Effect.fn("test.sendShellItem")(function* (
    item: OrchestrationV2ShellStreamItem,
    ready: (snapshot: OrchestrationV2ShellSnapshot) => boolean,
  ) {
    const previous = yield* SubscriptionRef.get(state);
    yield* Queue.offer(events, item);
    return yield* SubscriptionRef.changes(state).pipe(
      Stream.filter((value) => value !== previous),
      Stream.map((value) => value.snapshot),
      Stream.filter(Option.isSome),
      Stream.map((value) => value.value),
      Stream.filter(ready),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });
  yield* send(
    cachedShell === undefined
      ? { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT }
      : { kind: "synchronized" },
    () => true,
  );
  return { state, send, subscribeInputs, wakeups, supervisor };
});

describe("Jones environment shell synchronization", () => {
  it.effect(
    "corrects the server clock from live shell updates after replay and refresh fencing",
    () =>
      Effect.gen(function* () {
        const environmentId = TARGET.environmentId;
        const record = (serverTimeMs: number | undefined) =>
          recordServerClock(environmentId, { serverTimeMs, requestedAtMs: 0, receivedAtMs: 0 });
        yield* Effect.acquireRelease(
          Effect.sync(() => record(0)),
          () => Effect.sync(() => record(undefined)),
        );
        const h = yield* makePersistenceHarness(() => Effect.void, { shellThreadRefresh: true });
        const replay = { ...v2ThreadShell, updatedAt: DateTime.makeUnsafe(5_000) };
        yield* h.send(
          { kind: "thread.updated", sequence: 2, thread: replay, location: "active" },
          (snapshot) => snapshot.snapshotSequence === 2,
        );
        expect(toServerClock(environmentId, 0)).toBe(0);

        yield* h.send({ kind: "synchronized" }, () => true);
        const refreshed = { ...v2ThreadShell, title: "Dependency refresh" };
        yield* h.send(
          { kind: "thread.refreshed", sequence: 5, thread: refreshed, location: "active" },
          (snapshot) => snapshot.threads[0]?.title === refreshed.title,
        );
        const stale = yield* h.send(
          { kind: "thread.updated", sequence: 3, thread: replay, location: "active" },
          (snapshot) => snapshot.snapshotSequence === 3,
        );
        expect(stale.threads[0]?.title).toBe(refreshed.title);
        expect(toServerClock(environmentId, 0)).toBe(0);

        const live = { ...v2ThreadShell, updatedAt: DateTime.makeUnsafe(1_000) };
        yield* h.send(
          { kind: "thread.updated", sequence: 6, thread: live, location: "active" },
          (snapshot) => snapshot.snapshotSequence === 6,
        );
        expect(toServerClock(environmentId, 0)).toBe(1_000);
      }),
  );

  it.effect("flushes deferred links when their publication closes the shell scope", () =>
    Effect.gen(function* () {
      const linksReady = yield* Deferred.make<void>();
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 1,
        url: "https://github.com/pingdotgg/t3code/pull/1",
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makePersistenceHarness(
            (_id, snapshot) => Ref.update(saved, (values) => [...values, snapshot]),
            {},
            () =>
              Effect.succeedSome({
                ...LIVE_SHELL_SNAPSHOT,
                loadPullRequests: Deferred.await(linksReady).pipe(
                  Effect.as(new Map([[v2ThreadShell.id, [link]]])),
                ),
              }),
          );
          yield* TestClock.adjust("500 millis");
          expect(yield* Ref.get(saved)).toEqual([]);
          yield* Deferred.succeed(linksReady, undefined);
          yield* SubscriptionRef.changes(h.state).pipe(
            Stream.filter((state) =>
              Option.exists(
                state.snapshot,
                (snapshot) =>
                  snapshot.threads[0]?.pullRequests?.some((value) => value.url === link.url) ===
                  true,
              ),
            ),
            Stream.runHead,
          );
        }),
      );
      expect((yield* Ref.get(saved)).at(-1)?.threads[0]?.pullRequests).toEqual([link]);
    }),
  );

  it.effect.each(["replacement", "same-session resubscription"] as const)(
    "fences an applying snapshot and buffered freshness marker across %s",
    (change) =>
      Effect.gen(function* () {
        const applying = yield* Deferred.make<void>();
        const markerProduced = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const successorStarted = yield* Deferred.make<void>();
        const subscriptions = yield* Queue.unbounded<number | undefined>();
        const firstEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const nextEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        let attempts = 0;
        let subscribed = 0;
        let loads = 0;
        const currentSnapshot = { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 2 };
        const currentSession: RpcSession.RpcSession = {
          ...session({} as WsRpcProtocolClient),
          initialConfig: Effect.gen(function* () {
            attempts += 1;
            if (attempts === 2) yield* Deferred.succeed(successorStarted, undefined);
            return {
              shellResumeCompletionMarker: true,
              environment: { serverVersion: "1.0.0" },
            } as never;
          }),
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: { afterSequence?: number }) => {
              // Counts subscriptions, not config reads: a same-session resubscription reuses the
              // verified config.
              const events = ++subscribed === 1 ? firstEvents : nextEvents;
              return Stream.fromEffect(Queue.offer(subscriptions, input.afterSequence)).pipe(
                Stream.drain,
                Stream.concat(
                  Stream.fromQueue(events).pipe(
                    Stream.tap((item) =>
                      item.kind === "synchronized"
                        ? Deferred.succeed(markerProduced, undefined)
                        : Effect.void,
                    ),
                  ),
                ),
              );
            },
          } as unknown as WsRpcProtocolClient,
        };
        const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(currentSession),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: activeSession,
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const cache = shellCache(() => Effect.void);
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(
            EnvironmentThreads.EnvironmentThreads,
            EnvironmentThreads.EnvironmentThreads.of({
              changes: () => Stream.never,
              loadEarlier: () => Effect.die("unused"),
              reconcilePendingWork: () => Effect.void,
              saveLatestPage: () => Effect.void,
              forget: () => Effect.void,
            }),
          ),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
            load: () =>
              Effect.sync(() => (++loads === 1 ? Option.none() : Option.some(currentSnapshot))),
          }),
          Effect.provideService(ConnectionWakeups.ConnectionWakeups, {
            changes: Stream.fromQueue(wakeups),
          }),
        );
        expect(yield* Queue.take(subscriptions)).toBeUndefined();
        expect(attempts).toBe(1);
        const semaphore = shellState.semaphore;
        const withPermit = semaphore.withPermit;
        semaphore.withPermit = (effect) => {
          semaphore.withPermit = withPermit;
          return withPermit(
            Deferred.succeed(applying, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(effect),
            ),
          );
        };
        yield* Queue.offerAll(firstEvents, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 99 } },
          {
            kind: "thread.refreshed",
            sequence: 99,
            location: "active",
            thread: { ...v2ThreadShell, title: "Stale producer refresh" },
          },
          { kind: "synchronized" },
        ]);
        yield* Deferred.await(applying);
        yield* Deferred.await(markerProduced);
        if (change === "replacement") {
          yield* SubscriptionRef.set(activeSession, Option.some({ ...currentSession }));
          yield* Deferred.await(successorStarted);
        } else {
          yield* Queue.offer(wakeups, "application-active");
          // The same session's verified config is reused, so its successor never reads the config
          // again; the clock lets it reach the permit the applying snapshot still holds.
          yield* TestClock.adjust("1 millis");
        }
        yield* Deferred.succeed(release, undefined);
        expect(yield* Queue.take(subscriptions)).toBe(2);
        expect(attempts).toBe(change === "replacement" ? 2 : 1);
        const current = yield* SubscriptionRef.get(shellState);
        expect(Option.getOrThrow(current.snapshot).snapshotSequence).toBe(2);
        expect(Option.getOrThrow(current.snapshot).threads[0]?.title).toBe(v2ThreadShell.title);
        expect(current.status).toBe("synchronizing");
        yield* Queue.offerAll(nextEvents, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 1 } },
          { kind: "synchronized" },
        ]);
        const live = yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((value) => value.status === "live"),
          Stream.runHead,
        );
        expect(Option.getOrThrow(Option.getOrThrow(live).snapshot).snapshotSequence).toBe(1);
      }),
  );

  it.effect("drops an older snapshot's links once a newer snapshot reuses its rows", () =>
    Effect.gen(function* () {
      const link = (number: number): ThreadPullRequestLink => ({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        url: `https://github.com/pingdotgg/t3code/pull/${number}`,
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      });
      const firstLinks = yield* Deferred.make<void>();
      const secondLinks = yield* Deferred.make<void>();
      const firstFillStarted = yield* Deferred.make<void>();
      const loads = yield* Ref.make(0);
      const subscriptions = yield* Ref.make(0);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
          Stream.unwrap(Ref.update(subscriptions, (n) => n + 1).pipe(Effect.as(Stream.never))),
      } as unknown as WsRpcProtocolClient;
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = shellCache(() => Effect.void);
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Ref.updateAndGet(loads, (n) => n + 1).pipe(
            Effect.map((n) =>
              Option.some({
                ...v2ShellSnapshot,
                snapshotSequence: n,
                loadPullRequests: (n === 1
                  ? Deferred.succeed(firstFillStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(firstLinks)),
                    )
                  : Deferred.await(secondLinks)
                ).pipe(Effect.as(new Map([[v2ThreadShell.id, [link(n)]]]))),
              }),
            ),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          EnvironmentThreads.EnvironmentThreads,
          EnvironmentThreads.EnvironmentThreads.of({
            changes: () => Stream.never,
            loadEarlier: () => Effect.die("unused"),
            reconcilePendingWork: () => Effect.void,
            saveLatestPage: () => Effect.void,
            forget: () => Effect.void,
          }),
        ),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );
      yield* Deferred.await(firstFillStarted);

      // New omissions make the next session reload instead of resuming.
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          initialConfig: Effect.succeed({
            shellThreadFamilies: true,
            environment: { serverVersion: "1.0.0" },
          } as never),
        }),
      );
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 2,
        ),
        Stream.runHead,
      );

      yield* Deferred.succeed(firstLinks, undefined);
      yield* Deferred.succeed(secondLinks, undefined);
      const filled = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map((state) => Option.getOrThrow(state.snapshot).threads[0]?.pullRequests),
        Stream.filter((links) => links !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(filled).toEqual([link(2)]);
    }),
  );

  it.effect("resumes the shell on the same session after the server ends its stream", () =>
    Effect.gen(function* () {
      // Regression: a shell stream that ended while its connection stayed up left the
      // sidebar frozen, so a newly created thread never appeared until a reload.
      const subscribeInputs = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const liveEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const created = {
        ...v2ThreadShell,
        id: ThreadId.make("thread-created-after-stream-end"),
        title: "Created after the stream ended",
      };
      const endedSnapshot = { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 };
      const currentSession: RpcSession.RpcSession = {
        ...session({} as WsRpcProtocolClient),
        client: {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: { afterSequence?: number }) =>
            Stream.unwrap(
              Ref.updateAndGet(subscribeInputs, (inputs) => [...inputs, input.afterSequence]).pipe(
                Effect.map((inputs) =>
                  inputs.length === 1
                    ? Stream.fromIterable<OrchestrationV2ShellStreamItem>([
                        { kind: "snapshot", snapshot: endedSnapshot },
                        { kind: "synchronized" },
                      ])
                    : Stream.fromQueue(liveEvents),
                ),
              ),
            ),
        } as unknown as WsRpcProtocolClient,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(currentSession)),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const cache = shellCache(() => Effect.void);
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          EnvironmentThreads.EnvironmentThreads,
          EnvironmentThreads.EnvironmentThreads.of({
            changes: () => Stream.never,
            loadEarlier: () => Effect.die("unused"),
            reconcilePendingWork: () => Effect.void,
            saveLatestPage: () => Effect.void,
            forget: () => Effect.void,
          }),
        ),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
          load: () => Effect.succeedNone,
        }),
      );

      // Let the first stream's items land first; the resume cursor comes from them.
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (value) =>
            value.status === "live" &&
            Option.exists(value.snapshot, (snapshot) => snapshot.snapshotSequence === 5),
        ),
        Stream.runHead,
      );
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if ((yield* Ref.get(subscribeInputs)).length >= 2) break;
        yield* TestClock.adjust("1 second");
      }
      expect(yield* Ref.get(subscribeInputs)).toEqual([undefined, 5]);

      yield* Queue.offer(liveEvents, {
        kind: "thread.updated",
        sequence: 6,
        location: "active",
        thread: created,
      });
      const recovered = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) =>
          Option.match(value.snapshot, {
            onNone: () => false,
            onSome: (snapshot) => snapshot.threads.some((thread) => thread.id === created.id),
          }),
        ),
        Stream.runHead,
      );
      expect(Option.isSome(recovered)).toBe(true);
    }),
  );
});

it.effect.each([true, false])(
  "CR-R3: omission ahead of removal invalidates a stale family row (shell row present: %s)",
  (present) =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(() => Effect.void, { shellThreadRefresh: true });
      const waiting = {
        ...v2ThreadShell,
        pendingBackgroundTasks: [
          {
            taskId: "jones-dependency:answer",
            kind: "monitor" as const,
            awaited: true as const,
            description: "Waiting for VPS review",
          },
        ],
      };
      const families = [{ snapshotSequence: 10, threads: [waiting] }];
      yield* h.send(
        {
          kind: "snapshot",
          snapshot: {
            ...LIVE_SHELL_SNAPSHOT,
            snapshotSequence: 10,
            threads: present ? [waiting] : [],
          },
        },
        () => true,
      );
      yield* h.send(
        { kind: "thread.omitted", sequence: 12, location: "active", threadId: waiting.id },
        () => true,
      );
      const missing = yield* h.send(
        { kind: "thread.removed", sequence: 11, location: "active", threadId: waiting.id },
        () => true,
      );
      const state = yield* SubscriptionRef.get(h.state);
      expect(state.removedAt.get(waiting.id)).toBe(12);
      expect(missing.snapshotSequence).toBe(11);
      expect(missing.threads).toEqual([]);
      expect(
        threadFamilyRowsMissingFromShell({
          shellThreads: missing.threads,
          families,
          removedAt: state.removedAt,
        }),
      ).toEqual([]);
      const cleared = { ...waiting, pendingBackgroundTasks: [] };
      yield* h.send(
        { kind: "thread.refreshed", sequence: 13, location: "active", thread: cleared },
        () => true,
      );
      const current = yield* h.send(
        { kind: "thread.omitted", sequence: 12, location: "active", threadId: waiting.id },
        () => true,
      );
      expect(current.threads).toEqual([cleared]);
      expect(current.snapshotSequence).toBe(11);
    }),
);

it.effect(
  "CR-R3: persists quiet equal-sequence omission and fences stale rows across same-session reconnect",
  () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makePersistenceHarness(
            (_id, snapshot) => Ref.update(saved, (values) => [...values, snapshot]),
            { shellThreadRefresh: true },
          );
          yield* Queue.take(h.subscribeInputs);
          yield* h.send(
            { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 10 } },
            () => true,
          );
          const omitted = {
            kind: "thread.omitted" as const,
            sequence: 12,
            location: "active" as const,
            threadId: v2ThreadShell.id,
          };
          const missing = yield* h.send(omitted, (snapshot) => snapshot.threads.length === 0);
          expect(missing.snapshotSequence).toBe(10);
          expect((yield* SubscriptionRef.get(h.state)).removedAt.get(v2ThreadShell.id)).toBe(12);
          yield* Queue.offer(h.wakeups, "application-active");
          expect(yield* Queue.take(h.subscribeInputs)).toMatchObject({
            afterSequence: 10,
            acceptThreadRefresh: true,
          });
          yield* h.send(
            { kind: "thread.refreshed", sequence: 11, location: "active", thread: v2ThreadShell },
            () => true,
          );
          const replay = yield* h.send(
            { kind: "thread.updated", sequence: 11, location: "active", thread: v2ThreadShell },
            () => true,
          );
          expect(replay.snapshotSequence).toBe(11);
          expect(replay.threads).toEqual([]);
          yield* h.send({ ...omitted, sequence: 11 }, () => true);
          yield* h.send(
            { kind: "thread.updated", sequence: 12, location: "active", thread: v2ThreadShell },
            () => true,
          );
          const quiet = yield* h.send(omitted, () => true);
          expect(quiet.snapshotSequence).toBe(12);
          expect(quiet.threads).toEqual([]);
          yield* h.send({ kind: "synchronized" }, () => true);
          expect((yield* SubscriptionRef.get(h.state)).status).toBe("live");
        }),
      );
      expect((yield* Ref.get(saved)).at(-1)?.threads).toEqual([]);
      expect((yield* Ref.get(saved)).at(-1)?.snapshotSequence).toBe(12);
    }),
);

it.effect.each([undefined, false, true])(
  "negotiates shell refresh support only when advertised as true (%s)",
  (shellThreadRefresh) =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(
        () => Effect.void,
        shellThreadRefresh === undefined ? {} : { shellThreadRefresh },
      );
      const input = yield* Queue.take(h.subscribeInputs);
      if (shellThreadRefresh === true) expect(input).toMatchObject({ acceptThreadRefresh: true });
      else expect(input).not.toHaveProperty("acceptThreadRefresh");
    }),
);

it.effect("applies and persists quiet equal-sequence resume refreshes before synchronization", () =>
  Effect.gen(function* () {
    const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makePersistenceHarness(
          (_id, snapshot) => Ref.update(saved, (values) => [...values, snapshot]),
          { shellThreadRefresh: true },
        );
        yield* Queue.take(h.subscribeInputs);
        yield* h.send({ kind: "synchronized" }, () => true);
        const generation = (yield* SubscriptionRef.get(h.state)).generation;
        yield* Queue.offer(h.wakeups, "application-active");
        expect(yield* Queue.take(h.subscribeInputs)).toMatchObject({
          afterSequence: 1,
          acceptThreadRefresh: true,
        });
        expect((yield* SubscriptionRef.get(h.state)).status).toBe("synchronizing");
        const task = {
          taskId: "jones-dependency:answer",
          kind: "monitor",
          awaited: true as const,
          description: "Waiting for VPS review",
        } as const;
        const refreshed = yield* h.send(
          {
            kind: "thread.refreshed",
            sequence: 1,
            location: "active",
            thread: { ...v2ThreadShell, pendingBackgroundTasks: [task] },
          },
          (snapshot) => snapshot.threads[0]?.pendingBackgroundTasks?.length === 1,
        );
        expect(refreshed.snapshotSequence).toBe(1);
        expect((yield* SubscriptionRef.get(h.state)).generation).toBe(generation);
        expect((yield* SubscriptionRef.get(h.state)).status).toBe("synchronizing");
        yield* h.send({ kind: "synchronized" }, () => true);
        expect((yield* SubscriptionRef.get(h.state)).status).toBe("live");
      }),
    );
    expect(
      (yield* Ref.get(saved)).at(-1)?.threads[0]?.pendingBackgroundTasks?.[0]?.description,
    ).toBe("Waiting for VPS review");
    expect((yield* Ref.get(saved)).at(-1)?.snapshotSequence).toBe(1);
  }),
);

it.effect.each(["removed", "archived"] as const)(
  "fences equal-sequence refreshes of a %s thread and resets removal facts with a snapshot",
  (removal) =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(() => Effect.void, { shellThreadRefresh: true });
      yield* h.send(
        removal === "removed"
          ? {
              kind: "thread.removed",
              sequence: 2,
              location: "active",
              threadId: v2ThreadShell.id,
            }
          : {
              kind: "thread.updated",
              sequence: 2,
              location: "archive",
              thread: v2ThreadShell,
            },
        (snapshot) => snapshot.threads.length === 0,
      );
      expect((yield* SubscriptionRef.get(h.state)).removedAt.get(v2ThreadShell.id)).toBe(2);
      const ignored = yield* h.send(
        {
          kind: "thread.refreshed",
          sequence: 2,
          location: "active",
          thread: v2ThreadShell,
        },
        () => true,
      );
      expect(ignored.threads).toEqual([]);
      const generation = (yield* SubscriptionRef.get(h.state)).generation;
      yield* h.send(
        { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 } },
        (snapshot) => snapshot.snapshotSequence === 5,
      );
      expect((yield* SubscriptionRef.get(h.state)).generation).toBeGreaterThan(generation);
      expect((yield* SubscriptionRef.get(h.state)).removedAt.size).toBe(0);
      const stale = yield* h.send(
        {
          kind: "thread.refreshed",
          sequence: 4,
          location: "active",
          thread: { ...v2ThreadShell, title: "Stale before snapshot" },
        },
        () => true,
      );
      expect(stale.threads[0]?.title).toBe(v2ThreadShell.title);
      const current = yield* h.send(
        {
          kind: "thread.refreshed",
          sequence: 5,
          location: "active",
          thread: { ...v2ThreadShell, title: "Current after snapshot" },
        },
        (snapshot) => snapshot.threads[0]?.title === "Current after snapshot",
      );
      expect(current.snapshotSequence).toBe(5);
    }),
);

it.effect.each(["updated", "removed", "archived"] as const)(
  "preserves refresh 12 across the same thread's %s replay 11 and stale refresh 11",
  (kind) =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(() => Effect.void, { shellThreadRefresh: true });
      yield* h.send(
        { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 10 } },
        () => true,
      );
      const waiting = {
        ...v2ThreadShell,
        pendingBackgroundTasks: [
          {
            taskId: "jones-dependency:answer",
            kind: "monitor" as const,
            awaited: true as const,
            description: "Waiting for VPS review",
          },
        ],
      };
      yield* h.send(
        { kind: "thread.refreshed", sequence: 12, location: "active", thread: waiting },
        () => true,
      );
      const stale = yield* h.send(
        { kind: "thread.refreshed", sequence: 11, location: "active", thread: v2ThreadShell },
        () => true,
      );
      expect(stale.snapshotSequence).toBe(10);
      expect(stale.threads).toEqual([waiting]);
      const replay = yield* h.send(
        kind === "removed"
          ? {
              kind: "thread.removed",
              sequence: 11,
              location: "active",
              threadId: waiting.id,
            }
          : {
              kind: "thread.updated",
              sequence: 11,
              location: kind === "archived" ? "archive" : "active",
              thread: v2ThreadShell,
            },
        (snapshot) => snapshot.snapshotSequence === 11,
      );
      expect(replay.threads).toEqual([waiting]);
      expect((yield* SubscriptionRef.get(h.state)).removedAt.has(waiting.id)).toBe(false);
      const removed = yield* h.send(
        { kind: "thread.removed", sequence: 12, location: "active", threadId: waiting.id },
        () => true,
      );
      expect(removed.threads).toEqual([]);
      expect((yield* SubscriptionRef.get(h.state)).removedAt.get(waiting.id)).toBe(12);
      const suppressed = yield* h.send(
        { kind: "thread.refreshed", sequence: 12, location: "active", thread: waiting },
        () => true,
      );
      expect(suppressed.threads).toEqual([]);
    }),
);

it.effect.each(["snapshot", "new producer"] as const)(
  "resets refresh and removal fences with an authoritative %s",
  (reset) =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(() => Effect.void, { shellThreadRefresh: true });
      yield* Queue.take(h.subscribeInputs);
      yield* h.send(
        { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 10 } },
        () => true,
      );
      yield* h.send(
        {
          kind: "thread.refreshed",
          sequence: 12,
          location: "active",
          thread: { ...v2ThreadShell, title: "Newer materialization" },
        },
        () => true,
      );
      const otherId = ThreadId.make("removed-in-old-generation");
      yield* h.send(
        { kind: "thread.removed", sequence: 11, location: "active", threadId: otherId },
        () => true,
      );
      expect((yield* SubscriptionRef.get(h.state)).removedAt.get(otherId)).toBe(11);
      const generation = (yield* SubscriptionRef.get(h.state)).generation;
      if (reset === "new producer") {
        const currentSession = Option.getOrThrow(yield* SubscriptionRef.get(h.supervisor.session));
        // A producer from another server build cannot resume from the cached cursor, so it
        // reloads and its snapshot is the authoritative one the fences must reset under.
        yield* SubscriptionRef.set(
          h.supervisor.session,
          Option.some({
            ...currentSession,
            initialConfig: currentSession.initialConfig.pipe(
              Effect.map((config) => ({
                ...config,
                environment: { ...config.environment, serverVersion: "1.0.1" },
              })),
            ),
          }),
        );
        expect(yield* Queue.take(h.subscribeInputs)).not.toHaveProperty("afterSequence");
      }
      const authoritative = yield* h.send(
        { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 } },
        () => true,
      );
      expect(authoritative.threads[0]?.title).toBe(v2ThreadShell.title);
      expect((yield* SubscriptionRef.get(h.state)).generation).toBeGreaterThan(generation);
      expect((yield* SubscriptionRef.get(h.state)).removedAt.size).toBe(0);
      const refreshed = yield* h.send(
        {
          kind: "thread.refreshed",
          sequence: 6,
          location: "active",
          thread: { ...v2ThreadShell, title: "New generation refresh" },
        },
        () => true,
      );
      expect(refreshed.snapshotSequence).toBe(5);
      expect(refreshed.threads[0]?.title).toBe("New generation refresh");
      const restored = yield* h.send(
        {
          kind: "thread.refreshed",
          sequence: 6,
          location: "active",
          thread: { ...v2ThreadShell, id: otherId },
        },
        () => true,
      );
      expect(restored.threads.some((thread) => thread.id === otherId)).toBe(true);
    }),
);

it.effect("retains ahead-of-replay fences across enrichment and same-session resume", () =>
  Effect.gen(function* () {
    const h = yield* makePersistenceHarness(() => Effect.void, { shellThreadRefresh: true });
    yield* Queue.take(h.subscribeInputs);
    yield* h.send(
      { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 10 } },
      () => true,
    );
    const waiting = { ...v2ThreadShell, title: "Current waiting state" };
    yield* h.send(
      { kind: "thread.refreshed", sequence: 12, location: "active", thread: waiting },
      () => true,
    );
    yield* h.send(
      { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT, resolvedRepositoryIdentityRoots: [] },
      () => true,
    );
    yield* Queue.offer(h.wakeups, "application-active");
    expect(yield* Queue.take(h.subscribeInputs)).toMatchObject({ afterSequence: 10 });
    const replay = yield* h.send(
      { kind: "thread.updated", sequence: 11, location: "active", thread: v2ThreadShell },
      () => true,
    );
    expect(replay.snapshotSequence).toBe(11);
    expect(replay.threads).toEqual([waiting]);
    const caughtUp = yield* h.send(
      { kind: "thread.updated", sequence: 12, location: "active", thread: v2ThreadShell },
      () => true,
    );
    expect(caughtUp.snapshotSequence).toBe(12);
    expect(caughtUp.threads).toEqual([waiting]);
    const newer = yield* h.send(
      { kind: "thread.updated", sequence: 13, location: "active", thread: v2ThreadShell },
      () => true,
    );
    expect(newer.threads).toEqual([v2ThreadShell]);
  }),
);
