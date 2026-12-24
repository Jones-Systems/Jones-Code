import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { publishInBatches } from "./batchedPublication.ts";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as RemoteEnvironmentAuthorization from "../../authorization/service.ts";
import { type PreparedConnection, RelayConnectionTarget } from "../../connection/model.ts";
import * as ManagedRelay from "../../relay/managedRelay.ts";
import * as RpcHttp from "../../rpc/http.ts";
import * as BoundedThreadSnapshotHttp from "../../state/boundedThreadSnapshotHttp.ts";
import * as ThreadSnapshotLoader from "../../state/threadSnapshotHttp.ts";
import { startIdleThreadPageSaver } from "../../state/idleThreadPages.ts";
import type { EnvironmentThreadShell } from "../../state/models.ts";
import {
  createPageSaveConnection,
  downloadWhileAllowed,
  PageSaveConnections,
} from "../idlePageSaves/connection.ts";
import { isWorthSavingAhead } from "../idlePageSaves/worthSaving.ts";

it("forwards synchronous startup and nested publications without stale replay", () => {
  const registry = AtomRegistry.make();
  const startup = Atom.make((get) => {
    get.setSelf(1);
    return 0;
  });
  const startupWrapper = publishInBatches(startup);
  expect(registry.get(startupWrapper)).toBe(1);
  const source = Atom.make(0);
  const wrapped = publishInBatches(source);
  const seen: number[] = [];
  const stop = registry.subscribe(
    wrapped,
    (value) => {
      seen.push(value);
      if (value === 1) registry.set(source, 2);
    },
    { immediate: true },
  );
  registry.set(source, 1);
  expect(seen).toEqual([0, 1, 2]);
  Atom.batch(() => {
    registry.set(source, 3);
    registry.set(source, 4);
  });
  expect(registry.get(wrapped)).toBe(4);
  expect(seen.at(-1)).toBe(4);
  stop();
  registry.dispose();
});

it("forwards refresh and hydrates the source through initialValueTarget", () => {
  let reads = 0;
  const source = Atom.make(() => ++reads);
  const wrapped = publishInBatches(source);
  const registry = AtomRegistry.make();
  const stop = registry.mount(wrapped);
  expect(registry.get(wrapped)).toBe(1);
  registry.refresh(wrapped);
  expect(registry.get(wrapped)).toBe(2);
  stop();
  registry.dispose();
  const writable = Atom.make(0);
  const hydrated = publishInBatches(writable);
  const restored = AtomRegistry.make({ initialValues: [[hydrated, 7]] });
  const dispose = restored.mount(hydrated);
  expect(restored.get(writable)).toBe(7);
  expect(restored.get(hydrated)).toBe(7);
  restored.set(writable, 8);
  expect(restored.get(hydrated)).toBe(8);
  dispose();
  restored.dispose();
});

it("preserves AsyncResult identities and previous-success failure behavior", () => {
  const registry = AtomRegistry.make();
  const success = AsyncResult.success<number, string>(42);
  const source = Atom.make<AsyncResult.AsyncResult<number, string>>(success);
  const wrapped = publishInBatches(source);
  const stop = registry.mount(wrapped);
  const waiting = AsyncResult.waiting(success);
  registry.set(source, waiting);
  expect(registry.get(wrapped)).toBe(waiting);
  const failed = AsyncResult.failureWithPrevious(Cause.fail("unavailable"), {
    previous: Option.some(success),
  });
  registry.set(source, failed);
  expect(registry.get(wrapped)).toBe(failed);
  expect(Option.getOrElse(AsyncResult.value(registry.get(wrapped)), () => -1)).toBe(42);
  const emptyFailure = AsyncResult.failure<number, string>(Cause.fail("no previous value"));
  registry.set(source, emptyFailure);
  expect(registry.get(wrapped)).toBe(emptyFailure);
  expect(Option.getOrElse(AsyncResult.value(registry.get(wrapped)), () => -1)).toBe(-1);
  stop();
  registry.dispose();
});

