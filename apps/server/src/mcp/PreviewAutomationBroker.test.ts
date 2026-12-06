import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationHost,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationRequest,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStreamEvent,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { PreviewBrowserRootError } from "../preview/PreviewBrowserHost.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";

const makeBroker = PreviewAutomationBroker.make.pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const scope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const makeHost = (overrides: Partial<PreviewAutomationHost> = {}): PreviewAutomationHost => ({
  clientId: "client-1",
  environmentId: scope.environmentId,
  ...overrides,
});

const testRuntimeIdentity = {
  schemaVersion: 1,
  runtimeKind: "electron",
  runtimeInstanceId: "test-runtime",
  appVersion: "test",
  buildCommit: null,
} as const;

type RoutedRequest = PreviewAutomationRequest & {
  readonly connectionId: PreviewAutomationStreamEvent["connectionId"];
};

const requestsFrom = (
  events: Stream.Stream<PreviewAutomationStreamEvent>,
  onConnected: (connectionId: PreviewAutomationStreamEvent["connectionId"]) => void = () => {},
): Stream.Stream<RoutedRequest> =>
  events.pipe(
    Stream.filterMap((event) => {
      if (event.type === "connected") {
        onConnected(event.connectionId);
        return Result.failVoid;
      }
      return Result.succeed({ ...event.request, connectionId: event.connectionId });
    }),
  );

it.effect("atomically registers a connected host and correlates its response", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const requests = requestsFrom(yield* broker.connect(makeHost()));
    yield* Stream.runForEach(requests, (request) =>
      broker.respond({
        clientId: "client-1",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: { available: true },
      }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    const result = yield* broker.invoke<{ available: boolean }>({
      scope,
      operation: "open",
      input: {},
    });

    expect(result).toEqual({ available: true });
  }),
);

it.effect("targets multiple tabs explicitly while retaining a default tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const appTabId = PreviewTabId.make("tab-web-app");
      const simulatorTabId = PreviewTabId.make("tab-ios-simulator");
      const openedTabIds = [appTabId, simulatorTabId];
      let openIndex = 0;
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "open"
              ? { available: true, tabId: openedTabIds[openIndex++] }
              : { url: "http://localhost:3200" },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke({ scope, operation: "open", input: { reuseExistingTab: false } });
      yield* broker.invoke({ scope, operation: "open", input: { reuseExistingTab: false } });
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });
      yield* broker.invoke({ scope, operation: "snapshot", input: {}, tabId: appTabId });
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });

      expect(routedRequests).toHaveLength(5);
      expect(routedRequests[0]?.tabId).toBeUndefined();
      expect(routedRequests[1]?.tabId).toBeUndefined();
      expect(routedRequests[2]?.tabId).toBe(simulatorTabId);
      expect(routedRequests[2]?.tabIdExplicit).toBe(false);
      expect(routedRequests[3]?.tabId).toBe(appTabId);
      expect(routedRequests[3]?.tabIdExplicit).toBe(true);
      expect(routedRequests[4]?.tabId).toBe(appTabId);
    }),
  ),
);

const reasonPrefix = `Error: ${"a".repeat(492)}`;
const longReason = `${reasonPrefix}😀\n    at <anonymous>:1:7`;

it.effect.each([
  {
    clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
    shown: true,
    message: "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:4719/",
  },
  {
    clientId: "client-1",
    shown: false,
    message: "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:4719/",
  },
  {
    clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
    shown: true,
    message: new PreviewBrowserRootError().message,
  },
  {
    clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
    shown: true,
    message: longReason,
    displayedReason: reasonPrefix,
  },
])(
  "preserves server browser failure guidance ($clientId)",
  ({ clientId, shown, message, displayedReason }) =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost({ clientId })));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId,
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: {
            _tag: "PreviewAutomationExecutionError",
            message,
          },
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const error = yield* broker
        .invoke<void>({ scope, operation: "open", input: {} })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PreviewAutomationExecutionError");
      expect(error.message.isWellFormed()).toBe(true);
      expect(error.message.includes(displayedReason ?? message)).toBe(shown);
      if (displayedReason !== undefined) expect(error).toMatchObject({ reason: displayedReason });
    }),
);

