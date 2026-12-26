import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS, WsSubscribeServerConfigRpc } from "@t3tools/contracts/rpc";
import { ServerConfig, type ServerConfig as ServerConfigType } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { toServerClock } from "../../clock.ts";
import { PrimaryConnectionTarget, type PreparedConnection } from "../../connection/model.ts";
import * as RpcSession from "../../rpc/session.ts";

type SocketEventType = "open" | "message" | "close" | "error";
type SocketEvent = {
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
  readonly type: SocketEventType;
};
type SocketListener = (event: SocketEvent) => void;

class TestWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = TestWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly url: string;
  readonly sentChanges: Queue.Queue<void>;
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();

  constructor(url: string, sentChanges: Queue.Queue<void>) {
    this.url = url;
    this.sentChanges = sentChanges;
  }

  addEventListener(type: SocketEventType, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(data);
    Queue.offerUnsafe(this.sentChanges, undefined);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === TestWebSocket.CLOSED) {
      return;
    }
    this.readyState = TestWebSocket.CLOSED;
    this.emit("close", { code, reason, type: "close" });
  }

  open() {
    this.readyState = TestWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: string) {
    this.emit("message", { data, type: "message" });
  }

  private emit(type: SocketEventType, event: SocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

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
  socketUrl: "wss://environment.example.test/ws?wsTicket=test",
  httpAuthorization: null,
  target: TARGET,
};

const SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: {
      os: "darwin",
      arch: "arm64",
    },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  payload: Schema.Unknown,
  tag: Schema.String,
});
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isRpcRequest = Schema.is(RpcRequest);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamExit = Schema.encodeSync(
  Schema.toCodecJson(
    Schema.Exit(Schema.Void, WsSubscribeServerConfigRpc.successSchema.error, Schema.Defect()),
  ),
);
const ENCODED_SERVER_CONFIG = encodeServerConfig(SERVER_CONFIG);
const makeFactory = Effect.fn("TestRpcSessionFactory.make")(function* (
  options: RpcSession.RpcSessionOptions = {},
) {
  const sentChanges = yield* Queue.unbounded<void>();
  const sockets = Object.assign([] as TestWebSocket[], { changes: yield* Queue.unbounded<void>() });
  const layerConstructor = Layer.succeed(Socket.WebSocketConstructor, (url) => {
    const socket = new TestWebSocket(url, sentChanges);
    sockets.push(socket);
    Queue.offerUnsafe(sockets.changes, undefined);
    return socket as unknown as globalThis.WebSocket;
  });
  const layer = RpcSession.layer(options).pipe(Layer.provide(layerConstructor));
  const factory = yield* RpcSession.RpcSessionFactory.pipe(Effect.provide(layer));
  return { factory, sockets };
});

const awaitSocket = Effect.fn("TestRpcSessionFactory.awaitSocket")(function* (
  sockets: ReadonlyArray<TestWebSocket> & { readonly changes: Queue.Queue<void> },
  index = 0,
) {
  for (;;) {
    const socket = sockets[index];
    if (socket) {
      return socket;
    }
    yield* Queue.take(sockets.changes);
  }
});

const awaitRequest = Effect.fn("TestRpcSessionFactory.awaitRequest")(function* (
  socket: TestWebSocket,
  index = 0,
) {
  for (;;) {
    const request = socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)[index];
    if (request) {
      return request;
    }
    yield* Queue.take(socket.sentChanges);
  }
});

const completeInitialConfig = Effect.fn("TestRpcSessionFactory.completeInitialConfig")(function* (
  socket: TestWebSocket,
  config: unknown = ENCODED_SERVER_CONFIG,
  payload: unknown = {},
) {
  const request = yield* awaitRequest(socket);
  expect(request).toMatchObject({
    _tag: "Request",
    tag: WS_METHODS.subscribeServerConfig,
    payload: { ...(payload as object), workspaceSnapshotsOnDemand: true },
  });
  socket.serverMessage(
    encodeJson({
      _tag: "Chunk",
      requestId: request.id,
      values: [{ version: 1, type: "snapshot", config }],
    }),
  );
});