it("surfaces a listener error, drains other notifications and accepts the next update", () => {
  const registry = AtomRegistry.make();
  const source = Atom.make(0);
  const wrapped = publishInBatches(source);
  const seen: number[] = [];
  const stop = registry.mount(wrapped);
  const bad = registry.subscribe(wrapped, () => {
    throw new Error("synthetic listener");
  });
  const good = registry.subscribe(wrapped, (value) => seen.push(value));
  expect(() => registry.set(source, 1)).toThrow("synthetic listener");
  expect(seen).toEqual([1]);
  bad();
  registry.set(source, 2);
  expect(seen).toEqual([1, 2]);
  good();
  stop();
  registry.dispose();
});

it("unsubscribes on removal and ignores an obsolete callback after disposal", async () => {
  const registry = AtomRegistry.make();
  let captured = (_value: number) => {};
  let release = () => {};
  const finalized = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = Atom.make((get) => {
    captured = (value) => get.setSelf(value);
    get.addFinalizer(release);
    return 0;
  }).pipe(Atom.setIdleTTL(0));
  const wrapped = publishInBatches(source);
  const seen: number[] = [];
  const stop = registry.subscribe(wrapped, (value) => seen.push(value), { immediate: true });
  captured(1);
  expect(seen).toEqual([0, 1]);
  stop();
  await finalized;
  registry.dispose();
  captured(2);
  expect(seen).toEqual([0, 1]);
  expect(registry.getNodes().size).toBe(0);
});

const now = "2026-12-24T12:00:00.000Z";
const environmentId = EnvironmentId.make("environment-1");

const shell = (id: string, fields: Partial<EnvironmentThreadShell> = {}) =>
  ({
    id: ThreadId.make(id),
    environmentId,
    pinnedAt: null,
    lastVisitedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    ...fields,
  }) as EnvironmentThreadShell;

const run = (status: "running" | "completed" | "failed", completedAt: string | null = null) => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: null,
  startedAt: null,
  completedAt,
  assistantMessageId: null,
});

describe("isWorthSavingAhead", () => {
  it.each<[string, Partial<EnvironmentThreadShell>, boolean]>([
    ["never opened", {}, false],
    ["opened yesterday morning", { lastVisitedAt: "2026-12-23T11:59:59.000Z" }, false],
    ["opened within a day", { lastVisitedAt: "2026-12-23T12:00:00.000Z" }, true],
    [
      "an old visit, reopened today",
      {
        lastVisitedAt: "2026-11-01T00:00:00.000Z",
        opens: { openedAt: Date.parse("2026-12-24T08:00:00.000Z"), score: 1, picks: [] },
      },
      true,
    ],
    [
      "a recent visit, last opened before it",
      {
        lastVisitedAt: "2026-12-24T08:00:00.000Z",
        opens: { openedAt: Date.parse("2026-12-20T08:00:00.000Z"), score: 1, picks: [] },
      },
      false,
    ],
    ["pinned", { pinnedAt: "2026-01-01T00:00:00.000Z" }, true],
    ["waiting for approval", { hasPendingApprovals: true }, true],
    ["waiting for an answer", { hasPendingUserInput: true }, true],
    ["plan ready", { hasActionableProposedPlan: true }, true],
    ["guest request", { pendingGuestMessageCount: 1 }, true],
    ["failed", { latestRun: run("failed") }, true],
  ])("%s", (_, fields, expected) => {
    expect(isWorthSavingAhead(shell("a", fields), now)).toBe(expected);
  });
});

it("saves the wanted threads even when many others finish at the same time", () => {
  const registry = AtomRegistry.make();
  const working = { latestRun: run("running") };
  const pinned = { pinnedAt: "2026-01-01T00:00:00.000Z" };
  const others = Array.from({ length: 30 }, (_, index) => `other-${index}`);
  const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([
    ...others.map((id) => shell(id, remoteWorking(working))),
    shell("pinned", remoteWorking({ ...working, ...pinned })),
  ]);
  const saved: string[] = [];
  const stop = startIdleThreadPageSaver({
    registry,
    threadsAtom,
    save: (ref: ScopedThreadRef) => saved.push(ref.threadId),
  });
  registry.set(threadsAtom, [
    ...others.map((id) => shell(id, { latestRun: run("completed", now) })),
    // The oldest finish, so a cap applied first would drop it.
    shell("pinned", { ...pinned, latestRun: run("completed", "2026-12-24T01:00:00.000Z") }),
  ]);
  stop();
  expect(saved).toEqual(["pinned"]);
});

