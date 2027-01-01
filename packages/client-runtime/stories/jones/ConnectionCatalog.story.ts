import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionCatalogEntry } from "../../src/connection/catalog.ts";
import { orchestrationProtocolCompatibilityError } from "../../src/connection/compatibility.ts";
import { RelayConnectionTarget } from "../../src/connection/model.ts";
import { EnvironmentSupervisor } from "../../src/connection/supervisor.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import {
  connectionCompatibilityRouteBinding,
  type StoredConnectionCompatibilityHint,
} from "../../src/platform/storageDocument.ts";
import type { InMemoryStorage } from "../../testkit/FakePlatform.ts";
import {
  attachJonesCatalogStorage,
  makeJonesCatalogStorage,
  type JonesCatalogStorage,
} from "../../testkit/jones/catalogStorage.ts";
import { doStep, expectStep } from "../../testkit/story/Actors.ts";
import type { ClientStoryState, HostRef, StoryStep } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";

const relayHost = (id: string): HostRef =>
  Story.Host.define(id, {
    label: "Jones Catalog Box",
    httpBaseUrl: `https://${id}.example.test`,
    dpopEnabled: true,
  });

const relayTarget = (ref: HostRef) =>
  new RelayConnectionTarget({ environmentId: ref.environmentId, label: "Jones Catalog Box" });

const relayHint = (ref: HostRef): StoredConnectionCompatibilityHint => ({
  environmentId: ref.environmentId,
  routeBinding: connectionCompatibilityRouteBinding([
    { target: relayTarget(ref), profile: Option.none() },
  ])!,
  kind: "outdated-update",
});

const persistenceFailure = (operation: Persistence.ConnectionPersistenceError["operation"]) =>
  new Persistence.ConnectionPersistenceError({
    operation,
    message: `Synthetic ${operation} failure`,
  });

const seed =
  (
    catalog: JonesCatalogStorage,
    saved: ReadonlyArray<HostRef>,
    options?: { readonly off?: boolean },
  ) =>
  (storage: InMemoryStorage) => {
    for (const ref of saved) {
      storage.targetsByEnv.set(ref.environmentId, [relayTarget(ref)]);
      if (options?.off === true) storage.disabledEnvs.add(ref.environmentId);
    }
    attachJonesCatalogStorage(storage, catalog);
  };

const updateDescriptor = (
  state: ClientStoryState,
  ref: HostRef,
  compatible: boolean,
): ExecutionEnvironmentDescriptor => {
  const descriptor = state.host(ref).descriptor;
  return {
    ...descriptor,
    orchestrationProtocolVersion: compatible ? ORCHESTRATION_PROTOCOL_VERSION : 0,
    capabilities: { ...descriptor.capabilities, serverSelfUpdate: "boot-service" },
  };
};

const entryOf = (state: ClientStoryState, ref: HostRef) =>
  SubscriptionRef.get(state.registry().entries).pipe(
    Effect.map((entries) => entries.get(ref.environmentId)),
  );

const captured = new WeakMap<ClientStoryState, Map<string, ConnectionCatalogEntry>>();
const capture = (ref: HostRef, as: string): StoryStep =>
  doStep(`capture catalog entry '${as}'`, (state) =>
    Effect.gen(function* () {
      const entry = yield* entryOf(state, ref);
      if (entry === undefined) throw new Error(`No entry for ${ref.environmentId}`);
      const map = captured.get(state) ?? new Map<string, ConnectionCatalogEntry>();
      map.set(as, entry);
      captured.set(state, map);
    }),
  );
const capturedEntry = (state: ClientStoryState, as: string) => {
  const entry = captured.get(state)?.get(as);
  if (entry === undefined) throw new Error(`No captured entry '${as}'`);
  return entry;
};

const recordUpdate = (
  ref: HostRef,
  options: { readonly from: string; readonly compatible: boolean; readonly accepted: boolean },
): StoryStep =>
  doStep(`record ${options.compatible ? "compatible" : "outdated"} update check`, (state) =>
    Effect.gen(function* () {
      const accepted = yield* state
        .registry()
        .recordUpdateCompatibility(
          capturedEntry(state, options.from),
          updateDescriptor(state, ref, options.compatible),
        );
      expect(accepted).toBe(options.accepted);
    }),
  );