it.effect.each([
  { reason: 'No element matches ".definitely-no-such-t3-target".' },
  { reason: longReason, displayedReason: reasonPrefix },
])("preserves the reason when the server browser times out", ({ reason, displayedReason }) =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const clientId = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
    const requests = requestsFrom(yield* broker.connect(makeHost({ clientId })));
    yield* Stream.runForEach(requests, (request) =>
      broker.respond({
        clientId,
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: false,
        error: {
          _tag: "PreviewAutomationTimeoutError",
          message: "No element matches the target.",
          detail: { reason },
        },
      }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    const error = yield* broker
      .invoke<void>({
        scope,
        operation: "click",
        input: { selector: ".definitely-no-such-t3-target", timeoutMs: 15_000 },
      })
      .pipe(Effect.flip);

    expect(error._tag).toBe("PreviewAutomationTimeoutError");
    expect(error.message.isWellFormed()).toBe(true);
    expect(error.message).toBe(
      `Preview automation click timed out after 15000ms. ${displayedReason ?? reason}`,
    );
  }),
);

it.effect("never routes a provider session to a host from another environment", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const matchingRequests = requestsFrom(
      yield* broker.connect(makeHost({ clientId: "client-matching" })),
    );
    const foreignRequests = requestsFrom(
      yield* broker.connect(
        makeHost({
          clientId: "client-foreign",
          environmentId: EnvironmentId.make("environment-foreign"),
        }),
      ),
    );
    yield* Stream.runForEach(matchingRequests, (request) =>
      broker.respond({
        clientId: "client-matching",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: "matching",
      }),
    ).pipe(Effect.forkScoped);
    yield* Stream.runForEach(foreignRequests, (request) =>
      broker.respond({
        clientId: "client-foreign",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: "foreign",
      }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
      "matching",
    );
  }),
);

it.effect("pins a provider session to its initial host despite later focus changes", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    let firstConnectionId = "";
    let secondConnectionId = "";
    const firstRequests = requestsFrom(
      yield* broker.connect(makeHost({ clientId: "client-first" })),
      (connectionId) => {
        firstConnectionId = connectionId;
      },
    );
    const secondRequests = requestsFrom(
      yield* broker.connect(makeHost({ clientId: "client-second" })),
      (connectionId) => {
        secondConnectionId = connectionId;
      },
    );
    yield* Stream.runForEach(firstRequests, (request) =>
      broker.respond({
        clientId: "client-first",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: "first",
      }),
    ).pipe(Effect.forkScoped);
    yield* Stream.runForEach(secondRequests, (request) =>
      broker.respond({
        clientId: "client-second",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: "second",
      }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    yield* broker.focusHost({
      clientId: "client-first",
      environmentId: scope.environmentId,
      connectionId: "connection-stale",
      focused: true,
      liveTabs: [{ threadId: scope.thread.threadId, tabId: PreviewTabId.make("stale-tab") }],
    });
    expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe("second");
    yield* broker.focusHost({
      clientId: "client-first",
      environmentId: scope.environmentId,
      connectionId: firstConnectionId,
      focused: true,
    });

    const firstPinnedScope = {
      ...scope,
      thread: { ...scope.thread, providerSessionId: "provider-session-first-pinned" },
    };
    expect(
      yield* broker.invoke<string>({ scope: firstPinnedScope, operation: "status", input: {} }),
    ).toBe("first");

    yield* broker.focusHost({
      clientId: "client-second",
      environmentId: scope.environmentId,
      connectionId: secondConnectionId,
      focused: true,
    });

    expect(
      yield* broker.invoke<string>({ scope: firstPinnedScope, operation: "status", input: {} }),
    ).toBe("first");
    expect(
      yield* broker.invoke<string>({
        scope: {
          ...scope,
          thread: { ...scope.thread, providerSessionId: "provider-session-second-pinned" },
        },
        operation: "status",
        input: {},
      }),
    ).toBe("second");
  }),
);