function remoteWorking(fields: Partial<EnvironmentThreadShell>): Partial<EnvironmentThreadShell> {
  return { ...fields, remoteWorking: true };
}

/** A connection the test moves between Wi-Fi and cellular. */
function switchableConnection(allowed: boolean) {
  const listeners = new Set<(allowed: boolean) => void>();
  let current = allowed;
  const connection = createPageSaveConnection({
    allowsBackgroundSaves: () => Promise.resolve(current),
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    connection,
    listeners,
    move: (next: boolean) => {
      current = next;
      for (const listener of listeners) listener(next);
    },
  };
}

const ref = (id: string): ScopedThreadRef => ({ environmentId, threadId: ThreadId.make(id) });

describe("downloadWhileAllowed", () => {
  it.effect("checks the connection when the download starts, not when it was queued", () =>
    Effect.gen(function* () {
      const { connection, listeners, move } = switchableConnection(true);
      const retried: ScopedThreadRef[] = [];
      connection.onRetry((refs) => retried.push(...refs));
      let downloads = 0;
      const save = downloadWhileAllowed(
        ref("a"),
        Effect.sync(() => ++downloads),
      ).pipe(Effect.provideService(PageSaveConnections, connection));
      move(false);
      expect(Option.isNone(yield* save)).toBe(true);
      expect(downloads).toBe(0);
      expect(retried).toEqual([]);

      move(true);
      expect(retried).toEqual([ref("a")]);
      expect(Option.getOrNull(yield* save)).toBe(1);
      // Only the retry listener is left.
      expect(listeners.size).toBe(1);
    }),
  );

  it.effect("interrupts a download when the connection becomes metered, and retries it once", () =>
    Effect.gen(function* () {
      const { connection, move } = switchableConnection(true);
      const retried: ScopedThreadRef[] = [];
      connection.onRetry((refs) => retried.push(...refs));
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const save = yield* downloadWhileAllowed(
        ref("a"),
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      ).pipe(
        Effect.provideService(PageSaveConnections, connection),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(started);
      move(false);
      expect(Option.isNone(yield* Fiber.join(save))).toBe(true);
      yield* Deferred.await(interrupted);
      move(true);
      move(true);
      expect(retried).toEqual([ref("a")]);
    }),
  );

  it.effect("counts a connection that cannot be read as metered", () =>
    Effect.gen(function* () {
      const connection = createPageSaveConnection({
        allowsBackgroundSaves: () => Promise.reject(new Error("unavailable")),
        onChange: () => () => {},
      });
      const page = yield* downloadWhileAllowed(ref("a"), Effect.succeed("page")).pipe(
        Effect.provideService(PageSaveConnections, connection),
      );
      expect(Option.isNone(page)).toBe(true);
    }),
  );
});

it("saves skipped threads on the next unmetered connection if they still qualify", () => {
  const { connection, move } = switchableConnection(false);
  const registry = AtomRegistry.make();
  const pinned = { pinnedAt: "2026-01-01T00:00:00.000Z" };
  const done = shell("done", { ...pinned, latestRun: run("completed", now) });
  const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([
    done,
    shell("again", remoteWorking({ ...pinned, latestRun: run("running") })),
    shell("settled", { ...pinned, settledOverride: "settled" }),
    shell("unpinned", { latestRun: run("completed", now) }),
  ]);
  const saved: string[] = [];
  const stop = startIdleThreadPageSaver({
    registry,
    threadsAtom,
    connection,
    save: ({ threadId }) => saved.push(threadId),
  });
  for (const id of ["done", "again", "settled", "unpinned", "deleted"]) connection.skip(ref(id));
  expect(saved).toEqual([]);
  move(true);
  expect(saved).toEqual(["done"]);

  connection.skip(ref("done"));
  stop();
  move(true);
  expect(saved).toEqual(["done"]);
});

it.effect("a retry that waited its turn is dropped once the thread stops qualifying", () =>
  Effect.gen(function* () {
    const { connection, move } = switchableConnection(false);
    const registry = AtomRegistry.make();
    const pinned = { pinnedAt: "2026-01-01T00:00:00.000Z", latestRun: run("completed", now) };
    const ids = ["kept", "unpinned", "settled"];
    const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(
      ids.map((id) => shell(id, pinned)),
    );
    const queued: ScopedThreadRef[] = [];
    const stop = startIdleThreadPageSaver({
      registry,
      threadsAtom,
      connection,
      save: (each) => queued.push(each),
    });
    for (const id of ids) connection.skip(ref(id));
    move(true);
    expect(queued).toEqual(ids.map(ref));

    registry.set(threadsAtom, [
      shell("kept", pinned),
      shell("unpinned", { ...pinned, pinnedAt: null }),
      shell("settled", { ...pinned, settledOverride: "settled" }),
    ]);
    const downloaded: string[] = [];
    for (const each of queued) {
      yield* downloadWhileAllowed(
        each,
        Effect.sync(() => downloaded.push(each.threadId)),
      ).pipe(Effect.provideService(PageSaveConnections, connection));
    }
    expect(downloaded).toEqual(["kept"]);
    // Dropped, not kept for another retry.
    move(false);
    move(true);
    expect(queued).toHaveLength(ids.length);
    stop();
  }),
);

describe("a connection that becomes metered before its change is reported", () => {
  const target = new RelayConnectionTarget({ environmentId, label: "Relay" });
  const authorization = (accessToken: string) => ({
    _tag: "Dpop" as const,
    accessToken,
    expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
  });
  const prepared: PreparedConnection = {
    environmentId,
    label: "Relay",
    httpBaseUrl: "https://environment.example.test",
    socketUrl: "wss://environment.example.test",
    httpAuthorization: authorization("first"),
    target,
  };

  it.effect.each([
    ["while the request is authorized", 1, 0],
    ["while a rejected request is authorized again", 2, 1],
  ] as const)("downloads nothing more %s", ([, cellularFrom, expectedRequests]) =>
    Effect.gen(function* () {
      let authorizations = 0;
      let requests = 0;
      let allowed = true;
      const listeners = new Set<(allowed: boolean) => void>();
      const connection = createPageSaveConnection({
        allowsBackgroundSaves: () => Promise.resolve(allowed),
        onChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      });
      const fetchFn = (() => {
        requests += 1;
        return Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_credential",
              traceId: "trace",
            },
            { status: 401 },
          ),
        );
      }) satisfies typeof fetch;
      const layerAuthorization = Layer.succeed(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
        {
          authorizeDpopHttp: () =>
            Effect.sync(() => {
              authorizations += 1;
              if (authorizations === cellularFrom) allowed = false;
              return {
                httpBaseUrl: prepared.httpBaseUrl,
                httpAuthorization: authorization(`token-${authorizations}`),
              } as never;
            }),
        } as unknown as RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"],
      );
      const layerSigner = Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
        thumbprint: Effect.succeed("thumbprint"),
        createProof: () => Effect.succeed("proof"),
      });
      const page = yield* Effect.gen(function* () {
        const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
        return yield* downloadWhileAllowed(ref("a"), loader.load(prepared, ThreadId.make("a")));
      }).pipe(
        Effect.provideService(PageSaveConnections, connection),
        Effect.provide(
          BoundedThreadSnapshotHttp.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                RpcHttp.layerRemoteHttpClient(fetchFn),
                layerAuthorization,
                layerSigner,
              ),
            ),
          ),
        ),
      );
      expect(authorizations).toBe(cellularFrom);
      expect(requests).toBe(expectedRequests);
      expect(Option.isNone(page)).toBe(true);
      const retried: ScopedThreadRef[] = [];
      connection.onRetry((refs) => retried.push(...refs));
      for (const listener of listeners) listener(true);
      expect(retried).toEqual([ref("a")]);
    }),
  );
});