const expectEntry = (
  ref: HostRef,
  expected: {
    readonly enabled?: boolean;
    readonly hinted?: boolean;
    readonly blocked?: boolean;
    readonly sameAs?: string;
  },
): StoryStep =>
  expectStep(`catalog entry for ${ref.environmentId}`, (state) =>
    Effect.gen(function* () {
      const entry = yield* entryOf(state, ref);
      expect(entry).toBeDefined();
      if (entry === undefined) return;
      if (expected.enabled !== undefined) expect(entry.enabled).toBe(expected.enabled);
      if (expected.hinted === true) {
        expect(entry.compatibilityHint).toEqual({
          routeBinding: relayHint(ref).routeBinding,
          kind: "outdated-update",
        });
      }
      if (expected.hinted === false) expect(entry.compatibilityHint).toBeUndefined();
      if (expected.blocked === true) {
        expect(entry.serverUpdateRequired).toBe(true);
        expect(entry.unsupportedReason).toBeDefined();
      }
      if (expected.blocked === false) {
        expect(entry.serverUpdateRequired).toBeUndefined();
        expect(entry.unsupportedReason).toBeUndefined();
      }
      if (expected.sameAs !== undefined) expect(entry).toBe(capturedEntry(state, expected.sameAs));
    }),
  );

const expectSaved = (
  catalog: JonesCatalogStorage,
  ref: HostRef,
  expected: {
    readonly hinted?: boolean;
    readonly off?: boolean;
    readonly hintWrites?: number;
    readonly sockets?: number;
  },
): StoryStep =>
  expectStep(`saved catalog for ${ref.environmentId}`, (state) => {
    if (expected.hinted !== undefined) {
      expect(catalog.hints).toEqual(expected.hinted ? [relayHint(ref)] : []);
    }
    if (expected.off !== undefined) {
      expect(state.storage.disabledEnvs.has(ref.environmentId)).toBe(expected.off);
    }
    if (expected.hintWrites !== undefined) expect(catalog.hintWrites).toBe(expected.hintWrites);
    if (expected.sockets !== undefined) {
      expect(state.host(ref).sockets).toHaveLength(expected.sockets);
    }
  });

const configure = (label: string, fn: () => void): StoryStep => doStep(label, fn);