it.effect("prefers the live tab owner for new sessions without moving existing leases", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const connections = new Map<string, string>();
    for (const clientId of ["owner", "other"]) {
      const requests = requestsFrom(yield* broker.connect(makeHost({ clientId })), (connectionId) =>
        connections.set(clientId, connectionId),
      );
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId,
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: clientId,
        }),
      ).pipe(Effect.forkScoped);
    }
    yield* Effect.yieldNow;
    yield* broker.focusHost({
      clientId: "owner",
      environmentId: scope.environmentId,
      connectionId: connections.get("owner")!,
      focused: false,
      liveTabs: [
        { threadId: scope.thread.threadId, tabId: PreviewTabId.make("signed-in"), visible: true },
      ],
    });
    yield* broker.focusHost({
      clientId: "other",
      environmentId: scope.environmentId,
      connectionId: connections.get("other")!,
      focused: true,
      liveTabs: [
        {
          threadId: scope.thread.threadId,
          tabId: PreviewTabId.make("signed-in"),
          visible: false,
        },
        {
          threadId: ThreadId.make("another-thread"),
          tabId: PreviewTabId.make("different-tab"),
          visible: true,
        },
      ],
    });
    expect(yield* broker.invoke<string>({ scope, operation: "evaluate", input: {} })).toBe("owner");
    expect(
      yield* broker.invoke<string>({
        scope: { ...scope, thread: { ...scope.thread, providerSessionId: "explicit-owner" } },
        tabId: PreviewTabId.make("signed-in"),
        operation: "snapshot",
        input: {},
      }),
    ).toBe("owner");
    expect(
      yield* broker.invoke<string>({
        scope: { ...scope, thread: { ...scope.thread, providerSessionId: "other-tab" } },
        tabId: PreviewTabId.make("different-tab"),
        operation: "evaluate",
        input: {},
      }),
    ).toBe("other");

    yield* broker.focusHost({
      clientId: "owner",
      environmentId: scope.environmentId,
      connectionId: connections.get("owner")!,
      focused: false,
      liveTabs: [],
    });
    expect(yield* broker.invoke<string>({ scope, operation: "evaluate", input: {} })).toBe("owner");
    expect(
      yield* broker.invoke<string>({
        scope: { ...scope, thread: { ...scope.thread, providerSessionId: "after-tab-closed" } },
        operation: "evaluate",
        input: {},
      }),
    ).toBe("other");
  }),
);

it.effect("fails over a pinned provider session only after its host disconnects", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const firstTabId = PreviewTabId.make("tab-on-first-host");
    let firstConnectionId = "";
    let secondRoutedTabId: PreviewTabId | undefined;
    const firstRequests = requestsFrom(
      yield* broker.connect(makeHost({ clientId: "client-first" })),
      (connectionId) => {
        firstConnectionId = connectionId;
      },
    );
    const secondRequests = requestsFrom(
      yield* broker.connect(makeHost({ clientId: "client-second" })),
    );
    const firstConsumer = yield* Stream.runForEach(firstRequests, (request) =>
      broker.respond({
        clientId: "client-first",
        environmentId: scope.environmentId,
        connectionId: firstConnectionId,
        focused: true,
        liveTabs: [{ threadId: scope.thread.threadId, tabId: firstTabId }],
      });
      expect(yield* broker.invoke({ scope, operation: "open", input: {} })).toEqual({
        host: "first",
        tabId: firstTabId,
      });

      yield* Fiber.interrupt(firstConsumer);
      yield* Effect.yieldNow;

      expect(
        yield* broker
          .invoke({ scope, operation: "status", input: {} })
          .pipe(Effect.flip, Effect.orDie),
      ).toMatchObject({ reconnecting: true });
      yield* TestClock.adjust(30_000);
      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "second",
      );
      expect(secondRoutedTabId).toBeUndefined();
    }),
  ),
);

it.effect("keeps a replacement stream authoritative when the old stream finalizes", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    let firstConnectionId = "";
    let replacementConnectionId = "";
    const firstRequests = requestsFrom(yield* broker.connect(makeHost()), (connectionId) => {
      firstConnectionId = connectionId;
    });
    yield* Stream.runDrain(firstRequests).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    const replacementRequests = requestsFrom(yield* broker.connect(makeHost()), (connectionId) => {
      replacementConnectionId = connectionId;
    });
    yield* Stream.runForEach(replacementRequests, (request) =>
      broker.respond({
        clientId: "client-1",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: "replacement",
      }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    expect(replacementConnectionId).not.toBe(firstConnectionId);
    const result = yield* broker.invoke<string>({ scope, operation: "status", input: {} });
    expect(result).toBe("replacement");
  }),
);

