import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PreviewAutomationClientDisconnectedError,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type PreviewAutomationHost,
  type PreviewAutomationRequest,
  type PreviewAutomationStreamEvent,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";

import { ActionReceipts } from "../jones/previewActions/ActionReceipts.ts";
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
    expect(routedRequests[1]?.tabId).toBe(appTabId);
    expect(routedRequests[2]?.tabId).toBe(simulatorTabId);
    expect(routedRequests[2]?.tabIdExplicit).toBe(false);
    expect(routedRequests[3]?.tabId).toBe(appTabId);
    expect(routedRequests[3]?.tabIdExplicit).toBe(true);
    expect(routedRequests[4]?.tabId).toBe(appTabId);
  }),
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
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: request.operation === "open" ? { host: "first", tabId: firstTabId } : "first",
      }),
    ).pipe(Effect.forkScoped);
    yield* Stream.runForEach(secondRequests, (request) => {
      secondRoutedTabId = request.tabId;
      return broker.respond({
        clientId: "client-second",
        connectionId: request.connectionId,
        requestId: request.requestId,
        ok: true,
        result: "second",
      });
    }).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;

    yield* broker.focusHost({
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

    expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe("second");
    expect(secondRoutedTabId).toBeUndefined();
  }),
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
      const requests = requestsFrom(
        yield* broker.connect(makeHost({ clientId }), { preferred: true }),
      );
      yield* Stream.runForEach(requests, (request) => Queue.offer(delivered, request)).pipe(
        Effect.forkScoped,
      );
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