describe("Jones RPC session stream isolation", () => {
  it.effect("answers a health probe while an unrelated stream consumer is stalled", () => {
    const scheduler = new Scheduler.MixedScheduler("sync");
    const dispatcher = scheduler.makeDispatcher();

    return Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(readyFiber);

      const consuming = yield* Deferred.make<void>();
      const releaseConsumer = yield* Deferred.make<void>();
      let consumed = 0;
      const streamFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({}).pipe(
        Stream.runForEach(() =>
          Effect.gen(function* () {
            consumed += 1;
            yield* Deferred.succeed(consuming, undefined);
            yield* Deferred.await(releaseConsumer);
          }),
        ),
        Effect.forkChild,
      );
      const streamRequest = yield* awaitRequest(socket, 1);
      const snapshot = { version: 1, type: "snapshot", config: ENCODED_SERVER_CONFIG };
      socket.serverMessage(
        encodeJson({
          _tag: "Chunk",
          requestId: streamRequest.id,
          values: Array.from({ length: 64 }, () => snapshot),
        }),
      );
      yield* Deferred.await(consuming);

      const probeFiber = yield* Effect.forkChild(session.probe);
      const probeRequest = yield* awaitRequest(socket, 2);
      expect(probeRequest).toMatchObject({ tag: WS_METHODS.serverProbe });
      socket.serverMessage(
        encodeJson({
          _tag: "Exit",
          requestId: probeRequest.id,
          exit: { _tag: "Success", value: {} },
        }),
      );

      // All protocol and request fibers share this dispatcher, so pending work
      // cannot explain a missing reply after it has been flushed.
      dispatcher.flush();
      const probeWhileStalled = probeFiber.pollUnsafe();
      expect(consumed).toBe(1);
      expect(streamFiber.pollUnsafe()).toBeUndefined();

      yield* Deferred.succeed(releaseConsumer, undefined);
      dispatcher.flush();
      const probeAfterRelease = probeFiber.pollUnsafe();
      yield* Fiber.interrupt(streamFiber);

      // Prove the injected reply and stream are valid before checking isolation.
      expect(consumed).toBe(64);
      expect(probeAfterRelease?._tag).toBe("Success");
      expect(probeWhileStalled?._tag).toBe("Success");
    }).pipe(
      Effect.scoped,
      Effect.provideService(Scheduler.Scheduler, {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      }),
      Effect.provide(TestClock.layer()),
    );
  });

  it.effect.each(["completed", "cancelled", "overflowed"] as const)(
    "isolates a stalled stream with eight pending chunks when it is %s",
    (outcome) => {
      const scheduler = new Scheduler.MixedScheduler("sync");
      const dispatcher = scheduler.makeDispatcher();

      return Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket);
        yield* Fiber.join(readyFiber);

        const consuming = yield* Deferred.make<void>();
        const releaseConsumer = yield* Deferred.make<void>();
        const received: string[] = [];
        const streamFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({}).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "snapshot") received.push(event.config.cwd);
              yield* Deferred.succeed(consuming, undefined);
              yield* Deferred.await(releaseConsumer);
            }),
          ),
          Effect.exit,
          Effect.forkChild,
        );
        const streamRequest = yield* awaitRequest(socket, 1);
        const isControl = Schema.is(
          Schema.Struct({
            _tag: Schema.Literals(["Ack", "Interrupt"]),
            requestId: Schema.Union([Schema.String, Schema.Number]),
          }),
        );
        const controlMessages = () =>
          socket.sent
            .map((value) => decodeJson(value))
            .filter(isControl)
            .filter((message) => message.requestId === streamRequest.id);
        const sendChunk = (indices: number[]) =>
          socket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: streamRequest.id,
              values: indices.map((index) => ({
                version: 1,
                type: "snapshot",
                config: { ...ENCODED_SERVER_CONFIG, cwd: `/snapshot-${index}` },
              })),
            }),
          );
        const finishStream = () =>
          socket.serverMessage(
            encodeJson({
              _tag: "Exit",
              requestId: streamRequest.id,
              exit: encodeServerConfigStreamExit(Exit.void),
            }),
          );

        sendChunk(Array.from({ length: 64 }, (_, index) => index));
        yield* Deferred.await(consuming);
        for (let index = 64; index < 71; index += 1) sendChunk([index]);
        dispatcher.flush();
        expect(received).toEqual(["/snapshot-0"]);
        expect(controlMessages()).toEqual([]);

        if (outcome === "completed") {
          finishStream();
        } else if (outcome === "cancelled") {
          yield* Fiber.interrupt(streamFiber);
          sendChunk([71]);
          finishStream();
        } else {
          sendChunk([71]);
        }
        dispatcher.flush();
        expect(controlMessages().map((message) => message._tag)).toEqual(
          outcome === "completed" ? [] : ["Interrupt"],
        );

        const probeFiber = yield* Effect.forkChild(session.probe);
        const probeRequest = yield* awaitRequest(socket, 2);
        expect(probeRequest.tag).toBe(WS_METHODS.serverProbe);
        socket.serverMessage(
          encodeJson({
            _tag: "Exit",
            requestId: probeRequest.id,
            exit: { _tag: "Success", value: {} },
          }),
        );
        dispatcher.flush();
        expect(probeFiber.pollUnsafe()?._tag).toBe("Success");
        expect(received).toEqual(["/snapshot-0"]);

        yield* Deferred.succeed(releaseConsumer, undefined);
        dispatcher.flush();
        if (outcome === "cancelled") {
          expect(streamFiber.pollUnsafe()).toBeDefined();
          expect(received).toEqual(["/snapshot-0"]);
          expect(controlMessages().map((message) => message._tag)).toEqual(["Interrupt"]);
          return;
        }

        const result = streamFiber.pollUnsafe();
        expect(result?._tag).toBe("Success");
        if (result?._tag !== "Success") return;
        if (outcome === "completed") {
          expect(result.value._tag).toBe("Success");
          expect(received).toEqual(Array.from({ length: 71 }, (_, index) => `/snapshot-${index}`));
          expect(controlMessages().map((message) => message._tag)).toEqual(
            Array.from({ length: 8 }, () => "Ack"),
          );
        } else {
          expect(result.value._tag).toBe("Failure");
          if (Exit.isFailure(result.value)) {
            expect(Cause.pretty(result.value.cause)).toContain(
              "RPC stream exceeded its pending response limit",
            );
          }
          expect(received.length).toBeLessThan(64);
          expect(controlMessages().map((message) => message._tag)).toEqual(["Interrupt"]);
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(Scheduler.Scheduler, {
          executionMode: "sync",
          shouldYield: () => false,
          makeDispatcher: () => dispatcher,
        }),
        Effect.provide(TestClock.layer()),
      );
    },
  );

  it.effect("aborts a saturated stream immediately on a local protocol error", () => {
    const scheduler = new Scheduler.MixedScheduler("sync");
    const dispatcher = scheduler.makeDispatcher();

    return Effect.gen(function* () {
      const group = RpcGroup.make(
        Rpc.make("subscribe", { success: Schema.Number, stream: true }),
        Rpc.make("probe", { success: Schema.Number }),
      );
      let receive!: (message: RpcMessage.FromServerEncoded) => Effect.Effect<void>;
      const sent: RpcMessage.FromClientEncoded[] = [];
      const protocol = RpcClient.Protocol.of({
        run: (_clientId, onMessage) =>
          Effect.gen(function* () {
            receive = onMessage;
            return yield* Effect.never;
          }),
        send: (_clientId, message) =>
          Effect.sync(() => {
            sent.push(message);
          }),
        supportsAck: true,
        supportsTransferables: false,
        codecFor: RpcSerialization.json.codecFor,
      });
      const client = yield* RpcClient.make(group).pipe(
        Effect.provideService(RpcClient.Protocol, protocol),
      );
      const queue = yield* client.subscribe(undefined, { asQueue: true, streamBufferSize: 1 });
      dispatcher.flush();
      const request = sent.find((message) => message._tag === "Request");
      expect(request?._tag).toBe("Request");
      if (request?._tag !== "Request") return;

      const consuming = yield* Deferred.make<void>();
      const releaseConsumer = yield* Deferred.make<void>();
      const received: number[] = [];
      const consumer = yield* Stream.fromQueue(queue).pipe(
        Stream.runForEach((value) =>
          Effect.gen(function* () {
            received.push(value);
            yield* Deferred.succeed(consuming, undefined);
            yield* Deferred.await(releaseConsumer);
          }),
        ),
        Effect.exit,
        Effect.forkChild,
      );
      yield* receive({
        _tag: "Chunk",
        requestId: request.id,
        values: [0, ...Array.from({ length: 63 }, (_, index) => index + 1)],
      });
      yield* Deferred.await(consuming);
      for (let index = 64; index < 71; index += 1) {
        yield* receive({ _tag: "Chunk", requestId: request.id, values: [index] });
      }
      dispatcher.flush();
      expect(received).toEqual([0]);
      expect(yield* Queue.size(queue)).toBe(1);
      expect(sent.filter((message) => message._tag === "Ack")).toEqual([]);

      const affectedProbe = yield* client.probe().pipe(Effect.exit, Effect.forkChild);
      dispatcher.flush();
      expect(sent.some((message) => message._tag === "Request" && message.tag === "probe")).toBe(
        true,
      );
      const protocolError = new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "Synthetic local protocol failure",
          cause: new Error("Synthetic parser failure"),
        }),
      });
      yield* receive({ _tag: "ClientProtocolError", error: protocolError });
      dispatcher.flush();
      expect(consumer.pollUnsafe()).toBeUndefined();
      expect(received).toEqual([0]);
      const failedProbe = affectedProbe.pollUnsafe();
      expect(failedProbe?._tag).toBe("Success");
      if (failedProbe?._tag !== "Success") return;
      expect(failedProbe.value._tag).toBe("Failure");
      if (Exit.isFailure(failedProbe.value)) {
        expect(Cause.squash(failedProbe.value.cause)).toBe(protocolError);
      }
      expect(queue.state._tag).not.toBe("Open");

      // The error must release delivery resources while the client scope stays open.
      const probe = yield* client.probe().pipe(Effect.forkChild);
      dispatcher.flush();
      const probeRequest = sent.findLast(
        (message) => message._tag === "Request" && message.tag === "probe",
      );
      expect(probeRequest?._tag).toBe("Request");
      if (probeRequest?._tag !== "Request") return;
      yield* receive({
        _tag: "Exit",
        requestId: probeRequest.id,
        exit: { _tag: "Success", value: 42 },
      });
      dispatcher.flush();
      expect(probe.pollUnsafe()).toEqual(Exit.succeed(42));

      yield* Deferred.succeed(releaseConsumer, undefined);
      const result = yield* Fiber.join(consumer);
      expect(result._tag).toBe("Failure");
      if (Exit.isFailure(result)) {
        expect(Cause.squash(result.cause)).toBe(protocolError);
      }
      expect(received).toEqual([0, 1]);
      expect(sent.filter((message) => message._tag === "Ack")).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(Scheduler.Scheduler, {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      }),
      Effect.provide(TestClock.layer()),
    );
  });

  it.effect("accepts synchronous ACK replenishment of an eight-chunk stream window", () => {
    const scheduler = new Scheduler.MixedScheduler("sync");
    const dispatcher = scheduler.makeDispatcher();

    return Effect.gen(function* () {
      const group = RpcGroup.make(Rpc.make("subscribe", { success: Schema.Number, stream: true }));
      const requestId = RpcMessage.RequestId(1);
      let write!: (
        message: RpcMessage.FromServer<RpcGroup.Rpcs<typeof group>>,
      ) => Effect.Effect<void>;
      let acknowledgements = 0;
      const interrupts: unknown[] = [];
      const rpc = yield* RpcClient.makeNoSerialization(group, {
        generateRequestId: () => requestId,
        supportsAck: true,
        onFromClient: ({ message }) =>
          Effect.suspend(() => {
            if (message._tag === "Interrupt") interrupts.push(message);
            if (message._tag !== "Ack") return Effect.void;
            acknowledgements += 1;
            if (acknowledgements !== 1) return Effect.void;
            // This callback replenishes the sender window before ACK returns.
            return write({ _tag: "Chunk", clientId: 0, requestId, values: [71] }).pipe(
              Effect.andThen(write({ _tag: "Exit", clientId: 0, requestId, exit: Exit.void })),
            );
          }),
      });
      write = rpc.write;
      const queue = yield* rpc.client.subscribe(undefined, { asQueue: true, streamBufferSize: 1 });
      yield* write({
        _tag: "Chunk",
        clientId: 0,
        requestId,
        values: [0, ...Array.from({ length: 63 }, (_, index) => index + 1)],
      });
      for (let index = 64; index < 71; index += 1) {
        yield* write({ _tag: "Chunk", clientId: 0, requestId, values: [index] });
      }
      dispatcher.flush();
      expect(acknowledgements).toBe(0);
      expect(interrupts).toEqual([]);
      expect(yield* Queue.size(queue)).toBe(1);

      const consumer = yield* Stream.fromQueue(queue).pipe(Stream.runCollect, Effect.forkChild);
      dispatcher.flush();
      const result = consumer.pollUnsafe();
      expect(result?._tag).toBe("Success");
      if (result?._tag === "Success") {
        expect(result.value).toEqual(Array.from({ length: 72 }, (_, index) => index));
      }
      expect(acknowledgements).toBe(9);
      expect(interrupts).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(Scheduler.Scheduler, {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      }),
      Effect.provide(TestClock.layer()),
    );
  });

  it.effect("preserves synchronous stream backpressure for non-ACK transports", () => {
    const scheduler = new Scheduler.MixedScheduler("sync");
    const dispatcher = scheduler.makeDispatcher();

    return Effect.gen(function* () {
      const group = RpcGroup.make(Rpc.make("subscribe", { success: Schema.Number, stream: true }));
      const requestId = RpcMessage.RequestId(1);
      const controls: unknown[] = [];
      const rpc = yield* RpcClient.makeNoSerialization(group, {
        generateRequestId: () => requestId,
        supportsAck: false,
        onFromClient: ({ message }) =>
          Effect.sync(() => {
            if (message._tag !== "Request") controls.push(message);
          }),
      });
      const queue = yield* rpc.client.subscribe(undefined, { asQueue: true, streamBufferSize: 1 });
      const writer = yield* rpc
        .write({
          _tag: "Chunk",
          clientId: 0,
          requestId,
          values: [1, 2, 3],
        })
        .pipe(Effect.forkChild);
      dispatcher.flush();
      expect(writer.pollUnsafe()).toBeUndefined();
      expect(yield* Queue.size(queue)).toBe(1);

      const consumer = yield* Stream.fromQueue(queue).pipe(Stream.runCollect, Effect.forkChild);
      dispatcher.flush();
      expect(writer.pollUnsafe()?._tag).toBe("Success");
      yield* rpc.write({ _tag: "Exit", clientId: 0, requestId, exit: Exit.void });
      dispatcher.flush();
      const result = consumer.pollUnsafe();
      expect(result?._tag).toBe("Success");
      if (result?._tag === "Success") expect(result.value).toEqual([1, 2, 3]);
      expect(controls).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(Scheduler.Scheduler, {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      }),
      Effect.provide(TestClock.layer()),
    );
  });
});

