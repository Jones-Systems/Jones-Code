// oxlint-disable effecttsgo/node-builtin-import -- A real loopback hub proves which requests carry its token.
import { expect, it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Net from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as DeviceHubProxy from "../../device/DeviceHubProxy.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as SshDeviceHost from "../../device/SshDeviceHost.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { DeviceDirectGrants } from "./DeviceDirectGrants.ts";

const HUB_TOKEN = "fixture-hub-token";
const PHONE = {
  id: "phone",
  name: "Phone",
  version: "iOS 27.0",
  platform: "ios",
  booted: true,
  physical: false,
} as const;

const noDirectGrants: DeviceDirectGrants["Service"] = {
  issue: () => Effect.succeed(null),
  admit: () => Effect.succeed({ _tag: "Denied" }),
};

/** A hub started with --require-token: only /readyz answers without the token. */
const listenHub = (port: number, refused: string[]) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const authorized = (request: NodeHttp.IncomingMessage) => {
        if (request.headers.authorization === `Bearer ${HUB_TOKEN}`) return true;
        refused.push(request.url ?? "");
        return false;
      };
      const server = NodeHttp.createServer((request, response) => {
        if (request.url === "/readyz") return response.end("ok");
        if (!authorized(request)) {
          response.writeHead(401);
          return response.end();
        }
        response.setHeader("content-type", "application/json");
        if (request.url === "/api/devices")
          return response.end(JSON.stringify({ simulators: [PHONE], emulators: [] }));
        if (request.url === "/vendor/serve-sim/grid/api/start")
          return response.end(JSON.stringify({ ok: true }));
        response.setHeader("content-type", "application/octet-stream");
        response.end("frame");
      });
      const sockets = new NodeWS.WebSocketServer({ noServer: true });
      server.on("upgrade", (request, socket: NodeNet.Socket, head) => {
        if (!authorized(request)) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        sockets.handleUpgrade(request, socket, head, (client) => {
          client.on("message", (data, binary) => client.send(data, { binary }));
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      return { server, sockets };
    }),
    ({ server, sockets }) =>
      Effect.promise(async () => {
        for (const client of sockets.clients) client.terminate();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }),
  );

const makeHost = Effect.fn("makeHost")(function* (hubToken: string | undefined) {
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const refused: string[] = [];
  const sshArgs: string[] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
      const args = command.args.map(String);
      sshArgs.push(...args);
      const forward = args.indexOf("-L");
      const forwarding = forward !== -1;
      // The hub itself listens where ssh would forward its port.
      if (forwarding) yield* listenHub(Number(args[forward + 1]!.split(":")[1]), refused);
      const output = forwarding
        ? "t3-device-forwards-held\n"
        : JSON.stringify({
            nodePath: "/node",
            platforms: [
              { platform: "ios", available: true },
              { platform: "android", available: false, reason: "No SDK" },
            ],
            hubPort: 1234,
            ...(hubToken === undefined ? {} : { hubToken }),
            helpers: { serveSimAxSettings: null, serveSimCli: null },
          });
      const code = ChildProcessSpawner.ExitCode(0);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode(output)),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: forwarding ? Effect.never : Effect.succeed(code),
        exitStatus: forwarding ? Effect.never : Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(forwarding),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const host = yield* SshDeviceHost.make({
    kind: "ssh",
    id: "test",
    label: "Test",
    target: "test.example",
  }).pipe(
    Effect.provideService(DeviceDirectGrants, noDirectGrants),
    Effect.provide(
      Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer, FetchHttpClient.layer),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  return { host, refused, sshArgs };
});

it.live("lists, opens and streams through an SSH host whose hub requires its token", () =>
  Effect.gen(function* () {
    const { host, refused, sshArgs } = yield* makeHost(HUB_TOKEN);
    const devices = yield* DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
      Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true })),
    );
    // Collected together so one unauthenticated path does not hide the others.
    const listed = yield* devices.readiness(host.id).pipe(
      Effect.andThen(devices.list),
      Effect.map((state) => state.devices.map((device) => device.id)),
      Effect.result,
    );
    const attached = yield* (yield* devices.readiness(host.id)).devices
      .attach(PHONE)
      .pipe(Effect.result);
    const opened = yield* devices
      .open({
        threadId: ThreadId.make("thread"),
        hostId: host.id,
        deviceId: PHONE.id,
        platform: "ios",
      })
      .pipe(Effect.result);

    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ssh-hub-auth-" })),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(DeviceHubProxy.layer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0 })),
        Layer.provideMerge(layerAuth),
        Layer.provideMerge(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(DeviceDirectGrants, noDirectGrants)),
        Layer.provide(Layer.succeed(DeviceService.DeviceService, devices)),
      ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const http = Context.get(services, HttpClient.HttpClient);
    const { ticket } = yield* auth.issueWebSocketTicket(yield* auth.issueSession());
    const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
    const proxy = `${origin}/api/device-hub`;
    const query = `hostId=${host.id}&wsTicket=${encodeURIComponent(Redacted.value(ticket))}`;

    const responses = yield* Effect.forEach(
      [
        "/vendor/serve-sim/helper/phone/stream.avcc",
        "/vendor/serve-sim/helper/phone/stream.mjpeg",
        "/vendor/serve-sim/helper/phone/config",
        "/vendor/serve-emu/health",
      ],
      (path) =>
        http
          .get(`${proxy}${path}?${query}`)
          .pipe(
            Effect.flatMap((response) =>
              Effect.map(response.text, (body) => ({ path, status: response.status, body })),
            ),
          ),
    );
    const input = yield* Effect.promise(
      () =>
        new Promise<string>((resolve) => {
          const socket = new WebSocket(
            `${proxy.replace(/^http/, "ws")}/vendor/serve-sim/helper/ws?device=phone&${query}`,
          );
          socket.addEventListener("open", () => socket.send("tap"));
          socket.addEventListener("message", ({ data }) => {
            resolve(String(data));
            socket.close();
          });
          socket.addEventListener("close", () => resolve("closed"));
        }),
    );

    expect(refused).toEqual([]);
    expect(listed).toMatchObject({ _tag: "Success", success: [PHONE.id] });
    expect(attached._tag).toBe("Success");
    expect(opened).toMatchObject({ _tag: "Success", success: { deviceId: PHONE.id } });
    for (const response of responses)
      expect(response).toEqual({ path: response.path, status: 200, body: "frame" });
    expect(input).toBe("tap");
    // Other accounts on this machine can read process arguments.
    expect(sshArgs.join("\n")).not.toContain(HUB_TOKEN);
    // Clients receive this state.
    expect(JSON.stringify(yield* devices.state)).not.toContain(HUB_TOKEN);
    yield* host.stop;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "names the missing hub token instead of connecting to a hub that refuses every request",
  () =>
    Effect.gen(function* () {
      const { host, sshArgs } = yield* makeHost(undefined);
      const failure = yield* host.ensureReady(() => Effect.void).pipe(Effect.flip);
      expect(failure.message).toBe("Device host test failed while reading the device hub token.");
      expect(sshArgs).not.toContain("-L");
      expect(yield* host.current).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