const connectTabHost = Effect.fn("connectTabHost")(function* (
  broker: PreviewAutomationBroker.PreviewAutomationBroker["Service"],
) {
  const openTabs: PreviewTabId[] = [];
  const routed: RoutedRequest[] = [];
  const connected = yield* Deferred.make<void>();
  const requests = requestsFrom(
    yield* broker.connect(makeHost({ supportedOperations: ["open", "snapshot", "close"] })),
    () => Deferred.doneUnsafe(connected, Effect.void),
  );
  yield* Stream.runForEach(requests, (request) => {
    routed.push(request);
    const reply = { clientId: "client-1", connectionId: request.connectionId };
    if (request.operation === "open") {
      const tabId = PreviewTabId.make(`tab-${routed.length}`);
      openTabs.push(tabId);
      return broker.respond({
        ...reply,
        requestId: request.requestId,
        ok: true,
        result: { tabId },
      });
    }
    const tabId = request.tabId ?? openTabs.at(-1);
    if (tabId === undefined || !openTabs.includes(tabId)) {
      return broker.respond({
        ...reply,
        requestId: request.requestId,
        ok: false,
        error: { _tag: "PreviewAutomationTabNotFoundError", message: "No tab." },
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

type TabAsk = readonly [
  operation: "open" | "status" | "navigate" | "close",
  answer: string | null,
  named?: string,
];
const openNew: TabAsk = ["open", "tab-new"];
const openReused: TabAsk = ["open", "tab-current"];
const status: TabAsk = ["status", "tab-person"];
const navigateNamed: TabAsk = ["navigate", "tab-named", "tab-named"];
const navigateMissing: TabAsk = ["navigate", null];
const statusMissing: TabAsk = ["status", null];
const closeCurrent: TabAsk = ["close", "tab-current"];
const statusNamed: TabAsk = ["status", "tab-named", "tab-named"];

// Requests are sent in `asked` order and answered in `order`; a null answer means the tab is missing,
// which a status reports as a success and everything else as an error.
it.effect.each<{
  name: string;
  asked: ReadonlyArray<TabAsk>;
  order: ReadonlyArray<number>;
  expected: string | undefined;
  fresh?: boolean;
}>([
  { name: "open, status", asked: [openNew, status], order: [0, 1], expected: "tab-new" },
  { name: "status, open", asked: [openNew, status], order: [1, 0], expected: "tab-new" },
  {
    name: "status, named action",
    asked: [navigateNamed, status],
    order: [1, 0],
    expected: "tab-named",
  },
  {
    name: "status, newer named action, open",
    asked: [openNew, navigateNamed, status],
    order: [2, 1, 0],
    expected: "tab-named",
  },
  {
    name: "close, open reusing the closed tab",
    asked: [openReused, closeCurrent],
    order: [1, 0],
    expected: undefined,
  },
  {
    name: "missing tab, open reusing it",
    asked: [openReused, navigateMissing],
    order: [1, 0],
    expected: undefined,
  },
  {
    name: "close, open of a new tab",
    asked: [openNew, closeCurrent],
    order: [1, 0],
    expected: "tab-new",
  },
  {
    name: "status without a tab, open reusing the missing tab",
    asked: [openReused, statusMissing],
    order: [1, 0],
    expected: undefined,
  },
  {
    name: "status without a tab, open of a new tab",
    asked: [openNew, statusMissing],
    order: [1, 0],
    expected: "tab-new",
  },
  {
    name: "open of a new tab, status without a tab",
    asked: [openNew, statusMissing],
    order: [0, 1],
    expected: "tab-new",
  },
  {
    name: "status of another, missing tab",
    asked: [["status", null, "tab-named"]],
    order: [0],
    expected: "tab-current",
  },
  // Jones: a status reports tabs and never picks one, whichever tab it names or finds.
  {
    name: "missing tab, newer status of another tab",
    asked: [navigateMissing, statusNamed],
    order: [0, 1],
    expected: undefined,
  },
  {
    name: "status of another tab",
    asked: [statusNamed],
    order: [0],
    expected: "tab-current",
  },
  {
    name: "status that reports another tab",
    asked: [status],
    order: [0],
    expected: "tab-current",
  },
  {
    name: "first status",
    asked: [status],
    order: [0],
    expected: undefined,
    fresh: true,
  },
  {
    name: "status without any tab, older status",
    asked: [status, statusMissing],
    order: [1, 0],
    expected: undefined,
    fresh: true,
  },
  {
    name: "first open, status without any tab",
    asked: [openNew, statusMissing],
    order: [0, 1],
    expected: "tab-new",
    fresh: true,
  },
])("keeps the agent's newest tab pick when answers land as $name", (row) =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const received = yield* Queue.unbounded<RoutedRequest>();
    const requests = requestsFrom(
      yield* broker.connect(
        makeHost({ supportedOperations: ["open", "status", "navigate", "close"] }),
      ),
    );
    yield* Stream.runForEach(requests, (request) => Queue.offer(received, request)).pipe(
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    const ask = Effect.fnUntraced(function* ([operation, tabId, named]: TabAsk) {
      const fiber = yield* broker
        .invoke({
          scope,
          operation,
          input: {},
          ...(named === undefined ? {} : { tabId: PreviewTabId.make(named) }),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      const request = yield* Queue.take(received);
      const fails = tabId === null && operation !== "status";
      const reply = {
        clientId: "client-1",
        connectionId: request.connectionId,
        requestId: request.requestId,
      };
      const answer = broker
        .respond(
          fails
            ? {
                ...reply,
                ok: false,
                error: { _tag: "PreviewAutomationTabNotFoundError", message: "No tab." },
              }
            : { ...reply, ok: true, result: { tabId } },
        )
        .pipe(
          Effect.andThen(Fiber.join(fiber)),
          Effect.map((exit) => expect(exit._tag).toBe(fails ? "Failure" : "Success")),
        );
      return { request, answer };
    });
    if (!row.fresh) yield* (yield* ask(openReused)).answer;
    const pending = yield* Effect.forEach(row.asked, ask);

    for (const index of row.order) yield* pending[index]!.answer;

    expect((yield* ask(status)).request.tabId).toBe(row.expected);
  }),
);

// Jones: only the in-process server host shares request identity with the broker.
const lookup = { tabId: PreviewTabId.make("tab"), actionId: "submit" };
const clientId = SERVER_BROWSER_AUTOMATION_CLIENT_ID;

it.effect(
  "an action refused before dispatch stays not_started and cannot be retried implicitly",
  () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const connected = yield* Deferred.make<void>();
      const events = yield* broker.connect(
        { clientId, environmentId: scope.environmentId, supportedOperations: ["status"] },
        {
          actionReceipts: new ActionReceipts(() => true),
        },
      );
      yield* Stream.runForEach(events, (event) =>
        event.type === "connected"
          ? Deferred.succeed(connected, undefined)
          : Effect.die("unexpected dispatch"),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
      const action = broker.invokeAction({
        scope,
        ...lookup,
        operation: "click",
        input: { x: 1, y: 2 },
      });
      expect(yield* broker.actionStatus(scope, lookup)).toEqual({ state: "unknown" });
      expect(yield* action.pipe(Effect.flip)).toMatchObject({
        _tag: "PreviewAutomationNoAvailableHostError",
      });
      expect(yield* broker.actionStatus(scope, lookup)).toEqual({ state: "not_started" });
      expect(yield* action).toEqual({ receipt: { state: "not_started" } });
    }),
);

it.effect(
  "a lost caller cannot replay an in-flight action, and its late browser reply still counts",
  () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const ledger = new ActionReceipts(() => true);
      const started = yield* Deferred.make<PreviewAutomationRequest>();
      const connected = yield* Deferred.make<void>();
      const events = yield* broker.connect(
        { clientId, environmentId: scope.environmentId },
        { actionReceipts: ledger },
      );
      let sent = 0;
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        sent++;
        return Deferred.succeed(started, event.request);
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
      const request = {
        scope,
        ...lookup,
        operation: "type" as const,
        input: { text: "private value", clear: true },
      };
      const action = broker.invokeAction(request);
      const fiber = yield* action.pipe(Effect.forkScoped);
      const received = yield* Deferred.await(started);
      expect(yield* broker.actionStatus(scope, lookup)).toEqual({ state: "running" });
      expect(
        yield* broker.invokeAction({ ...request, input: { clear: true, text: "private value" } }),
      ).toEqual({ receipt: { state: "running" } });
      yield* Fiber.interrupt(fiber);
      expect(yield* broker.actionStatus(scope, lookup)).toEqual({ state: "unknown" });
      expect(yield* action).toEqual({ receipt: { state: "unknown" } });
      ledger.begin(received);
      ledger.finish(received, { ok: true });
      expect(yield* broker.actionStatus(scope, lookup)).toEqual({ state: "completed" });
      expect(yield* action).toEqual({ receipt: { state: "completed" } });
      for (const thread of [
        { ...scope.thread, providerSessionId: "other" },
        { ...scope.thread, threadId: ThreadId.make("other") },
        { ...scope.thread, providerInstanceId: ProviderInstanceId.make("other") },
      ])
        expect(yield* broker.actionStatus({ ...scope, thread }, lookup)).toEqual({
          state: "unknown",
        });
      // The callback also grants access to a later agent that inherited this same live tab.
      const successor = { ...scope, thread: { ...scope.thread, providerSessionId: "successor" } };
      expect(
        yield* broker.invokeAction({ ...request, scope: successor }).pipe(Effect.flip),
      ).toMatchObject({ code: "action_id_conflict" });
      expect(sent).toBe(1);
    }),
);

it.effect("a full tab refuses new IDs, remembers the oldest and accepts ordinary calls", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const ledger = new ActionReceipts(() => true);
    const connected = yield* Deferred.make<void>();
    const events = yield* broker.connect(
      { clientId, environmentId: scope.environmentId },
      { actionReceipts: ledger },
    );
    let sent = 0;
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      sent++;
      ledger.begin(event.request);
      ledger.finish(event.request, { ok: true });
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const request = {
      scope,
      tabId: lookup.tabId,
      operation: "press" as const,
      input: { key: "Enter" },
    };
    const send = (actionId: string) => broker.invokeAction({ ...request, actionId });
    for (let i = 0; i < 1024; i++) yield* send(String(i));
    expect(yield* send("overflow").pipe(Effect.flip)).toMatchObject({
      code: "action_receipts_full",
    });
    expect(yield* send("0")).toEqual({ receipt: { state: "completed" } });
    expect(sent).toBe(1024);
    yield* broker.invoke(request);
    expect(sent).toBe(1025);
    ledger.close(scope.thread.threadId, lookup.tabId);
    expect(yield* broker.actionStatus(scope, { ...lookup, actionId: "0" })).toEqual({
      state: "unknown",
    });
  }),
);

it.effect(
  "a host without receipt support still handles legacy calls and never sees an identified action",
  () =>
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const connected = yield* Deferred.make<void>();
      const events = yield* broker.connect({ clientId, environmentId: scope.environmentId });
      const requests: PreviewAutomationRequest[] = [];
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests.push(event.request);
        return broker.respond({
          clientId,
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
      const request = {
        scope,
        tabId: lookup.tabId,
        operation: "click" as const,
        input: { x: 1, y: 2 },
      };
      expect(
        yield* broker.invokeAction({ ...request, actionId: lookup.actionId }).pipe(Effect.flip),
      ).toMatchObject({ code: "action_tab_unavailable" });
      expect(yield* broker.actionStatus(scope, lookup)).toEqual({ state: "unknown" });
      yield* broker.invoke(request);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.input).toEqual(request.input);
    }),
);

it.effect("receipt cancellation at reservation cannot leave an action running", () =>
  Effect.gen(function* () {
    const ledger = new ActionReceipts(() => true);
    const target = {
      ...lookup,
      threadId: "thread",
      agentSessionId: "agent",
      providerInstanceId: "instance",
    };
    const pending = yield* Effect.withFiber((fiber) =>
      ledger.run(target, "click", {}, () => {
        queueMicrotask(() => fiber.interruptUnsafe());
        return Effect.never;
      }),
    ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1), Effect.forkScoped);
    yield* Fiber.await(pending);
    expect(ledger.read(target)).toEqual({ state: "not_started" });
  }),
);