it.effect("fails requests assigned to the stream that is replaced", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const requests = requestsFrom(yield* broker.connect(makeHost()));
    yield* Stream.runDrain(requests).pipe(Effect.forkScoped);
    const pending = yield* broker
      .invoke<void>({ scope, operation: "status", input: {} })
      .pipe(Effect.flip, Effect.forkScoped);
    yield* Effect.yieldNow;

    const replacementRequests = requestsFrom(yield* broker.connect(makeHost()));
    yield* Stream.runDrain(replacementRequests).pipe(Effect.forkScoped);

    const error = yield* Fiber.join(pending);
    expect(error).toBeInstanceOf(PreviewAutomationClientDisconnectedError);
    expect(error).toMatchObject({
      operation: "status",
      environmentId: scope.environmentId,
      threadId: scope.thread.threadId,
      providerSessionId: scope.thread.providerSessionId,
      providerInstanceId: scope.thread.providerInstanceId,
      clientId: "client-1",
      requestId: "preview-0",
      timeoutMs: 15_000,
    });
  }),
);

it.effect(
  "keeps another thread's request alive when one request times out on the shared server browser",
  () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const clientId = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
      const delivered = yield* Queue.unbounded<RoutedRequest>();
      let pings = 0;
      const requests = requestsFrom(
        yield* broker.connect(makeHost({ clientId, supportsPing: true }), { preferred: true }),
      );
      yield* Stream.runForEach(requests, (request) => {
        if (request.operation !== "ping") return Queue.offer(delivered, request);
        pings++;
        return broker.respond({
          clientId,
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: { alive: true },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const otherScope = {
        ...scope,
        requestNamespace: "provider-session-2",
        thread: {
          threadId: ThreadId.make("thread-2"),
          providerSessionId: "provider-session-2",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      };

      const otherWait = yield* broker
        .invoke<string>({ scope: otherScope, operation: "waitFor", input: {}, timeoutMs: 40_000 })
        .pipe(Effect.result, Effect.forkScoped);
      const otherRequest = yield* Queue.take(delivered);
      // The browser never answers this one, as when it waits behind the thread's own running action.
      const stalled = yield* broker
        .invoke<string>({ scope, operation: "evaluate", input: {} })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.take(delivered);

      yield* TestClock.adjust("16 seconds");
      expect((yield* Fiber.join(stalled))._tag).toBe("PreviewAutomationTimeoutError");

      yield* broker.respond({
        clientId,
        connectionId: otherRequest.connectionId,
        requestId: otherRequest.requestId,
        ok: true,
        result: "ready",
      });
      expect(yield* Fiber.join(otherWait)).toEqual(Result.succeed("ready"));
      expect(pings).toBe(1);
    }),
);

it.effect("accepts responses only from the host that received the request", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const requests = requestsFrom(yield* broker.connect(makeHost()));
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        yield* broker.respond({
          clientId: "client-foreign",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "foreign",
        });
        yield* broker.respond({
          clientId: "client-1",
          connectionId: "connection-stale",
          requestId: request.requestId,
          ok: true,
          result: "stale",
        });
        yield* broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "owner",
        });
      }),
    ).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    const result = yield* broker.invoke<string>({ scope, operation: "status", input: {} });
    expect(result).toBe("owner");
  }),
);

it.effect("keeps each thread's current tab when threads share a provider session", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const routed: Array<RoutedRequest> = [];
    const requests = requestsFrom(yield* broker.connect(makeHost(), { preferred: true }));
    yield* Stream.runForEach(requests, (request) => {
      routed.push(request);
      return broker.respond({
        clientId: "client-1",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: { tabId: request.tabId ?? `tab-${request.threadId}` },
      });
    }).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    // Codex runs every thread of an instance in one provider session.
    const otherThread = {
      ...scope,
      thread: { ...scope.thread, threadId: ThreadId.make("thread-2") },
    };

    yield* broker.invoke({ scope, operation: "open", input: {} });
    yield* broker.invoke({ scope: otherThread, operation: "snapshot", input: {} });
    yield* broker.invoke({ scope, operation: "snapshot", input: {} });
    yield* broker.invoke({ scope: otherThread, operation: "snapshot", input: {} });

    expect(routed.map(({ threadId, tabId }) => [threadId, tabId])).toEqual([
      ["thread-1", undefined],
      ["thread-2", undefined],
      ["thread-1", "tab-thread-1"],
      ["thread-2", "tab-thread-2"],
    ]);
    expect(routed[0]!.agentSessionId).not.toBe(routed[1]!.agentSessionId);
  }),
);

