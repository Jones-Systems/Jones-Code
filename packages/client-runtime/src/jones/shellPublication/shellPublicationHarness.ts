import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
} from "../../connection/model.ts";
import type { ConnectionCatalogEntry } from "../../connection/catalog.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as Persistence from "../../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import type { RpcSession } from "../../rpc/session.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStore,
} from "../../platform/threadTriageOutboxStore.ts";
import * as EnvironmentShells from "../../state/environmentShells.ts";
import * as EnvironmentThreads from "../../state/environmentThreads.ts";
import { createEnvironmentShellAtoms } from "../../state/shell.ts";
import * as ThreadCommandQueue from "../../state/threadCommandQueue.ts";
import { createEnvironmentSnapshotAtom } from "../../state/snapshots.ts";
import { createOptimisticThreadLifecycle } from "../../state/threadLifecycle.ts";
import * as ShellSnapshotLoader from "../../state/shellSnapshotHttp.ts";
import { createEnvironmentThreadShellAtoms } from "../../state/threadShell.ts";
import { v2ShellSnapshot, v2ThreadShell } from "../../state/orchestrationV2TestFixtures.ts";
import { initialThreadFamilyAtom, liveShellStateAtom } from "../threadShellTestInputs.ts";

export const makeShellPublicationHarness = Effect.fn("TestShellPublication.make")(
  function* (options: {
    readonly count: number;
    readonly environmentCount?: number;
    readonly instrument?: boolean;
    readonly initialAvailable?: boolean;
  }) {
    const ids = Array.from({ length: options.environmentCount ?? 1 }, (_, i) =>
      EnvironmentId.make(`shell-publication-${i}`),
    );
    const environments = new Map<
      EnvironmentId,
      {
        events: Queue.Queue<OrchestrationV2ShellStreamItem, unknown>;
        opened: Deferred.Deferred<void>;
        closed: Deferred.Deferred<void>;
        closedEvents: Queue.Queue<void>;
        target: PrimaryConnectionTarget;
        supervisor: ReturnType<typeof EnvironmentSupervisor.EnvironmentSupervisor.of>;
        snapshot: OrchestrationV2ShellSnapshot;
        httpSnapshot: Option.Option<OrchestrationV2ShellSnapshot>;
      }
    >();
    for (const [index, id] of ids.entries()) {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem, unknown>();
      const opened = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const closedEvents = yield* Queue.unbounded<void>();
      const target = new PrimaryConnectionTarget({
        environmentId: id,
        label: `Synthetic ${index}`,
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
      });
      const prepared: PreparedConnection = {
        target,
        environmentId: id,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: target.wsBaseUrl,
        httpAuthorization: null,
      };
      const session: RpcSession = {
        client: {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* Effect.acquireRelease(Deferred.succeed(opened, undefined), () =>
                  Deferred.succeed(closed, undefined).pipe(
                    Effect.andThen(Queue.offer(closedEvents, undefined)),
                  ),
                );
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient,
        initialConfig: Effect.sync(() => {
          return {
            shellResumeCompletionMarker: true,
            environment: { serverVersion: "1.0.0" },
          } as never;
        }),
        subscribeServerConfig: () => Stream.empty,
        socketOpened: Effect.void,
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(prepared),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const snapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 1,
        threads: Array.from({ length: options.count }, (_, i) => ({
          ...v2ThreadShell,
          id: ThreadId.make(`thread-${index}-${i}`),
          title: `Thread ${index}-${i}`,
        })),
      };
      environments.set(id, {
        events,
        opened,
        closed,
        closedEvents,
        target,
        supervisor,
        snapshot,
        httpSnapshot: Option.none(),
      });
      if (options.initialAvailable)
        yield* Queue.offerAll(events, [{ kind: "snapshot", snapshot }, { kind: "synchronized" }]);
    }
    const env = environments.get(ids[0]!)!;
    const cache = Persistence.EnvironmentCacheStore.of({
      loadShell: Effect.fn("Fixture.loadShell")(() => Effect.succeedNone),
      saveShell: Effect.fn("Fixture.saveShell")(() => Effect.void),
      loadThread: Effect.fn("Fixture.loadThread")(() => Effect.succeedNone),
      saveThread: Effect.fn("Fixture.saveThread")(() => Effect.void),
      saveThreadIfNewer: Effect.fn("Fixture.saveThreadIfNewer")(() => Effect.succeed(false)),
      removeThread: Effect.fn("Fixture.removeThread")(() => Effect.void),
      loadServerConfig: Effect.fn("Fixture.loadServerConfig")(() => Effect.succeedNone),
      saveServerConfig: Effect.fn("Fixture.saveServerConfig")(() => Effect.void),
      loadVcsRefs: Effect.fn("Fixture.loadVcsRefs")(() => Effect.succeedNone),
      saveVcsRefs: Effect.fn("Fixture.saveVcsRefs")(() => Effect.void),
      removeVcsRefs: Effect.fn("Fixture.removeVcsRefs")(() => Effect.void),
      clearVcsRefs: Effect.fn("Fixture.clearVcsRefs")(() => Effect.void),
      clear: Effect.fn("Fixture.clear")(() => Effect.void),
    });
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
        new Map(),
      ),
      networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
      relayGeneration: Effect.succeed(0),
      unlisted: Effect.succeed([]),
      dropUnlisted: Effect.fn("Fixture.dropUnlisted")(() => Effect.die("Unexpected removal")),
      start: Effect.void,
      register: Effect.fn("Fixture.register")(() => Effect.die("Unexpected registration")),
      assertKnownAddress: Effect.fn("Fixture.assertKnownAddress")(() =>
        Effect.die("Unexpected address assertion"),
      ),
      reconcilePlatform: Effect.fn("Fixture.reconcilePlatform")(() =>
        Effect.die("Unexpected reconciliation"),
      ),
      remove: Effect.fn("Fixture.remove")(() => Effect.die("Unexpected removal")),
      removeRoute: Effect.fn("Fixture.removeRoute")(() => Effect.die("Unexpected removal")),
      reorderRoutes: Effect.fn("Fixture.reorderRoutes")(() => Effect.die("Unexpected reorder")),
      reorderEnvironments: Effect.fn("Fixture.reorderEnvironments")(() =>
        Effect.die("Unexpected environment reorder"),
      ),
      removeRelayEnvironments: Effect.fn("Fixture.removeRelayEnvironments")(() =>
        Effect.die("Unexpected removal"),
      ),
      retryNow: Effect.fn("Fixture.retryNow")(() => Effect.void),
      setEnabled: Effect.fn("Fixture.setEnabled")(() => Effect.die("Unexpected toggle")),
      setPinned: Effect.fn("Fixture.setPinned")(() => Effect.die("Unexpected environment pin")),
      followServerLabel: Effect.fn("Fixture.followServerLabel")(() =>
        Effect.die("Unexpected label update"),
      ),
      setCompatibility: Effect.fn("Fixture.setCompatibility")(() =>
        Effect.die("Unexpected compatibility"),
      ),
      recordUpdateCompatibility: Effect.fn("Fixture.recordUpdateCompatibility")(() =>
        Effect.die("Unexpected compatibility"),
      ),
      state: Effect.fn("Fixture.state")((id) =>
        SubscriptionRef.get(environments.get(id)!.supervisor.state),
      ),
      stateChanges: (id) => SubscriptionRef.changes(environments.get(id)!.supervisor.state),
      run: Effect.fn("Fixture.run")((id, effect) =>
        Effect.provideService(
          effect,
          EnvironmentSupervisor.EnvironmentSupervisor,
          environments.get(id)!.supervisor,
        ),
      ),
      runStream: (id, stream) =>
        Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          environments.get(id)!.supervisor,
        ),
      followStream: (id, stream) =>
        Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          environments.get(id)!.supervisor,
        ),
    });
    let storedTriages: string | null = null;
    const runtime = Atom.runtime(
      ThreadCommandQueue.layer.pipe(
        Layer.provideMerge(EnvironmentShells.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cache),
            Layer.succeed(
              ShellSnapshotLoader.ShellSnapshotLoader,
              ShellSnapshotLoader.ShellSnapshotLoader.of({
                load: Effect.fn("Fixture.load")((prepared) =>
                  Effect.sync(() => environments.get(prepared.environmentId)!.httpSnapshot),
                ),
              }),
            ),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size)),
            ),
            Layer.succeed(
              EnvironmentThreads.EnvironmentThreads,
              EnvironmentThreads.EnvironmentThreads.of({
                changes: () => Stream.never,
                loadEarlier: Effect.fn("EnvironmentThreads.EnvironmentThreads.loadEarlier")(() =>
                  Effect.die("unused"),
                ),
                reconcilePendingWork: Effect.fn(
                  "EnvironmentThreads.EnvironmentThreads.reconcilePendingWork",
                )(() => Effect.void),
                saveLatestPage: Effect.fn("EnvironmentThreads.EnvironmentThreads.saveLatestPage")(
                  () => Effect.void,
                ),
                forget: Effect.fn("EnvironmentThreads.EnvironmentThreads.forget")(
                  () => Effect.void,
                ),
              }),
            ),
            Layer.succeed(
              ThreadTriageOutboxStore,
              makeThreadTriageOutboxStore((next) =>
                Effect.sync(() => {
                  storedTriages = next(storedTriages) ?? storedTriages;
                }),
              ),
            ),
          ),
        ),
      ),
    );
    const shell = createEnvironmentShellAtoms(runtime);
    const stateAtom = shell.stateAtom;
    const snapshots = createEnvironmentSnapshotAtom(stateAtom);
    const lifecycle = createOptimisticThreadLifecycle(runtime, snapshots);
    const catalog = Atom.make({
      isReady: true,
      entries: new Map(
        ids.map((id) => [
          id,
          { target: environments.get(id)!.target, enabled: true, profile: Option.none() },
        ]),
      ),
    });
    const threads = createEnvironmentThreadShellAtoms({
      shellStateAtom: liveShellStateAtom,
      threadFamilyAtom: initialThreadFamilyAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
      threadGroupsEnabledAtom: () => Atom.make(false),
      catalogValueAtom: catalog,
      connectionPhaseAtom: Atom.family((_id: EnvironmentId) => Atom.make(undefined)),
      snapshotAtom: lifecycle.snapshotAtom,
    });
    const metrics = {
      evaluations: 0,
      memberReads: 0,
      trackedReads: 0,
      emissions: 0,
      publications: 0,
    };
    const startOptimisticRenames = Effect.fn("Fixture.startOptimisticRenames")(function* (
      environmentId: EnvironmentId,
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      const replies = yield* Effect.forEach(threadIds, () =>
        Deferred.make<{ sequence: number }, string>(),
      );
      const replyByThread = new Map(threadIds.map((id, index) => [id, replies[index]!]));
      const command = lifecycle.wrap(
        {
          label: "synthetic rename",
          run: (
            _registry,
            { input }: { readonly input: { readonly threadId: ThreadId; readonly title: string } },
          ) => Deferred.await(replyByThread.get(input.threadId)!),
        },
        (input) => (thread) => ({ ...thread, title: input.title }),
      );
      const pending = yield* Effect.forEach(threadIds, (threadId, index) =>
        command
          .run(registry, { environmentId, input: { threadId, title: `Optimistic ${index}` } })
          .pipe(Effect.forkScoped({ startImmediately: true })),
      );
      return { pending, replies };
    });
    if (options.instrument) {
      const read = threads.quietThreadShellsAtom.read;
      Object.defineProperty(threads.quietThreadShellsAtom, "read", {
        value: (get: Atom.AtomContext) => {
          metrics.evaluations++;
          return read(
            new Proxy(get, {
              apply(target, thisArg, args) {
                metrics.trackedReads++;
                const candidate = args[0];
                if (
                  Atom.isAtom(candidate) &&
                  candidate.label?.[0].startsWith("environment-quiet-thread-shell:")
                )
                  metrics.memberReads++;
                return Reflect.apply(target, thisArg, args);
              },
            }),
          );
        },
      });
    }
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (value) => Effect.sync(() => value.dispose()),
    );
    const ref = { environmentId: ids[0]!, threadId: env.snapshot.threads[0]!.id };
    const disposers = [
      registry.mount(threads.quietThreadShellsAtom),
      registry.subscribe(threads.quietThreadShellsAtom, () => metrics.emissions++),
      registry.subscribe(threads.quietThreadShellsAtom, () => {}),
      registry.subscribe(threads.quietThreadShellsAtom, () => {}),
      registry.mount(threads.threadShellsAtom),
      registry.mount(threads.delegatedUnderParentAtom),
      registry.mount(threads.threadShellAtom(ref)),
      registry.mount(threads.quietThreadShellAtom(ref)),
      registry.mount(threads.childThreadInputsAtom(ref)),
      ...ids.flatMap((id) => [
        registry.subscribe(stateAtom(id), () => metrics.publications++),
        registry.mount(shell.statusAtom(id)),
        registry.mount(shell.hasSnapshotAtom(id)),
      ]),
    ];
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (let i = disposers.length - 1; i >= 0; i--) disposers[i]!();
      }),
    );
    const publish = Effect.fn("TestShellPublication.publish")(function* (
      id: EnvironmentId,
      items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
      sequence: number,
    ) {
      const done = yield* Deferred.make<void>();
      const stop = registry.subscribe(stateAtom(id), (value) => {
        const state = value._tag === "Success" ? value.value : undefined;
        if (
          state !== undefined &&
          Option.isSome(state.snapshot) &&
          state.snapshot.value.snapshotSequence >= sequence
        )
          // Observe completion after the entire notification/batch stack drains.
          queueMicrotask(() => Deferred.doneUnsafe(done, Effect.void));
      });
      try {
        yield* Queue.offerAll(environments.get(id)!.events, items);
        yield* Deferred.await(done);
      } finally {
        stop();
      }
    });
    const replaceSession = Effect.fn("TestShellPublication.replaceSession")(function* (
      id: EnvironmentId,
      snapshot: OrchestrationV2ShellSnapshot,
    ) {
      const environment = environments.get(id)!;
      environment.httpSnapshot = Option.some(snapshot);
      const done = yield* Deferred.make<void>();
      const stop = registry.subscribe(stateAtom(id), (result) => {
        if (
          result._tag === "Success" &&
          Option.isSome(result.value.snapshot) &&
          result.value.snapshot.value.snapshotSequence >= snapshot.snapshotSequence
        )
          // Observe completion after the entire notification/batch stack drains.
          queueMicrotask(() => Deferred.doneUnsafe(done, Effect.void));
      });
      try {
        const session = Option.getOrThrow(
          yield* SubscriptionRef.get(environment.supervisor.session),
        );
        // A same-build reconnect resumes held rows from their cursor; a new server build
        // reloads the HTTP snapshot, which is the replacement this helper publishes.
        const config = yield* session.initialConfig;
        yield* SubscriptionRef.set(
          environment.supervisor.session,
          Option.some({
            ...session,
            initialConfig: Effect.succeed({
              ...config,
              environment: {
                ...config.environment,
                serverVersion: `1.0.${snapshot.snapshotSequence}`,
              },
            }),
          }),
        );
        yield* Deferred.await(done);
      } finally {
        stop();
      }
    });
    for (const id of ids) {
      yield* Deferred.await(environments.get(id)!.opened);
      if (options.initialAvailable) {
        // Await only the preloaded stream: a second offer would mask a lost cold publication.
        const ready = yield* Deferred.make<void>();
        const check = () => {
          const value = registry.get(stateAtom(id));
          if (
            value._tag === "Success" &&
            Option.isSome(value.value.snapshot) &&
            value.value.snapshot.value.snapshotSequence === 1 &&
            value.value.status === "live"
          )
            queueMicrotask(() => Deferred.doneUnsafe(ready, Effect.void));
        };
        const stop = registry.subscribe(stateAtom(id), check);
        try {
          check();
          yield* Deferred.await(ready);
        } finally {
          stop();
        }
      } else {
        yield* publish(
          id,
          [
            { kind: "snapshot", snapshot: environments.get(id)!.snapshot },
            { kind: "synchronized" },
          ],
          1,
        );
      }
    }
    return {
      registry,
      shell,
      stateAtom,
      snapshots,
      startOptimisticRenames,
      threads,
      catalog,
      ids,
      environments,
      ref,
      metrics,
      publish,
      replaceSession,
      resetMetrics: () => {
        metrics.evaluations =
          metrics.memberReads =
          metrics.trackedReads =
          metrics.emissions =
          metrics.publications =
            0;
      },
    };
  },
);