describe("Spec: Jones update compatibility hints keep a saved Off choice", () => {
  it.effect(
    "reload restores only a route-bound historical hint and never connects a saved Off host",
    () => {
      const box = relayHost("env-jones-hint-reload");
      const catalog = makeJonesCatalogStorage([relayHint(box)]);
      return Story.make({
        name: "jones-hint-reload",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
        seedStorage: seed(catalog, [box], { off: true }),
      })(
        Story.Relay.linkHost(box),
        Story.settle(12),
        expectEntry(box, { enabled: false, hinted: true, blocked: false }),
        Story.Client.awaitPhase(box, "available"),
        expectSaved(catalog, box, { sockets: 0 }),
        capture(box, "reloaded"),
        recordUpdate(box, { from: "reloaded", compatible: true, accepted: true }),
        expectEntry(box, { enabled: false, hinted: false }),
        expectSaved(catalog, box, { hinted: false, off: true, sockets: 0 }),
      );
    },
  );

  it.effect.each([
    {
      name: "mismatched",
      hint: (ref: HostRef) => ({ ...relayHint(ref), routeBinding: "different" }),
    },
    { name: "malformed", hint: (ref: HostRef) => ({ ...relayHint(ref), routeBinding: "" }) },
  ])(
    "ignores a $name hint, and fresh outdated evidence records one without connecting",
    ({ name, hint }) => {
      const box = relayHost(`env-jones-hint-${name}`);
      const catalog = makeJonesCatalogStorage([hint(box)]);
      return Story.make({
        name: `jones-hint-${name}`,
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
        seedStorage: seed(catalog, [box], { off: true }),
      })(
        Story.Relay.linkHost(box),
        Story.settle(12),
        expectEntry(box, { enabled: false, hinted: false, blocked: false }),
        capture(box, "loaded"),
        recordUpdate(box, { from: "loaded", compatible: false, accepted: true }),
        expectEntry(box, { enabled: false }),
        expectSaved(catalog, box, { hinted: true, off: true, sockets: 0 }),
      );
    },
  );

  it.effect(
    "a failed optional hint read does not prevent loading or connecting saved entries",
    () => {
      const box = relayHost("env-jones-hint-read-failure");
      const catalog = makeJonesCatalogStorage();
      catalog.hintRead = Effect.fail(persistenceFailure("list-compatibility-hints"));
      return Story.make({
        name: "jones-hint-read-failure",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
        seedStorage: seed(catalog, [box]),
      })(
        Story.Relay.linkHost(box),
        Story.Client.retryNow(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        expectEntry(box, { enabled: true, hinted: false }),
      );
    },
  );

  it.effect(
    "publishes fresh incompatibility and disconnects before a failing hint write settles",
    () => {
      const box = relayHost("env-jones-hint-write-failure");
      const catalog = makeJonesCatalogStorage();
      let writing: Deferred.Deferred<void> | undefined;
      let release: Deferred.Deferred<void> | undefined;
      let update: Fiber.Fiber<boolean, Persistence.ConnectionPersistenceError> | undefined;
      return Story.make({
        name: "jones-hint-write-failure",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
        seedStorage: seed(catalog, []),
      })(
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        capture(box, "connected"),
        doStep("hold the next hint write, then fail it", () =>
          Effect.gen(function* () {
            const held = yield* Deferred.make<void>();
            const released = yield* Deferred.make<void>();
            writing = held;
            release = released;
            catalog.beforeHintWrite = () =>
              Deferred.succeed(held, undefined).pipe(
                Effect.andThen(Deferred.await(released)),
                Effect.andThen(Effect.fail(persistenceFailure("set-compatibility-hint"))),
              );
          }),
        ),
        doStep("start the outdated update check", (state) =>
          Effect.gen(function* () {
            update = yield* state
              .registry()
              .recordUpdateCompatibility(
                capturedEntry(state, "connected"),
                updateDescriptor(state, box, false),
              )
              .pipe(Effect.forkScoped);
            // Release a held write before the story scope interrupts the uninterruptible update.
            yield* Effect.addFinalizer(() => Deferred.succeed(release!, undefined));
            yield* Deferred.await(writing!);
          }),
        ),
        // Compatibility pauses transport; it does not overwrite the saved On choice.
        expectEntry(box, { enabled: true, blocked: true }),
        expectSaved(catalog, box, { off: false }),
        // The registry stays busy until the write settles, so read the socket, not its state.
        expectStep("the live socket closes while the hint write is held", (state) =>
          Effect.gen(function* () {
            const sockets = state.host(box).sockets;
            const closed = () =>
              sockets.length > 0 && sockets.every((socket) => socket.readyState === 3);
            for (let turn = 0; turn < 200 && !closed(); turn++) yield* Effect.yieldNow;
            expect(closed()).toBe(true);
          }),
        ),
        doStep("fail the held hint write", () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(release!, undefined);
            expect(yield* Fiber.join(update!)).toBe(true);
            catalog.beforeHintWrite = undefined;
          }),
        ),
        expectSaved(catalog, box, { hinted: false }),
        capture(box, "blocked"),
        recordUpdate(box, { from: "blocked", compatible: true, accepted: true }),
        expectEntry(box, { enabled: true, blocked: false, hinted: false }),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        expectSaved(catalog, box, { off: false }),
      );
    },
  );

  it.effect.each([
    { name: "outdated save", compatible: false, saved: [] as const },
    { name: "compatible clear", compatible: true, saved: ["hint"] as const },
  ])(
    "a fresh unchanged check retries a failed $name without republishing live state",
    ({ name, compatible, saved }) => {
      const box = relayHost(`env-jones-hint-retry-${compatible}`);
      const catalog = makeJonesCatalogStorage(saved.length === 0 ? [] : [relayHint(box)]);
      catalog.beforeHintWrite = () => Effect.fail(persistenceFailure("set-compatibility-hint"));
      return Story.make({
        name: `jones-hint-retry-${name}`,
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
        seedStorage: seed(catalog, [box], { off: true }),
      })(
        Story.Relay.linkHost(box),
        Story.settle(12),
        capture(box, "loaded"),
        recordUpdate(box, { from: "loaded", compatible, accepted: true }),
        expectEntry(box, {
          enabled: false,
          blocked: !compatible,
          ...(compatible && { hinted: false }),
        }),
        expectSaved(catalog, box, { hinted: compatible, hintWrites: 1 }),
        capture(box, "published"),
        configure("let hint writes succeed", () => {
          catalog.beforeHintWrite = undefined;
        }),
        doStep("re-apply the same live compatibility without a fresh check", (state) =>
          state
            .registry()
            .setCompatibility(
              box.environmentId,
              compatible
                ? null
                : orchestrationProtocolCompatibilityError(updateDescriptor(state, box, false)),
            ),
        ),
        expectSaved(catalog, box, { hintWrites: 1 }),
        expectEntry(box, { sameAs: "published" }),
        recordUpdate(box, { from: "published", compatible, accepted: true }),
        expectSaved(catalog, box, { hinted: !compatible, hintWrites: 2, off: true, sockets: 0 }),
        expectEntry(box, { sameAs: "published" }),
      );
    },
  );

  it.effect("continues to report an authoritative Off persistence failure", () => {
    const box = relayHost("env-jones-off-failure");
    const catalog = makeJonesCatalogStorage();
    const failure = persistenceFailure("set-connection-enabled");
    catalog.beforeSetEnabled = () => Effect.fail(failure);
    return Story.make({
      name: "jones-off-failure",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
      seedStorage: seed(catalog, [box]),
    })(
      Story.Relay.linkHost(box),
      Story.settle(12),
      capture(box, "loaded"),
      doStep("turn the environment Off", (state) =>
        Effect.gen(function* () {
          const error = yield* state
            .registry()
            .setEnabled(box.environmentId, false)
            .pipe(Effect.flip);
          expect(error).toBe(failure);
        }),
      ),
      expectEntry(box, { sameAs: "loaded" }),
      expectSaved(catalog, box, { hinted: false }),
      // A compatibility observation is not an authoritative Off request.
      recordUpdate(box, { from: "loaded", compatible: false, accepted: true }),
      expectEntry(box, { enabled: true, blocked: true }),
      expectSaved(catalog, box, { hinted: true, off: false }),
    );
  });

  it.effect(
    "fresh update completion cannot annotate an identical removed and re-added registration",
    () => {
      const box = relayHost("env-jones-hint-readded");
      const catalog = makeJonesCatalogStorage();
      return Story.make({
        name: "jones-hint-readded",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
        seedStorage: seed(catalog, [box], { off: true }),
      })(
        Story.Relay.linkHost(box),
        Story.settle(12),
        capture(box, "before-removal"),
        Story.Client.remove(box),
        Story.Client.registerRelay(box),
        Story.Client.setEnabled(box, false),
        recordUpdate(box, { from: "before-removal", compatible: false, accepted: false }),
        expectSaved(catalog, box, { hinted: false }),
        expectEntry(box, { hinted: false }),
      );
    },
  );

  it.effect("removal waits for an admitted hint write then removes its result", () => {
    const box = relayHost("env-jones-hint-removal");
    const catalog = makeJonesCatalogStorage();
    let release: Deferred.Deferred<void> | undefined;
    let write: Fiber.Fiber<boolean, Persistence.ConnectionPersistenceError> | undefined;
    let removal: Fiber.Fiber<void> | undefined;
    return Story.make({
      name: "jones-hint-removal",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
      seedStorage: seed(catalog, [box], { off: true }),
    })(
      Story.Relay.linkHost(box),
      Story.settle(12),
      capture(box, "loaded"),
      doStep("admit a held hint write, then start removal", (state) =>
        Effect.gen(function* () {
          const writing = yield* Deferred.make<void>();
          const released = yield* Deferred.make<void>();
          release = released;
          catalog.beforeHintWrite = () =>
            Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(released)));
          write = yield* state
            .registry()
            .recordUpdateCompatibility(
              capturedEntry(state, "loaded"),
              updateDescriptor(state, box, false),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(writing);
          removal = yield* state
            .registry()
            .remove(box.environmentId)
            .pipe(Effect.orDie, Effect.forkScoped);
        }),
      ),
      Story.settle(12),
      expectStep("removal waits for the admitted write", () => {
        expect(removal!.pollUnsafe()).toBeUndefined();
      }),
      doStep("release the hint write", () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(release!, undefined);
          expect(yield* Fiber.join(write!)).toBe(true);
          yield* Fiber.join(removal!);
        }),
      ),
      expectSaved(catalog, box, { hinted: false }),
      expectStep("the environment is gone", (state) =>
        Effect.gen(function* () {
          expect(yield* entryOf(state, box)).toBeUndefined();
        }),
      ),
    );
  });
});

