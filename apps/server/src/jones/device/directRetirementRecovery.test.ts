import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as SshDeviceHost from "../../device/SshDeviceHost.ts";
import { DeviceDirectGrants } from "./DeviceDirectGrants.ts";

/**
 * A host whose SSH can go offline and whose gateways outlive the connection, as detached ones do.
 * `gateways` holds the generations that could still accept clients.
 */
const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped();
  const calls: Array<{ readonly mode: string; readonly generation: string | undefined }> = [];
  const gateways = new Set<string>();
  const statuses: string[] = [];
  const state = { online: true, refuseRetirement: false, maxGateways: 0, forwards: 0 };
  let owner = "";
  let generation = "";
  let dropForward = yield* Deferred.make<void>();

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
      const forwarding = command.args.includes("-L");
      let output = "t3-device-forwards-held\n";
      let code = state.online ? 0 : 255;
      if (forwarding) {
        state.forwards++;
        dropForward = yield* Deferred.make<void>();
      } else {
        const stdin = command.options.stdin;
        if (
          !stdin ||
          typeof stdin !== "object" ||
          !("stream" in stdin) ||
          !Stream.isStream(stdin.stream)
        )
          return yield* Effect.die("Missing script");
        const script = yield* stdin.stream.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (a, b) => a + b,
          ),
        );
        const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
        const requested = /const direct = .*"generation":"([^"]+)"/.exec(script)?.[1];
        owner = /const owner = "([^"]+)"/.exec(script)?.[1] ?? owner;
        calls.push({ mode, generation: requested });
        if (state.online && mode === "stop-direct") {
          if (state.refuseRetirement) code = 1;
          else if (requested) gateways.delete(requested);
        }
        if (state.online && mode === "start" && requested) {
          generation = requested;
          gateways.add(requested);
          state.maxGateways = Math.max(state.maxGateways, gateways.size);
        }
        output = JSON.stringify({
          nodePath: "/node",
          platforms: [{ platform: "ios", available: true }],
          hubPort: 1234,
          hubToken: "hub-token",
          helpers: { serveSimAxSettings: null, serveSimCli: null },
          ...(requested
            ? { directMedia: { gatewayPort: 2234, admissionPort: 2235, generation: requested } }
            : {}),
        });
      }
      const exitCode = (
        forwarding ? Deferred.await(dropForward).pipe(Effect.as(255)) : Effect.succeed(code)
      ).pipe(Effect.map((value) => ChildProcessSpawner.ExitCode(value)));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode(code === 0 ? output : "")),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode,
        exitStatus: exitCode.pipe(
          Effect.map((value) => ({ _tag: "Exited" as const, code: value })),
        ),
        isRunning: Effect.succeed(forwarding),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const host = yield* SshDeviceHost.make(
    { kind: "ssh", id: "mini", label: "Mini", target: "mini", directSshTarget: "laptop-mini" },
    undefined,
    (status) =>
      Effect.sync(() => {
        statuses.push(status);
      }),
    Effect.succeed(null),
  ).pipe(
    Effect.provideService(DeviceDirectGrants, {
      issue: () => Effect.succeed(null),
      admit: () => Effect.succeed({ _tag: "Denied" as const }),
    }),
    Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(request, Response.json({ owner, generation })),
        ),
      ),
    ),
  );
  return {
    host,
    calls,
    gateways,
    statuses,
    state,
    /** The network goes away under a live tunnel. */
    goOffline: Effect.suspend(() => {
      state.online = false;
      return Deferred.succeed(dropForward, undefined);
    }),
  };
});

const provide = Effect.provide(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer()),
);

/** Steps the clock so each retry's work runs before the next one is due. */
const elapse = (seconds: number) =>
  Effect.forEach(Array.from({ length: seconds }), () => TestClock.adjust("1 second"), {
    discard: true,
  });

it.effect("reconnects by itself after the host was offline while its gateway was retired", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const { host, calls, gateways, state } = fixture;
    const first = yield* host.ensureReady(() => Effect.void);
    const firstGeneration = first.directMedia!.generation;

    yield* fixture.goOffline;
    yield* elapse(20);
    expect(yield* host.current).toBeNull();
    // Still owed: the gateway kept running on the host.
    expect([...gateways]).toEqual([firstGeneration]);

    state.online = true;
    calls.splice(0);
    yield* elapse(30);

    const second = yield* host.current;
    expect(second?.directMedia?.generation).toBeDefined();
    expect(second?.directMedia?.generation).not.toBe(firstGeneration);
    // The old gateway is retired under its own generation before a new one starts.
    expect(calls).toEqual([
      { mode: "stop-direct", generation: firstGeneration },
      { mode: "start", generation: second?.directMedia?.generation },
    ]);
    expect(state.maxGateways).toBe(1);
    expect(fixture.statuses.at(-1)).toBe("ready");
    yield* host.stop;
    expect(gateways.size).toBe(0);
  }).pipe(Effect.scoped, provide),
);

it.effect("backs off while retirement keeps failing and starts nothing meanwhile", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const { host, calls, state } = fixture;
    yield* host.ensureReady(() => Effect.void);
    calls.splice(0);

    yield* fixture.goOffline;
    yield* elapse(600);
    // At once, then after 1, 2, 4, 8 and 16 seconds, then every 30 seconds.
    expect(calls.length).toBeGreaterThan(15);
    expect(calls.length).toBeLessThan(30);
    expect(new Set(calls.map(({ mode }) => mode))).toEqual(new Set(["stop-direct"]));
    expect(new Set(calls.map(({ generation }) => generation)).size).toBe(1);
    expect(state.forwards).toBe(1);

    // Turning the host off ends the retries.
    yield* host.stop;
    calls.splice(0);
    yield* elapse(60);
    expect(calls).toEqual([]);
  }).pipe(Effect.scoped, provide),
);

it.effect(
  "starts no gateway or proxy tunnel while a reachable host cannot confirm retirement",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const { host, calls, state } = fixture;
      const first = yield* host.ensureReady(() => Effect.void);
      state.refuseRetirement = true;
      yield* fixture.goOffline;
      state.online = true;
      yield* elapse(60);
      calls.splice(0);

      // An explicit retry settles the debt first too, and reports the failure.
      const refused = yield* host.ensureReady(() => Effect.void).pipe(Effect.flip);
      expect(refused).toMatchObject({ step: "retiring direct gateway" });
      expect(calls.map(({ mode }) => mode)).toEqual(["probe", "stop-direct"]);
      expect(state.forwards).toBe(1);

      state.refuseRetirement = false;
      calls.splice(0);
      const ready = yield* host.ensureReady(() => Effect.void);
      expect(ready.directMedia?.generation).not.toBe(first.directMedia?.generation);
      expect(calls.map(({ mode }) => mode)).toEqual(["probe", "stop-direct", "start"]);
      // The background loop sees the connection and ends without connecting again.
      yield* elapse(60);
      expect(state.forwards).toBe(2);
      expect(state.maxGateways).toBe(1);
      yield* host.stop;
    }).pipe(Effect.scoped, provide),
);