const LEGACY_SERVER_CONFIG = {
  ...ENCODED_SERVER_CONFIG,
  environment: {
    ...ENCODED_SERVER_CONFIG.environment,
    capabilities: {
      repositoryIdentity: true,
    },
  },
};

it.effect.each([
  { capability: true, outcome: "success" },
  { capability: true, outcome: "failure" },
  { capability: false, outcome: "success" },
  { capability: false, outcome: "failure" },
])(
  "identifies the environment on a parentless $outcome probe span with capability=$capability",
  ({ capability, outcome }) =>
    Effect.gen(function* () {
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(
        socket,
        capability ? ENCODED_SERVER_CONFIG : LEGACY_SERVER_CONFIG,
      );
      yield* Fiber.join(readyFiber);

      const probeFiber = yield* session.probe.pipe(
        Effect.withTracer(tracer),
        Effect.exit,
        Effect.forkChild,
      );
      const probeRequest = yield* awaitRequest(socket, 1);
      expect(probeRequest.tag).toBe(
        capability ? WS_METHODS.serverProbe : WS_METHODS.serverGetConfig,
      );
      if (outcome === "success") {
        socket.serverMessage(
          encodeJson({
            _tag: "Exit",
            requestId: probeRequest.id,
            exit: { _tag: "Success", value: capability ? {} : LEGACY_SERVER_CONFIG },
          }),
        );
      } else {
        socket.close(1006, "Probe transport failure");
      }

      const result = yield* Fiber.join(probeFiber);
      expect(result._tag).toBe(outcome === "success" ? "Success" : "Failure");
      const probeSpans = spans.filter(
        (span) => span.name === "clientRuntime.connection.rpcSession.probe",
      );
      expect(probeSpans).toHaveLength(1);
      const span = probeSpans[0]!;
      expect(Option.isNone(span.parent)).toBe(true);
      expect(span.status).toMatchObject({
        _tag: "Ended",
        exit: { _tag: result._tag },
      });
      expect(span.attributes.get("connection.environment.id")).toBe(PREPARED.environmentId);
      expect(Array.from(span.attributes.values())).not.toContain(PREPARED.socketUrl);
    }).pipe(Effect.scoped),
);

it.effect("a probe reads the host's clock again", () =>
  Effect.gen(function* () {
    const { factory, sockets } = yield* makeFactory();
    const session = yield* factory.connect(PREPARED);
    const readyFiber = yield* Effect.forkChild(session.ready);
    const socket = yield* awaitSocket(sockets);
    socket.open();
    yield* completeInitialConfig(socket, {
      ...ENCODED_SERVER_CONFIG,
      serverTime: "1970-01-01T00:10:00.000Z",
    });
    yield* Fiber.join(readyFiber);
    expect(toServerClock(PREPARED.environmentId, 0)).toBe(600_000);

    // The host's clock is corrected while the connection stays open.
    const probeFiber = yield* Effect.forkChild(session.probe);
    const probeRequest = yield* awaitRequest(socket, 1);
    socket.serverMessage(
      encodeJson({
        _tag: "Exit",
        requestId: probeRequest.id,
        exit: { _tag: "Success", value: { serverTime: "1970-01-01T00:00:00.000Z" } },
      }),
    );
    yield* Fiber.join(probeFiber);
    expect(toServerClock(PREPARED.environmentId, 0)).toBe(0);
  }).pipe(Effect.scoped),
);