it.effect(
  "keeps live RPC responsive during a route save and honors a queued reorder on restart",
  () => {
    const first = "https://first.example.test";
    const second = "https://second.example.test";
    const box = Story.Host.define("env-route-save", {
      label: "Route save",
      httpBaseUrl: first,
      aliasOrigins: [second],
    });
    const catalog = makeJonesCatalogStorage();
    const saving = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    return Story.make({
      name: "jones-delayed-route-save",
      hosts: [box],
      connection: { routeOrder: "saved" },
      seedStorage: seed(catalog, []),
    })(
      Story.Client.registerBearer(box, { connectionId: "first" }),
      Story.Client.awaitConnected(box),
      doStep("hold the next route save", (state) =>
        Effect.gen(function* () {
          yield* state.storage.awaitLastConnectedRoute(box.environmentId, "first");
          catalog.beforeRouteSave = () =>
            Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release)));
        }),
      ),
      Story.Client.registerBearer(box, { connectionId: "second", httpBaseUrl: second }),
      Story.Client.awaitConnected(box),
      doStep("probe while storage is held, then reorder before releasing it", (state) =>
        Effect.gen(function* () {
          yield* Deferred.await(saving);
          expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toBe(second);
          const reorder = yield* state
            .registry()
            .reorderRoutes(box.environmentId, ["first", "second"])
            .pipe(Effect.forkScoped);
          yield* state.registry().run(
            box.environmentId,
            Effect.gen(function* () {
              const supervisor = yield* EnvironmentSupervisor;
              const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
              yield* session.probe;
            }),
          );
          expect(reorder.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(reorder);
        }),
      ),
      Story.Client.awaitConnected(box),
      expectStep("the new order wins in storage", (state) =>
        state.storage.awaitLastConnectedRoute(box.environmentId, "first"),
      ),
      Story.Client.restart(),
      Story.Client.awaitConnected(box),
      expectStep("restart uses the first route", (state) =>
        Effect.gen(function* () {
          expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toBe(first);
        }),
      ),
    );
  },
);