it.effect("authors status receipts only for successful object results", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      let responseResult: unknown = null;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: responseResult,
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      for (const result of [null, [], "legacy-status", 42]) {
        responseResult = result;
        expect(yield* broker.invoke({ scope, operation: "status", input: {} })).toEqual(result);
      }
      for (const operation of ["open", "navigate"] as const) {
        responseResult = {
          available: true,
          selectedClient: { clientId: "client-authored-action" },
        };
        expect(yield* broker.invoke({ scope, operation, input: {} })).toEqual(responseResult);
      }
    }),
  ),
);

it.effect("never transfers a pending runtime receipt to a replacement connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const oldIdentity = {
        schemaVersion: 1,
        runtimeKind: "electron",
        runtimeInstanceId: "old-runtime",
        appVersion: "1.0.0",
        buildCommit: "a".repeat(40),
      } as const;
      const newIdentity = {
        ...oldIdentity,
        runtimeInstanceId: "new-runtime",
        buildCommit: "b".repeat(40),
      };
      const oldRequestReady = yield* Deferred.make<RoutedRequest>();
      yield* Stream.runForEach(
        requestsFrom(yield* broker.connect(makeHost({ runtimeIdentity: oldIdentity }))),
        (request) => Deferred.succeed(oldRequestReady, request),
      ).pipe(Effect.forkScoped);
      const pending = yield* broker
        .invoke<{
          selectedClient: { runtimeIdentity: typeof oldIdentity };
        }>({ scope, operation: "status", input: {} })
        .pipe(Effect.flip, Effect.forkScoped);
      const oldRequest = yield* Deferred.await(oldRequestReady);
      const newRequestReady = yield* Deferred.make<RoutedRequest>();
      yield* Stream.runForEach(
        requestsFrom(yield* broker.connect(makeHost({ runtimeIdentity: newIdentity }))),
        (request) => Deferred.succeed(newRequestReady, request),
      ).pipe(Effect.forkScoped);
      expect(yield* Fiber.join(pending)).toBeInstanceOf(PreviewAutomationClientDisconnectedError);
      expect(
        yield* broker
          .invoke({ scope, operation: "status", input: {} })
          .pipe(Effect.flip, Effect.orDie),
      ).toMatchObject({ reconnecting: true });
      yield* TestClock.adjust(30_000);
      const current = yield* broker
        .invoke<{
          selectedClient: {
            clientId: string;
            connectionId: string;
            requestId: string;
            runtimeIdentity: typeof newIdentity;
          };
        }>({ scope, operation: "status", input: {} })
        .pipe(Effect.forkScoped);
      const request = yield* Deferred.await(newRequestReady);
      expect(request.connectionId).not.toBe(oldRequest.connectionId);
      for (const mismatch of [
        { clientId: "foreign", connectionId: request.connectionId, requestId: request.requestId },
        {
          clientId: "client-1",
          connectionId: oldRequest.connectionId,
          requestId: request.requestId,
        },
        {
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: oldRequest.requestId,
        },
      ]) {
        yield* broker.respond({
          ...mismatch,
          ok: true,
          result: { selectedClient: { runtimeIdentity: oldIdentity } },
        });
      }
      yield* broker.respond({
        clientId: "client-1",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: { selectedClient: { clientId: "forged", runtimeIdentity: oldIdentity } },
      });
      const result = yield* Fiber.join(current);
      expect(result.selectedClient).toMatchObject({
        clientId: "client-1",
        connectionId: request.connectionId,
        requestId: request.requestId,
        runtimeIdentity: newIdentity,
      });
    }
    if (request.operation === "close") openTabs.splice(openTabs.indexOf(tabId), 1);
    return broker.respond({ ...reply, requestId: request.requestId, ok: true, result: {} });
  }).pipe(Effect.forkScoped);
  yield* Deferred.await(connected);
  return { routed, openTabs };
});

it.effect("forgets a current tab that closed elsewhere instead of naming it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const { routed, openTabs } = yield* connectTabHost(broker);
      yield* broker.invoke({ scope, operation: "open", input: {} });
      openTabs.splice(0);

      const error = yield* broker
        .invoke<void>({ scope, operation: "snapshot", input: {} })
        .pipe(Effect.flip);
      yield* broker.invoke({ scope, operation: "snapshot", input: {} }).pipe(Effect.ignore);

      expect(error.message).toBe(
        "No active preview tab was found for snapshot. Call preview_open first.",
      );
      expect(routed.at(-1)?.tabId).toBeUndefined();
    }),
  ),
);