describe("Spec: Jones saved environment order", () => {
  const boxes = [
    relayHost("env-jones-order-a"),
    relayHost("env-jones-order-b"),
    relayHost("env-jones-order-c"),
  ];
  const [first, second, third] = boxes as [HostRef, HostRef, HostRef];

  const expectOrder = (label: string, order: ReadonlyArray<HostRef>): StoryStep =>
    expectStep(label, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        expect([...entries.keys()]).toEqual(order.map((ref) => ref.environmentId));
      }),
    );

  it.effect("publishes the saved environment order without replacing entries", () => {
    const catalog = makeJonesCatalogStorage();
    return Story.make({
      name: "jones-environment-order",
      initialCloudAccount: { accountId: "account-1" },
      hosts: boxes,
      seedStorage: seed(catalog, boxes, { off: true }),
    })(
      Story.settle(12),
      expectOrder("saved order on load", [first, second, third]),
      capture(first, "first"),
      doStep("move the third environment first", (state) =>
        state.registry().reorderEnvironments([third.environmentId]),
      ),
      expectOrder("published order", [third, first, second]),
      expectStep("saved order", (state) => {
        expect([...state.storage.targetsByEnv.keys()]).toEqual(
          [third, first, second].map((ref) => ref.environmentId),
        );
      }),
      expectEntry(first, { sameAs: "first" }),
    );
  });

  it.effect("keeps the live environment order if persisting the reorder fails", () => {
    const catalog = makeJonesCatalogStorage();
    const failure = persistenceFailure("reorder-environments");
    catalog.beforeReorder = () => Effect.fail(failure);
    return Story.make({
      name: "jones-environment-order-failure",
      initialCloudAccount: { accountId: "account-1" },
      hosts: boxes,
      seedStorage: seed(catalog, boxes, { off: true }),
    })(
      Story.settle(12),
      doStep("try to move the third environment first", (state) =>
        Effect.gen(function* () {
          const before = yield* SubscriptionRef.get(state.registry().entries);
          const error = yield* state
            .registry()
            .reorderEnvironments([third.environmentId])
            .pipe(Effect.flip);
          expect(error).toBe(failure);
          expect(yield* SubscriptionRef.get(state.registry().entries)).toBe(before);
        }),
      ),
      expectOrder("live order is unchanged", [first, second, third]),
    );
  });
});
