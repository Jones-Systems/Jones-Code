import {
  SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE,
  SERVER_EXIT_CODE_MANAGED_POLICY,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@t3tools/contracts/desktopBootstrap";
import { DesktopTelemetryControlMessage } from "@t3tools/contracts/resourceTelemetry";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import { SERVER_CHILD_SHUTDOWN_GRACE_MS } from "@t3tools/shared/jones/shutdownBudget";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creating layer owns the compiled custody fixture and its scratch tree.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fixture source and output paths are fixed beneath its owned root.
import * as NodePath from "node:path";
// The fixture uses the selected supported test interpreter.
import * as NodeProcess from "node:process";
// Resolves only the two canonical modules compiled by this fixture.
import * as NodeURL from "node:url";
import { build } from "vite-plus/pack";
// @ts-expect-error -- Existing owned native fixture helper has no declarations.
import * as IdentityFixture from "../../../../scripts/jones/updates/native-fixture-support.mjs";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import { refreshBackendPort } from "../jones/backendSupervision/backendPort.ts";
import {
  AppNapBlocker,
  type PowerSaveBlockerPort,
} from "../jones/backendAppNap/backendAppNapGuard.ts";
import { resolveTailscaleAdvertisedEndpoints } from "./tailscaleEndpointProvider.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";

const decodeDesktopBackendBootstrap = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendBootstrap),
);
const encodeDesktopTelemetryControl = Schema.encodeSync(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    t3Home: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    desktopTelemetryFd: 4,
    desktopTelemetryControlFd: 5,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
  preflightFailure: Option.none(),
};

const configWithObservability: DesktopBackendBootstrapValue = {
  ...baseConfig.bootstrap,
  tailscaleServeEnabled: true,
  desktopTelemetryFd: 4,
  otlpTracesUrl: "http://127.0.0.1:4318/v1/traces",
};

const readyLine = encodeDesktopTelemetryControl({ version: 1, type: "serverReady" });
const readyControlChannel: ChildProcessSpawner.ChildProcessHandle["getOutputFd"] = (fd) =>
  fd === 5 ? Stream.encodeText(Stream.make(`${readyLine}\n`)) : Stream.empty;

// WSL backends get their bootstrap on stdin and have no control channel, so readiness is polled.
const { desktopTelemetryControlFd: _controlFd, ...pollingBootstrap } = baseConfig.bootstrap;
const pollingConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  ...baseConfig,
  bootstrap: pollingBootstrap,
  bootstrapDelivery: "stdin",
};

function makeProcess(options?: {
  readonly stdout?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
  readonly kill?: ChildProcessSpawner.ChildProcessHandle["kill"];
  readonly getOutputFd?: ChildProcessSpawner.ChildProcessHandle["getOutputFd"];
}): ChildProcessSpawner.ChildProcessHandle {
  const exitCode = options?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: Stream.merge(options?.stdout ?? Stream.empty, options?.stderr ?? Stream.empty),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: options?.kill ?? (() => Effect.void),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: options?.getOutputFd ?? readyControlChannel,
    unref: Effect.succeed(Effect.void),
  });
}

function responseForRequest(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(request, new Response(null, { status }));
}

function layerHttpClient(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

const layerHealthyHttpClient = layerHttpClient((request) =>
  Effect.succeed(responseForRequest(request, 200)),
);

function decodeBootstrap(raw: string) {
  return decodeDesktopBackendBootstrap(raw);
}

interface MakeInstanceInput {
  readonly id?: DesktopBackendManager.BackendInstanceId;
  readonly spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLogShape>;
  readonly onReady?: Effect.Effect<void>;
  readonly onShutdown?: Effect.Effect<void>;
  readonly onStateDirOwned?: Effect.Effect<void>;
  readonly onMigrationProgress?: (
    progress: { current: number; total: number } | null,
  ) => Effect.Effect<void>;
  readonly onStartupFailure?: (
    failure: DesktopBackendManager.BackendStartupFailure,
  ) => Effect.Effect<void>;
  readonly onPreflightFailed?: (
    failure: DesktopBackendManager.PreflightFailure,
  ) => Effect.Effect<boolean>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
  readonly configResolve?: Effect.Effect<
    DesktopBackendManager.DesktopBackendStartConfig,
    PlatformError.PlatformError
  >;
  readonly desktopTelemetryStream?: Stream.Stream<Uint8Array>;
  readonly desktopTelemetryPublisher?: Partial<
    DesktopTelemetryPublisher.DesktopTelemetryPublisher["Service"]
  >;
  readonly pruneRuntimes?: (distro: string | null, runtimeId: string) => Effect.Effect<void>;
}

function makeTestInstance(input: MakeInstanceInput) {
  const stubLog: DesktopObservability.DesktopBackendOutputLogShape = {
    beginSession: () => Effect.void,
    writeOutputChunk: () => Effect.void,
    persistFailureSnapshot: () => Effect.void,
    persistFailure: () => Effect.void,
    discardSession: Effect.void,
    ...input.backendOutputLog,
  };
  const layerServices = Layer.mergeAll(
    FileSystem.layerNoop({
      exists: () => Effect.succeed(true),
    }),
    input.spawnerLayer,
    input.httpClientLayer ?? layerHealthyHttpClient,
    Layer.mock(NetService.NetService, {}),
    Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
      forInstance: () => Effect.succeed(stubLog),
    } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
    Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
      latest: Effect.succeedNone,
      changes: Stream.empty,
      encoded: input.desktopTelemetryStream ?? Stream.empty,
      handleControlForSource: () => Effect.void,
      removeControlSource: () => Effect.void,
      publishUpdateReport: () => Effect.void,
      updateRequests: Stream.empty,
      updateCommits: Stream.empty,
      updateCancellations: Stream.empty,
      ...input.desktopTelemetryPublisher,
    }),
    DesktopBrowserHost.layer,
    DesktopWslEnvironment.layerTest(
      input.pruneRuntimes === undefined ? {} : { pruneRuntimes: input.pruneRuntimes },
    ),
  );

  const instance = DesktopBackendManager.makeBackendInstance({
    id: input.id ?? DesktopBackendManager.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    configResolve: input.configResolve ?? Effect.succeed(input.config ?? baseConfig),
    ...(input.onReady ? { onReady: () => input.onReady! } : {}),
    ...(input.onShutdown ? { onShutdown: () => input.onShutdown! } : {}),
    ...(input.onStateDirOwned ? { onStateDirOwned: () => input.onStateDirOwned! } : {}),
    ...(input.onPreflightFailed ? { onPreflightFailed: input.onPreflightFailed } : {}),
    ...(input.onStartupFailure ? { onStartupFailure: input.onStartupFailure } : {}),
    ...(input.onMigrationProgress ? { onMigrationProgress: input.onMigrationProgress } : {}),
  });

  return instance.pipe(Effect.provide(layerServices));
}

// The driver captures the keeper directly. A finite child transfers only fixture
// pipe descriptors; it exits before the backend proceeds, leaving no orphan helper.
const coldPipeKeeper = String.raw`
import array, json, os, socket, sys
root = sys.argv[1]
server = socket.socket(socket.AF_UNIX)
# AF_UNIX paths are bounded independently of the task scratch path length.
server.bind('keeper.sock')
server.listen(1)
print('ready', flush=True)
connection, _ = server.accept()
fds = array.array('i')
try:
    _, ancillary, _, _ = connection.recvmsg(1, socket.CMSG_SPACE(2 * fds.itemsize))
    for level, kind, raw in ancillary:
        assert level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS
        fds.frombytes(raw[:len(raw) - len(raw) % fds.itemsize])
    assert len(fds) == 2
    connection.sendall(b'held')
    print('held', flush=True)
    sys.stdin.buffer.read(1)
finally:
    for fd in fds: os.close(fd)
    connection.close()
    server.close()
`;

const coldAdapterChild = String.raw`
import * as fs from 'node:fs';
import {spawn} from 'node:child_process';
const sender = spawn('python3', ['-c',
 'import array,socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendmsg([b"x"],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,array.array("i",[1,8]))]); assert s.recv(4)==b"held"; s.close()',
 'keeper.sock'], {stdio:['ignore',1,'pipe','ignore','ignore','ignore','ignore','ignore',8]});
sender.stderr.resume();
await new Promise((resolve,reject) => {sender.on('error',reject); sender.on('close',code => code===0 ? resolve() : reject(new Error('Descriptor sender failed')));});
const binding = JSON.parse(process.env.BINDING);
if(process.env.SCENARIO === 'early-failure') binding.transferId='9'.repeat(64);
fs.writeSync(8,JSON.stringify({protocol:1,binding,sequence:1,type:'READY',identity:{pid:process.pid,parentPid:process.ppid,uniqueId:'1',parentUniqueId:'2',pidVersion:1,uid:process.getuid()}})+'\n');
setInterval(()=>{},1000);
`;

// Appended only to the canonical module in this owned build. Production exports
// and the production private permit issuer remain unchanged and closed.
const coldFixturePermit = String.raw`
export const fixturePermit = Object.freeze({});
const fixtureRoot = NodeProcess.argv[3];
const fixtureBinding = {transactionId:'1'.repeat(64),transferId:'2'.repeat(64),handoffSha256:'3'.repeat(64),sourceSha:'4'.repeat(40),sourceTree:'5'.repeat(40),artifactSha256:'6'.repeat(64),bootSessionUuid:'00000000-0000-4000-8000-000000000001'};
coldPermits.set(fixturePermit, {executable:NodeProcess.execPath,args:[fixtureRoot+'/child.mjs'],cwd:fixtureRoot,
 env:{PATH:NodeProcess.env.PATH,HOME:fixtureRoot,TMPDIR:fixtureRoot,ROOT:fixtureRoot,SCENARIO:NodeProcess.argv[2],BINDING:JSON.stringify(fixtureBinding)},binding:fixtureBinding});
`;

const coldManagerHarness = String.raw`
import * as FixtureAssert from 'node:assert/strict';
import * as FixtureProcess from 'node:child_process';
import * as FixtureFS from 'node:fs';
import * as FixtureTimers from 'node:timers/promises';
import * as FixtureLayer from 'effect/Layer';
import * as FixtureDeferred from 'effect/Deferred';
import {fixturePermit} from '../jones/updates/jonesColdBackendCustody.ts';
const root=process.argv[3], scenario=process.argv[2];
const keeper=FixtureProcess.spawn('python3',[root+'/keeper.py',root],{cwd:root,stdio:['pipe','pipe','pipe']});
let keeperOutput='', keeperClosed=false;
keeper.stdout.on('data',chunk=>{keeperOutput+=chunk;}); keeper.stderr.resume();
const keeperDone=new Promise((resolve,reject)=>{keeper.once('error',reject);keeper.once('close',()=>{keeperClosed=true;resolve();});});
let instance, retained, program, cancellation=false, cleanupRunning;
const until=async(test)=>{const deadline=Date.now()+10000;while(!test()){if(Date.now()>deadline)throw new Error('Fixture deadline');await FixtureTimers.setTimeout(5);}};
const cleanup=()=>cleanupRunning ??= (async()=>{
 retained ??= retainedColdRuns.get(PRIMARY_INSTANCE_ID);
 keeper.stdin.end('x');
 await Promise.race([keeperDone,FixtureTimers.setTimeout(1000)]);
 if(!keeperClosed){keeper.kill('SIGKILL');await keeperDone;}
 if(retained?.owner){await retained.stop();await until(()=>retained.owner.observe().settled);retained.scopeFinalized=true;retained.reconcile();}
 FixtureFS.writeFileSync(root+'/settled.json',JSON.stringify({settled:keeperClosed && (!retained?.owner || retained.result?.settled===true)}));
})();
const cancel=()=>{if(cancellation)return;cancellation=true;void (async()=>{if(program)await Effect.runPromise(Fiber.interrupt(program));await cleanup();})().finally(()=>{process.exitCode=143;});};
process.on('SIGTERM',cancel);process.on('SIGINT',cancel);
try {
 await until(()=>keeperOutput.includes('ready'));
 if(cancellation)throw new Error('Cancelled before backend launch');
 let resolves=0, warmSpawns=0;
 const config={executablePath:process.execPath,args:[],entryPath:root+'/child.mjs',cwd:root,env:{},
  bootstrap:{mode:'desktop',noBrowser:true,port:3773,t3Home:root,host:'127.0.0.1',desktopBootstrapToken:'fixture',tailscaleServeEnabled:false,tailscaleServePort:443,desktopTelemetryFd:4,desktopTelemetryControlFd:5,desktopBrowserFd:6,desktopBrowserControlFd:7},
  bootstrapDelivery:'fd3',extendEnv:false,httpBaseUrl:new URL('http://127.0.0.1:3773'),captureOutput:true,preflightFailure:Option.none(),jonesColdBackendPermit:fixturePermit};
 const spec={id:PRIMARY_INSTANCE_ID,label:Effect.succeed('fixture'),configResolve:Effect.sync(()=>{resolves++;return config;})};
 const log={beginSession:()=>Effect.void,writeOutputChunk:()=>Effect.void,persistFailureSnapshot:()=>Effect.void,persistFailure:()=>Effect.void,discardSession:Effect.void};
 const services=FixtureLayer.mergeAll(
  FileSystem.layerNoop({exists:()=>Effect.succeed(true)}),
  FixtureLayer.succeed(ChildProcessSpawner.ChildProcessSpawner,ChildProcessSpawner.make(()=>Effect.sync(()=>{warmSpawns++;throw new Error('Unexpected warm spawn');}))),
  FixtureLayer.succeed(HttpClient.HttpClient,HttpClient.make(()=>Effect.never)),
  FixtureLayer.succeed(NetService.NetService,{}),
  FixtureLayer.succeed(DesktopObservability.DesktopBackendOutputLogFactory,{forInstance:()=>Effect.succeed(log)}),
  FixtureLayer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher,{latest:Effect.succeedNone,changes:Stream.empty,encoded:Stream.empty,handleControlForSource:()=>Effect.void,removeControlSource:()=>Effect.void,publishUpdateReport:()=>Effect.void,updateRequests:Stream.empty,updateCommits:Stream.empty,updateCancellations:Stream.empty}),
  DesktopBrowserHost.layer,DesktopWslEnvironment.layerTest({}));
 program=Effect.runFork(Effect.scoped(Effect.gen(function*(){
  const racing=scenario==='race-cold' || scenario==='race-warm';
  const entered=yield* FixtureDeferred.make(), resume=yield* FixtureDeferred.make();
  let contenderStart;
  if(racing){
   const contender=yield* makeBackendInstance({...spec,configResolve:Effect.gen(function*(){
    resolves++;yield* FixtureDeferred.succeed(entered,undefined);yield* FixtureDeferred.await(resume);
    return scenario==='race-warm' ? {...config,jonesColdBackendPermit:undefined} : config;
   })});
   contenderStart=yield* contender.start.pipe(Effect.forkChild);
   yield* FixtureDeferred.await(entered);
  }
  instance=yield* makeBackendInstance(spec);yield* instance.start;
  yield* Effect.promise(()=>until(()=>keeperOutput.includes('held')));
  retained=retainedColdRuns.get(PRIMARY_INSTANCE_ID);FixtureAssert.ok(retained?.owner);
  if(scenario!=='early-failure')yield* instance.stop();
  yield* Effect.promise(()=>until(()=>retained.scopeFinalized));
  const snapshot=yield* instance.snapshot;
  FixtureAssert.equal(snapshot.coldCustody.result.settled,false);
  FixtureAssert.equal(snapshot.coldCustody.result.exitObserved,true);
  FixtureAssert.equal(snapshot.coldCustody.result.pipesClosed,false);
  FixtureAssert.equal(snapshot.coldCustody.scopeFinalized,true);
  FixtureAssert.equal(retainedColdRuns.get(PRIMARY_INSTANCE_ID),retained);
  if(racing){
   const owner=retained.owner;
   yield* FixtureDeferred.succeed(resume,undefined);yield* Fiber.join(contenderStart);
   FixtureAssert.equal(retainedColdRuns.get(PRIMARY_INSTANCE_ID),retained);
   FixtureAssert.equal(backendRunAdmissions.get(PRIMARY_INSTANCE_ID),retained);
   FixtureAssert.equal(retained.owner,owner);FixtureAssert.equal(retained.result.settled,false);
  }
  yield* instance.start;
  const replacement=yield* makeBackendInstance(spec);yield* replacement.start;
  FixtureAssert.equal(resolves,racing ? 2 : 1);FixtureAssert.equal(warmSpawns,0);
  yield* instance.stop();
  FixtureAssert.equal(retainedColdRuns.get(PRIMARY_INSTANCE_ID),retained);
  const stops=retained.result.events.filter(e=>e==='STOP_REQUEST').length;
  yield* Effect.promise(cleanup);
  yield* instance.stop();
  FixtureAssert.equal(retained.result.events.filter(e=>e==='STOP_REQUEST').length,stops+1);
  FixtureAssert.equal(retainedColdRuns.has(PRIMARY_INSTANCE_ID),false);
  FixtureAssert.equal(backendRunAdmissions.has(PRIMARY_INSTANCE_ID),false);
  FixtureAssert.equal(retained.result.settled,true);
  FixtureAssert.equal(retained.result.activationAllowed,false);
  FixtureAssert.equal(Option.isNone((yield* instance.snapshot).activePid),true);
 }).pipe(Effect.provide(services))));
 await Effect.runPromise(Fiber.join(program));
} finally {await cleanup();}
`;

describe("DesktopBackendManager", () => {
  it.for(["early-failure", "cancel", "race-cold", "race-warm"] as const)(
    "retains actual cold custody after %s while captured pipes remain open",
    async (scenario, { signal }) => {
      await IdentityFixture.withNativeFixtureScratch(async (root: string) => {
        const managerPath = NodeURL.fileURLToPath(import.meta.url).replace(/\.test\.ts$/, ".ts");
        const custodyPath = NodePath.resolve(
          NodePath.dirname(managerPath),
          "../jones/updates/jonesColdBackendCustody.ts",
        );
        const marker = NodePath.join(root, "settled.json");
        await NodeFSP.writeFile(marker, JSON.stringify({ settled: false }));
        await NodeFSP.writeFile(NodePath.join(root, "keeper.py"), coldPipeKeeper);
        await NodeFSP.writeFile(NodePath.join(root, "child.mjs"), coldAdapterChild);
        const sources = new Map([
          [managerPath, (await NodeFSP.readFile(managerPath, "utf8")) + coldManagerHarness],
          [custodyPath, (await NodeFSP.readFile(custodyPath, "utf8")) + coldFixturePermit],
        ]);
        let launched = false;
        try {
          await build({
            config: false,
            cwd: root,
            entry: { fixture: managerPath },
            outDir: root,
            clean: false,
            format: "esm",
            dts: false,
            sourcemap: false,
            tsconfig: false,
            outExtensions: () => ({ js: ".mjs" }),
            outputOptions: { codeSplitting: false },
            deps: { alwaysBundle: (id) => !id.startsWith("node:"), onlyBundle: false },
            plugins: [
              {
                name: "owned-lexical-cold-custody-fixture",
                resolveId(id) {
                  if (id === "electron") return "\0cold-fixture-electron.cjs";
                },
                async load(id) {
                  if (id === "\0cold-fixture-electron.cjs") return "module.exports = {};";
                  // The packer has no ?raw loader; the desktop build supplies its own the same way.
                  if (id.endsWith("?raw"))
                    return {
                      code: await NodeFSP.readFile(id.slice(0, -"?raw".length), "utf8"),
                      moduleType: "text",
                    };
                  return sources.get(id);
                },
              },
            ],
            logLevel: "silent",
          });
          launched = true;
          const result = await IdentityFixture.runNativeFixtureCommand(
            NodeProcess.execPath,
            [NodePath.join(root, "fixture.mjs"), scenario, root],
            root,
            { signal },
          );
          assert.equal(result.code, 0, result.stderr);
          assert.equal(JSON.parse(await NodeFSP.readFile(marker, "utf8")).settled, true);
        } catch (cause) {
          const settled = await NodeFSP.readFile(marker, "utf8")
            .then((raw) => JSON.parse(raw).settled)
            .catch(() => false);
          if (launched && !settled) Object.assign(cause as object, { preserveScratch: true });
          throw cause;
        }
      });
    },
  );
  it.effect("notifies readiness waiters on HTTP readiness and stop without clock advancement", () =>
    Effect.gen(function* () {
      const probe = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: pollingConfig,
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Deferred.succeed(probe, undefined).pipe(
              Effect.andThen(Deferred.await(ready)),
              Effect.as(HttpClientResponse.fromWeb(request, new Response("{}"))),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* Deferred.await(probe);
      const waiter = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* Deferred.succeed(ready, undefined);
      assert.isTrue(yield* Fiber.join(waiter));
      yield* instance.stop();
      assert.isFalse(yield* instance.waitForReady(Duration.seconds(15)));
    }),
  );

  it.effect("holds the macOS App Nap guard from backend start until it stops", () => {
    const events: Array<string> = [];
    const blocker: PowerSaveBlockerPort = {
      start: (type) => {
        events.push(`start:${type}`);
        return 11;
      },
      stop: (id) => {
        events.push(`stop:${id}`);
      },
      isStarted: () => true,
    };
    return Effect.gen(function* () {
      const probe = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: pollingConfig,
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Deferred.succeed(probe, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.as(HttpClientResponse.fromWeb(request, new Response("{}"))),
            ),
          ),
        ),
      });
      assert.deepEqual(events, []);
      yield* instance.start;
      yield* Deferred.await(probe);
      // The guard is held while the backend runs, before it is even ready.
      assert.deepEqual(events, ["start:prevent-app-suspension"]);
      yield* instance.stop();
      assert.deepEqual(events, ["start:prevent-app-suspension", "stop:11"]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(AppNapBlocker, blocker),
    );
  });

  it.effect("a polled backend is ready only once its listener answers as this launch", () =>
    Effect.gen(function* () {
      const answersAsLaunch = yield* Ref.make(false);
      const probedUrls = yield* Ref.make<ReadonlyArray<string>>([]);
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: {
          ...pollingConfig,
          readinessProbe: Effect.succeed({
            path: "/launch-proof?challenge=abc",
            accept: (body: string) => Effect.succeed(body === "proof-for-abc"),
          }),
        },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) })),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: layerHttpClient((request) =>
          Ref.update(probedUrls, (urls) => [...urls, request.url]).pipe(
            Effect.andThen(Ref.get(answersAsLaunch)),
            Effect.map((asLaunch) =>
              HttpClientResponse.fromWeb(
                request,
                new Response(asLaunch ? "proof-for-abc" : "{}", { status: 200 }),
              ),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(5));

      assert.isFalse(yield* Deferred.isDone(ready));
      assert.isFalse((yield* instance.snapshot).ready);
      assert.deepStrictEqual(
        [...new Set(yield* Ref.get(probedUrls))],
        ["http://127.0.0.1:3773/launch-proof?challenge=abc"],
      );

      yield* Ref.set(answersAsLaunch, true);
      yield* TestClock.adjust(Duration.seconds(1));

      assert.isTrue(yield* Deferred.isDone(ready));
      yield* instance.stop();
    }),
  );

  it.effect("spawns the backend with fd3 bootstrap and fd4 telemetry", () =>
    Effect.gen(function* () {
      let spawnedCommand: ChildProcess.Command | undefined;
      let bootstrapJson = "";
      let telemetryJson = "";
      let readyCount = 0;
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            spawnedCommand = command;
            if (command._tag === "StandardCommand") {
              const fd3 = command.options.additionalFds?.fd3;
              if (typeof fd3 === "object" && fd3.type === "input" && fd3.stream) {
                bootstrapJson = yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
              const fd4 = command.options.additionalFds?.fd4;
              if (typeof fd4 === "object" && fd4.type === "input" && fd4.stream) {
                telemetryJson = yield* fd4.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
            }

            return makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        config: {
          ...baseConfig,
          bootstrap: configWithObservability,
        },
        spawnerLayer: layerSpawner,
        desktopTelemetryStream: Stream.encodeText(
          Stream.make('{"version":1,"type":"desktopTelemetryHello","electronPid":123}\n'),
        ),
        onReady: Effect.sync(() => {
          readyCount += 1;
        }).pipe(Effect.andThen(Deferred.succeed(ready, void 0)), Effect.asVoid),
        backendOutputLog: {
          persistFailure: () => Queue.offer(exited, void 0).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      yield* Queue.take(exited);

      assert.equal(readyCount, 1);
      assert.isDefined(spawnedCommand);
      if (spawnedCommand._tag !== "StandardCommand") {
        throw new Error("Expected backend to spawn a standard command.");
      }

      assert.equal(spawnedCommand.command, "/electron");
      assert.deepEqual(spawnedCommand.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
      assert.equal(spawnedCommand.options.cwd, "/server");
      assert.equal(spawnedCommand.options.extendEnv, true);
      assert.equal(spawnedCommand.options.stdout, "pipe");
      assert.equal(spawnedCommand.options.stderr, "pipe");
      assert.equal(spawnedCommand.options.killSignal, "SIGTERM");
      assert.isDefined(spawnedCommand.options.forceKillAfter);
      assert.include(spawnedCommand.options.additionalFds?.fd4, { type: "input" });
      assert.include(spawnedCommand.options.additionalFds?.fd5, { type: "output" });
      assert.equal(
        Duration.toMillis(Duration.fromInputUnsafe(spawnedCommand.options.forceKillAfter)),
        SERVER_CHILD_SHUTDOWN_GRACE_MS,
      );

      assert.deepEqual(yield* decodeBootstrap(bootstrapJson), configWithObservability);
      assert.equal(
        telemetryJson,
        '{"version":1,"type":"desktopTelemetryHello","electronPid":123}\n',
      );
    }),
  );

  it.effect("reports child exit before waiting for trailing output to drain", () =>
    Effect.gen(function* () {
      const exitObserved = yield* Deferred.make<void>();
      const finishOutputDrain = yield* Deferred.make<void>();
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              stdout: Stream.fromEffect(
                Deferred.await(finishOutputDrain).pipe(
                  Effect.as(new TextEncoder().encode("trailing output\n")),
                ),
              ),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        ),
      );

      const runFiber = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        desktopTelemetryStream: Stream.empty,
        onExitObserved: () => Deferred.succeed(exitObserved, void 0).pipe(Effect.asVoid),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerSpawner,
            layerHealthyHttpClient,
            Layer.mock(NetService.NetService, {}),
          ),
        ),
        Effect.forkChild,
      );

      yield* Deferred.await(exitObserved);
      assert.isUndefined(runFiber.pollUnsafe());

      yield* Deferred.succeed(finishOutputDrain, void 0);
      assert.equal((yield* Fiber.join(runFiber)).code.pipe(Option.getOrUndefined), 1);
    }),
  );

  it.effect("publishes the WSL backend on Windows Tailscale once loopback forwarding is up", () =>
    Effect.gen(function* () {
      const backendExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const published = yield* Deferred.make<void>();
      const loopbackProbed = yield* Ref.make(false);
      const firstLoopbackProbe = yield* Deferred.make<void>();
      const forwarding = yield* Ref.make(false);
      const activeTarget = yield* Ref.make<string | null>(null);
      const serveStatus = Ref.get(activeTarget).pipe(
        Effect.map((proxy) =>
          proxy === null
            ? "{}"
            : JSON.stringify({
                TCP: { "8443": { HTTPS: true } },
                Web: { "windows.example.ts.net:8443": { Handlers: { "/": { Proxy: proxy } } } },
              }),
        ),
      );
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          assert.isTrue(ChildProcess.isStandardCommand(command));
          if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die(command);
          if (command.command === "wsl.exe") {
            return makeProcess({ exitCode: Deferred.await(backendExit) });
          }
          assert.equal(command.command, "tailscale.exe");
          const args = command.args;
          let stdout = "";
          if (args[0] === "status") {
            stdout =
              '{"BackendState":"Running","Self":{"DNSName":"windows.example.ts.net.","TailscaleIPs":[],"CapMap":{"https":null}}}';
          } else if (args[1] === "status") {
            stdout = yield* serveStatus;
          } else if (args[args.length - 1] === "off") {
            assert.deepEqual(args, ["serve", "--https=8443", "--set-path=/", "off"]);
            yield* Ref.set(activeTarget, null);
          } else {
            assert.isTrue(yield* Ref.get(loopbackProbed));
            assert.deepEqual(args, ["serve", "--bg", "--https=8443", "http://127.0.0.1:3773"]);
            yield* Ref.set(activeTarget, "http://127.0.0.1:3773");
            yield* Deferred.succeed(published, undefined);
          }
          return makeProcess({ stdout: Stream.encodeText(Stream.make(stdout)) });
        }),
      );
      const httpClientLayer = layerHttpClient((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          if (url.pathname === "/launch-proof") {
            if (url.hostname === "127.0.0.1") {
              yield* Deferred.succeed(firstLoopbackProbe, undefined);
              if (!(yield* Ref.get(forwarding))) {
                return HttpClientResponse.fromWeb(request, new Response("wrong launch"));
              }
              yield* Ref.set(loopbackProbed, true);
            }
            return HttpClientResponse.fromWeb(request, new Response("current launch"));
          }
          if (url.protocol === "https:") {
            assert.equal(url.origin, "https://windows.example.ts.net:8443");
            if ((yield* Ref.get(activeTarget)) !== "http://127.0.0.1:3773") {
              return responseForRequest(request, 502);
            }
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              environmentId: "wsl-backend",
              label: "WSL backend",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.1.9",
              capabilities: { repositoryIdentity: true },
            }),
          );
        }),
      );
      const services = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.mock(NetService.NetService, {
          hasListenerOnHost: (port) => Effect.succeed(port === 3773),
        }),
        httpClientLayer,
      );
      yield* Effect.gen(function* () {
        const backend = yield* DesktopBackendManager.runBackendProcess({
          ...pollingConfig,
          executablePath: "wsl.exe",
          httpBaseUrl: new URL("http://172.27.0.99:3773"),
          readinessProbe: Effect.succeed({
            path: "/launch-proof",
            accept: (body) => Effect.succeed(body === "current launch"),
          }),
          hostTailscaleServe: { tailscaleServeEnabled: true, tailscaleServePort: 8443 },
          desktopTelemetryStream: Stream.empty,
        }).pipe(Effect.scoped, Effect.forkChild);
        yield* Deferred.await(firstLoopbackProbe);
        yield* TestClock.adjust(Duration.seconds(11));
        assert.isFalse(yield* Deferred.isDone(published));
        yield* Ref.set(forwarding, true);
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Deferred.await(published);
        const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
          networkInterfaces: {},
          port: 3773,
          serveEnabled: true,
          servePort: 8443,
        });
        assert.deepEqual(
          endpoints.map(({ httpBaseUrl, status }) => [httpBaseUrl, status]),
          [["https://windows.example.ts.net:8443/", "available"]],
        );
        yield* Deferred.succeed(backendExit, ChildProcessSpawner.ExitCode(0));
        yield* Fiber.join(backend);
        assert.isNull(yield* Ref.get(activeTarget));
      }).pipe(Effect.provide(services));
    }),
  );

  it.effect("a backend with a control channel is ready only once it says so there", () =>
    Effect.gen(function* () {
      const announce = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                getOutputFd: (fd) =>
                  fd === 5
                    ? Stream.fromEffect(Deferred.await(announce)).pipe(
                        Stream.flatMap(() => readyControlChannel(fd)),
                      )
                    : Stream.empty,
                exitCode: Deferred.await(exit),
                kill: () =>
                  Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
        // An HTTP answer on the port is not the backend's own ready signal.
        httpClientLayer: layerHealthyHttpClient,
      });

      yield* instance.start;
      const early = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(15));
      assert.isFalse(yield* Fiber.join(early));

      yield* Deferred.succeed(announce, undefined);
      assert.isTrue(yield* instance.waitForReady(Duration.seconds(15)));
    }).pipe(Effect.scoped),
  );

  it.effect("stops the scoped process with output still pending", () =>
    Effect.gen(function* () {
      let startCount = 0;
      let closedCount = 0;
      const closed = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const startedPids = yield* Queue.unbounded<number>();
      const ready = yield* Deferred.make<void>();
      const backendReadyFlag = yield* Ref.make(false);
      let shutdownCount = 0;
      let persistedFailureCount = 0;
      let discardedSessionCount = 0;
      let removedTelemetrySources = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            startCount += 1;
            yield* Queue.offer(startedPids, 123);
            const close = Deferred.succeed(teardownStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishTeardown)),
              Effect.andThen(
                Effect.sync(() => {
                  closedCount += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(closed, void 0)),
              Effect.asVoid,
            );

            yield* Scope.addFinalizer(scope, close);

            return makeProcess({
              stdout: Stream.never,
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              kill: () => close,
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        onReady: Ref.set(backendReadyFlag, true).pipe(
          Effect.andThen(Deferred.succeed(ready, void 0)),
          Effect.asVoid,
        ),
        onShutdown: Ref.set(backendReadyFlag, false).pipe(
          Effect.andThen(
            Effect.sync(() => {
              shutdownCount += 1;
            }),
          ),
        ),
        backendOutputLog: {
          persistFailure: () =>
            Effect.sync(() => {
              persistedFailureCount += 1;
            }),
          discardSession: Effect.sync(() => {
            discardedSessionCount += 1;
          }),
        },
        desktopTelemetryPublisher: {
          removeControlSource: () =>
            Effect.sync(() => {
              removedTelemetrySources += 1;
            }),
        },
      });
      assert.isTrue(Option.isNone(yield* instance.currentConfig));

      yield* instance.start;
      assert.equal(yield* Queue.take(startedPids), 123);
      yield* Deferred.await(ready);
      assert.isTrue(yield* Ref.get(backendReadyFlag));
      assert.deepEqual(yield* instance.currentConfig, Option.some(baseConfig));

      const runningSnapshot = yield* instance.snapshot;
      assert.equal(runningSnapshot.ready, true);
      assert.deepEqual(runningSnapshot.activePid, Option.some(123));

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      assert.equal(startCount, 1);
      assert.equal(closedCount, 1);
      assert.equal(persistedFailureCount, 0);
      assert.equal(discardedSessionCount, 1);
      assert.equal(removedTelemetrySources, 1);

      const stoppedSnapshot = yield* instance.snapshot;
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      assert.equal(stoppedSnapshot.desiredRunning, false);
      assert.equal(stoppedSnapshot.ready, false);
      assert.equal(Option.isNone(stoppedSnapshot.activePid), true);
    }),
  );

  it.effect("restarts when start is requested during stop teardown", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      let startCount = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            startCount += 1;
            yield* Queue.offer(starts, startCount);
            if (startCount === 1) {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishTeardown)),
                  Effect.andThen(Deferred.succeed(closed, undefined)),
                  Effect.asVoid,
                ),
              );
            } else {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
              );
            }
            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        httpClientLayer: layerHttpClient(() => Effect.never),
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(starts), 1);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      yield* instance.start;
      assert.equal((yield* instance.snapshot).desiredRunning, true);

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      yield* TestClock.adjust(Duration.millis(500));

      assert.equal(yield* Queue.take(starts).pipe(Effect.timeout("1 second")), 2);
      const restarted = yield* instance.snapshot;
      assert.equal(restarted.desiredRunning, true);
      assert.deepEqual(restarted.activePid, Option.some(123));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports state-directory ownership once without scheduling another backend", () =>
    Effect.gen(function* () {
      let startCount = 0;
      const refused = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              startCount += 1;
              return makeProcess({
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
        onStateDirOwned: Deferred.succeed(refused, undefined).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* Deferred.await(refused);
      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(startCount, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { code: 1, exits: 3, kind: "generic", retry: true },
    { code: SERVER_EXIT_CODE_MANAGED_POLICY, exits: 1, kind: "managed-policy", retry: true },
    {
      code: SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE,
      exits: 1,
      kind: "incompatible-database",
      retry: false,
    },
  ])(
    "reports exit $code with the server output after $exits exits",
    ({ code, exits, kind, retry }) =>
      Effect.gen(function* () {
        const message = `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 3)\n  progress: 1 of 3\nError: Cannot find module 'zod/v4' in /Users/René`;
        const progress: Array<{ current: number; total: number } | null> = [];
        let exitCount = 0;
        const firstExit = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<{
          readonly exitCount: number;
          readonly failure: DesktopBackendManager.BackendStartupFailure;
        }>();
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  // "é" split across chunks must not decode as U+FFFD, and the 4,000-char cut
                  // lands inside the emoji's surrogate pair.
                  stderr: Stream.make(
                    new TextEncoder().encode(
                      `😀${"x".repeat(3_999 - message.length)}${message.slice(0, -1)}`,
                    ),
                    new Uint8Array([0xc3]),
                    new Uint8Array([0xa9]),
                  ),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient(() => Effect.never),
          backendOutputLog: {
            persistFailure: () => {
              exitCount += 1;
              return Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid);
            },
          },
          onMigrationProgress: (value) =>
            Effect.sync(() => {
              progress.push(value);
            }),
          onStartupFailure: (failure) =>
            Queue.offer(reports, { exitCount, failure }).pipe(Effect.asVoid),
        });
        yield* instance.start;
        yield* Deferred.await(firstExit);
        yield* TestClock.adjust(Duration.minutes(1));
        const { exitCount: exitsWhenReported, failure } = yield* Queue.take(reports);
        assert.equal(exitsWhenReported, exits);
        if (retry) assert.equal(failure.reason, `The server could not start (code=${code}).`);
        assert.equal(failure.kind, kind);
        const snapshot = yield* instance.snapshot;
        assert.equal(snapshot.desiredRunning, retry);
        assert.equal(snapshot.restartScheduled, retry);
        if (!retry) assert.equal(exitCount, 1);
        assert.isTrue(failure.output.endsWith(message));
        assert.isTrue(failure.output.isWellFormed());
        assert.isTrue(progress.some((value) => value?.current === 1 && value.total === 3));
        assert.isNull(progress.at(-1));
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits out a slow startup and reports one that never becomes ready", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
      const progress: Array<{ current: number; total: number } | null> = [];
      const outputProcessed = yield* Queue.unbounded<void>();
      let instanceSequence = 0;
      // These simulated servers coexist; each must hold its own process-local admission.
      const startInstance = (
        status: Ref.Ref<number>,
        onReady?: Effect.Effect<void>,
        stdout: string | Stream.Stream<Uint8Array> = "",
      ) =>
        makeTestInstance({
          id: DesktopBackendManager.BackendInstanceId(`startup-${++instanceSequence}`),
          config: pollingConfig,
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  exitCode: Effect.never,
                  stdout:
                    typeof stdout === "string"
                      ? Stream.make(new TextEncoder().encode(stdout))
                      : stdout,
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Ref.get(status).pipe(Effect.map((code) => responseForRequest(request, code))),
          ),
          backendOutputLog: {
            writeOutputChunk: () => Queue.offer(outputProcessed, undefined).pipe(Effect.asVoid),
          },
          onMigrationProgress: (value) =>
            Effect.sync(() => {
              progress.push(value);
            }),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
          ...(onReady ? { onReady } : {}),
        }).pipe(Effect.tap((instance) => instance.start));

      const slowStatus = yield* Ref.make(503);
      const ready = yield* Deferred.make<void>();
      yield* startInstance(slowStatus, Deferred.succeed(ready, undefined).pipe(Effect.asVoid));
      yield* Queue.take(outputProcessed);
      yield* TestClock.adjust(Duration.seconds(66));
      yield* Ref.set(slowStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(ready);
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));

      const migratingStatus = yield* Ref.make(503);
      const migrated = yield* Deferred.make<void>();
      const output = yield* Queue.unbounded<Uint8Array>();
      const writeOutput = (text: string) =>
        Queue.offer(output, new TextEncoder().encode(text)).pipe(
          Effect.andThen(Queue.take(outputProcessed)),
        );
      yield* startInstance(
        migratingStatus,
        Deferred.succeed(migrated, undefined).pipe(Effect.asVoid),
        Stream.fromQueue(output),
      );
      yield* writeOutput(`INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n`);
      yield* TestClock.adjust(Duration.minutes(3));
      assert.isNull(progress.at(-1));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* writeOutput(
        // Enough progress lines that the start line scrolls out of the output tail.
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n` +
          Array.from(
            { length: 80 },
            (_, index) =>
              `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of 80)\n  migration: ${index}_Migration\n  progress: ${index + 1} of 80\n`,
          ).join(""),
      );
      yield* TestClock.adjust(Duration.minutes(10));
      assert.deepStrictEqual(progress.at(-1), { current: 80, total: 80 });
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      const noise = "unrelated backend output\n".repeat(400);
      yield* writeOutput(noise);
      assert.deepStrictEqual(progress.at(-1), { current: 80, total: 80 });
      yield* writeOutput(noise);
      assert.deepStrictEqual(progress.at(-1), { current: 80, total: 80 });
      yield* TestClock.adjust(Duration.minutes(3));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* writeOutput(`${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${noise}`);
      assert.isNull(progress.at(-1));
      yield* writeOutput(`${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 2)\n${noise}`);
      assert.deepStrictEqual(progress.at(-1), { current: 1, total: 2 });
      yield* writeOutput(DATABASE_MIGRATIONS_FINISHED_MESSAGE.slice(0, 12));
      yield* writeOutput(`${DATABASE_MIGRATIONS_FINISHED_MESSAGE.slice(12)}\n${noise}`);
      assert.isNull(progress.at(-1));
      yield* writeOutput(noise);
      assert.isNull(progress.at(-1));
      yield* writeOutput(
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 1)\n`,
      );
      assert.deepStrictEqual(progress.at(-1), { current: 1, total: 1 });
      yield* Ref.set(migratingStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(migrated);
      assert.isNull(progress.at(-1));

      yield* startInstance(
        yield* Ref.make(503),
        undefined,
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`,
      );
      yield* TestClock.adjust(Duration.seconds(179));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* TestClock.adjust(Duration.seconds(1));
      const failure = yield* Queue.take(reports);
      assert.isNull(progress.at(-1));
      assert.equal(failure.reason, "The server started but did not become ready in time.");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a slow WSL startup is probed a bounded number of times before it is ready", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make(503);
      const probes = yield* Ref.make(0);
      const ready = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        config: { ...pollingConfig, httpBaseUrl: new URL("http://172.27.0.99:3774") },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(makeProcess({ exitCode: Effect.never }))),
        ),
        httpClientLayer: layerHttpClient((request) =>
          Ref.update(probes, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(status)),
            Effect.map((code) => responseForRequest(request, code)),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(77));
      const probesWhileStarting = yield* Ref.get(probes);
      yield* Ref.set(status, 200);
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Deferred.await(ready);

      assert.isAtMost(probesWhileStarting, 200);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a WSL backend that turns ready just before the deadline is not reported failed", () =>
    Effect.gen(function* () {
      // The second case fails when the pollers stop taking turns at the same moment.
      for (const [readyAt, rejectAfter] of [
        [179_600, 1],
        [179_825, 50],
      ] as const) {
        const startedAt = yield* Clock.currentTimeMillis;
        const ready = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
        const instance = yield* makeTestInstance({
          // Jones admits one run per backend identity, and the earlier case's backend still runs.
          id: DesktopBackendManager.BackendInstanceId(`wsl-deadline-${readyAt}`),
          config: { ...pollingConfig, httpBaseUrl: new URL("http://172.27.0.99:3774") },
          onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(makeProcess({ exitCode: Effect.never }))),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                now - startedAt < readyAt
                  ? Effect.as(Effect.sleep(Duration.millis(rejectAfter)), 503)
                  : Effect.as(Effect.sleep(Duration.millis(850)), 200),
              ),
              Effect.map((code) => responseForRequest(request, code)),
            ),
          ),
        });
        yield* instance.start;
        yield* TestClock.adjust(Duration.millis(180_750));

        assert.isTrue(yield* Deferred.isDone(ready));
        assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { name: "explicit caller deadline", timeout: Duration.seconds(7) },
    { name: "shared shutdown grace", timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT },
  ])(
    "the quit stop keeps waiting for a backend that outlasts its deadline ($name)",
    ({ timeout }) =>
      Effect.gen(function* () {
        const spawned = yield* Deferred.make<void>();
        const teardownStarted = yield* Deferred.make<void>();
        const teardownFinished = yield* Deferred.make<void>();
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                const scope = yield* Scope.Scope;
                yield* Deferred.succeed(spawned, undefined);
                yield* Scope.addFinalizer(
                  scope,
                  Deferred.succeed(teardownStarted, undefined).pipe(
                    Effect.andThen(Effect.sleep(Duration.sum(timeout, Duration.seconds(3)))),
                    Effect.andThen(Deferred.succeed(teardownFinished, undefined)),
                    Effect.asVoid,
                  ),
                );
                return makeProcess({
                  exitCode: Deferred.await(teardownFinished).pipe(
                    Effect.as(ChildProcessSpawner.ExitCode(0)),
                  ),
                });
              }),
            ),
          ),
          httpClientLayer: layerHttpClient(() => Effect.never),
        });
        yield* instance.start;
        yield* Deferred.await(spawned);

        // An explicit caller deadline warns without releasing a backend before actual teardown.
        const quitDone = yield* Deferred.make<void>();
        const quitFiber = yield* instance
          .stop({ timeout })
          .pipe(Effect.andThen(Deferred.succeed(quitDone, undefined)), Effect.forkChild);

        yield* Deferred.await(teardownStarted);
        // Past the quit deadline, quit must still wait for the backend to exit.
        yield* TestClock.adjust(Duration.sum(timeout, Duration.seconds(2)));
        assert.isFalse(yield* Deferred.isDone(quitDone));

        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(quitFiber);
        assert.isTrue(yield* Deferred.isDone(teardownFinished));
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

// Jones backend supervision (apps/desktop/src/jones/backendSupervision): these need the
// manager's restart loop, so they stay beside the upstream manager tests.
describe("backend supervision", () => {
  const neverReadyControlChannel: ChildProcessSpawner.ChildProcessHandle["getOutputFd"] = () =>
    Stream.empty;
  const drain = <A>(queue: Queue.Queue<A>) => Queue.clear(queue);

  it.effect.each([false, true])(
    "handles a launch-time bind collision (explicit port: %s)",
    (explicit) =>
      Effect.gen(function* () {
        const configuredPort = explicit ? Option.some(3773) : Option.none<number>();
        let exposedPort = 3773;
        let portOccupied = false;
        let resolvedPort = 3773;
        const launches: number[] = [];
        const reports: DesktopBackendManager.BackendStartupFailure[] = [];
        const exposure = DesktopServerExposure.DesktopServerExposure.of({
          backendConfig: Effect.sync(() => ({
            port: exposedPort,
            httpBaseUrl: new URL(`http://127.0.0.1:${exposedPort}`),
            bindHost: "127.0.0.1",
            tailscaleServeEnabled: false,
            tailscaleServePort: 443,
          })),
          configureFromSettings: ({ port }) =>
            Effect.sync(() => {
              exposedPort = port;
              return {
                mode: "local-only",
                endpointUrl: null,
                advertisedHost: null,
                tailscaleServeEnabled: false,
                tailscaleServePort: 443,
              };
            }),
          getState: Effect.die("unused"),
          getAdvertisedEndpoints: Effect.die("unused"),
          setMode: () => Effect.die("unused"),
          setTailscaleServeEnabled: () => Effect.die("unused"),
        });
        const configResolve = refreshBackendPort(configuredPort, exposure).pipe(
          Effect.provide(
            Layer.mock(NetService.NetService, {
              canListenOnHost: (port) => Effect.sync(() => port !== 3773 || !portOccupied),
            }),
          ),
          Effect.map(({ port, httpBaseUrl }) => {
            resolvedPort = port;
            return { ...baseConfig, bootstrap: { ...baseConfig.bootstrap, port }, httpBaseUrl };
          }),
        );
        const instance = yield* makeTestInstance({
          configResolve,
          onStartupFailure: (failure) =>
            Effect.sync(() => {
              reports.push(failure);
            }),
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.sync(() => {
                launches.push(resolvedPort);
                // Another listener binds in the gap between desktop probing and the child's bind.
                const collision = resolvedPort === 3773;
                portOccupied = true;
                return collision
                  ? makeProcess({
                      stderr: Stream.encodeText(Stream.make("listen EADDRINUSE 127.0.0.1:3773")),
                      getOutputFd: neverReadyControlChannel,
                      exitCode: Effect.sleep(Duration.seconds(1)).pipe(
                        Effect.as(ChildProcessSpawner.ExitCode(1)),
                      ),
                    })
                  : makeProcess({ exitCode: Effect.never });
              }),
            ),
          ),
        });

        yield* instance.start;
        yield* TestClock.adjust(Duration.seconds(10));

        if (explicit) {
          assert.isAtLeast(launches.length, 3);
          assert.deepEqual([...new Set(launches)], [3773]);
          assert.isFalse((yield* instance.snapshot).ready);
          assert.isTrue(reports.some((failure) => failure.output.includes("EADDRINUSE")));
          assert.equal(exposedPort, 3773);
        } else {
          assert.deepEqual(launches, [3773, 3774]);
          assert.isTrue((yield* instance.snapshot).ready);
          assert.equal(exposedPort, 3774);
          const active = Option.getOrThrow(yield* instance.currentConfig);
          assert.equal(active.bootstrap.port, 3774);
          assert.equal(active.httpBaseUrl.origin, "http://127.0.0.1:3774");
        }
      }),
  );

  it.effect("restarts a backend that never becomes ready, then reports and stops restarting", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      let spawns = 0;
      let kills = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              spawns += 1;
              const killed = yield* Deferred.make<void>();
              return makeProcess({
                getOutputFd: neverReadyControlChannel,
                exitCode: Deferred.await(killed).pipe(Effect.as(ChildProcessSpawner.ExitCode(143))),
                kill: () =>
                  Effect.sync(() => {
                    kills += 1;
                  }).pipe(Effect.andThen(Deferred.succeed(killed, undefined)), Effect.asVoid),
              });
            }),
          ),
        ),
        onStartupFailure: (failure) => Queue.offer(reports, failure.reason).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.minutes(30));

      assert.equal(spawns, 4);
      assert.equal(kills, 3);
      const reasons = yield* drain(reports);
      assert.deepStrictEqual(reasons.slice(0, 4), [
        "The server started but did not become ready in time.",
        "The server started but did not become ready in time.",
        "The server started but did not become ready in time.",
        "The server could not start (did not become ready in time).",
      ]);
      assert.isAbove(reasons.length, 4);
      for (const reason of reasons.slice(4)) {
        assert.equal(reason, "The server did not become ready after 3 restarts.");
      }
      const snapshot = yield* instance.snapshot;
      assert.isTrue(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      assert.isTrue(Option.isSome(snapshot.activePid));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a slow start that is still logging until it becomes ready", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      const ready = yield* Deferred.make<void>();
      let kills = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                // Loading state on a busy machine: a log line every 30 s, ready at 3.5 minutes.
                stdout: Stream.tick(Duration.seconds(30)).pipe(
                  Stream.map(() => new TextEncoder().encode("loading projections\n")),
                ),
                getOutputFd: (fd) =>
                  fd === 5
                    ? Stream.fromEffect(
                        Effect.sleep(Duration.seconds(210)).pipe(
                          Effect.as(new TextEncoder().encode(`${readyLine}\n`)),
                        ),
                      )
                    : Stream.empty,
                exitCode: Effect.never,
                kill: () =>
                  Effect.sync(() => {
                    kills += 1;
                  }),
              }),
            ),
          ),
        ),
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        onStartupFailure: (failure) => Queue.offer(reports, failure.reason).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(211));
      yield* Deferred.await(ready);
      assert.equal(kills, 0);
      assert.deepStrictEqual(yield* drain(reports), [
        "The server started but did not become ready in time.",
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits a full window after a migration finishes before stopping a backend", () =>
    Effect.gen(function* () {
      let kills = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                getOutputFd: neverReadyControlChannel,
                // A fresh database: migrations finish at 2:50 without a parsed step, then silence.
                stdout: Stream.concat(
                  Stream.make(new TextEncoder().encode(`${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n`)),
                  Stream.fromEffect(
                    Effect.sleep(Duration.seconds(170)).pipe(
                      Effect.as(
                        new TextEncoder().encode(`${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`),
                      ),
                    ),
                  ),
                ),
                exitCode: Effect.never,
                kill: () =>
                  Effect.sync(() => {
                    kills += 1;
                  }),
              }),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(181));
      assert.equal(kills, 0);
      // The next expired window is silent from start to end, so the backend counts as hung.
      yield* TestClock.adjust(Duration.minutes(3));
      assert.equal(kills, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts a fresh restart count after an explicit stop and start", () =>
    Effect.gen(function* () {
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const killed = yield* Deferred.make<void>();
              // Like the real spawner, closing the run's scope stops its child.
              yield* Scope.addFinalizer(
                yield* Scope.Scope,
                Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
              );
              return makeProcess({
                exitCode: Effect.raceFirst(
                  Effect.sleep(Duration.seconds(5)),
                  Deferred.await(killed),
                ).pipe(Effect.as(ChildProcessSpawner.ExitCode(1))),
                kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
              });
            }),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(12));
      assert.equal((yield* instance.snapshot).restartAttempt, 2);
      yield* instance.stop();
      yield* instance.start;
      assert.equal((yield* instance.snapshot).restartAttempt, 0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports a backend that crashes soon after each readiness", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      let readyCount = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                exitCode: Effect.sleep(Duration.seconds(5)).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(1)),
                ),
              }),
            ),
          ),
        ),
        onReady: Effect.sync(() => {
          readyCount += 1;
        }),
        onStartupFailure: (failure) => Queue.offer(reports, failure.reason).pipe(Effect.asVoid),
      });
      yield* instance.start;
      // Crashes at about 5 s, 10.5 s and 16.5 s; the third restart reports.
      yield* TestClock.adjust(Duration.seconds(18));

      assert.equal(readyCount, 3);
      assert.deepStrictEqual(yield* drain(reports), ["The server could not start (code=1)."]);
      // Backoff grows instead of reloading the main window every half second.
      assert.isAtLeast((yield* instance.snapshot).restartAttempt, 3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("forgives earlier crashes once a run stays ready for the stability window", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      const lifetimes = [5, 5, 61, 5, 5].map((seconds) => Duration.seconds(seconds));
      const exits = yield* Queue.unbounded<number>();
      let spawns = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              const index = spawns++;
              return makeProcess({
                exitCode: Effect.sleep(lifetimes[index] ?? Duration.infinity).pipe(
                  Effect.andThen(Queue.offer(exits, index)),
                  Effect.as(ChildProcessSpawner.ExitCode(1)),
                ),
              });
            }),
          ),
        ),
        onStartupFailure: (failure) => Queue.offer(reports, failure.reason).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Queue.take(exits);
      yield* TestClock.adjust(Duration.seconds(6));
      yield* Queue.take(exits);
      assert.equal((yield* instance.snapshot).restartAttempt, 2);
      yield* TestClock.adjust(Duration.seconds(63));
      assert.equal(yield* Queue.take(exits), 2);
      // The stable run reset the count, so this restart is the first again.
      assert.equal((yield* instance.snapshot).restartAttempt, 1);
      yield* TestClock.adjust(Duration.seconds(6));
      assert.equal(yield* Queue.take(exits), 3);
      yield* TestClock.adjust(Duration.seconds(7));
      assert.equal(yield* Queue.take(exits), 4);
      assert.equal((yield* instance.snapshot).restartAttempt, 3);
      assert.deepStrictEqual(yield* drain(reports), ["The server could not start (code=1)."]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports a migration that stops making progress without stopping it", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      let kills = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                getOutputFd: neverReadyControlChannel,
                stdout: Stream.make(
                  new TextEncoder().encode(
                    `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 3)\n`,
                  ),
                ),
                exitCode: Effect.never,
                kill: () =>
                  Effect.sync(() => {
                    kills += 1;
                  }),
              }),
            ),
          ),
        ),
        onStartupFailure: (failure) => Queue.offer(reports, failure.reason).pipe(Effect.asVoid),
      });
      yield* instance.start;
      // Readiness waits end every 3 minutes; the one at 15 minutes finds the stall.
      yield* TestClock.adjust(Duration.minutes(12));
      assert.deepStrictEqual(yield* drain(reports), []);
      yield* TestClock.adjust(Duration.minutes(3));
      assert.deepStrictEqual(yield* drain(reports), [
        "The database upgrade has shown no progress for 15 minutes. It is still running, because stopping an upgrade partway can be unsafe.",
      ]);
      assert.equal(kills, 0);
      assert.isFalse((yield* instance.snapshot).restartScheduled);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps waiting for a long migration that still reports progress", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<string>();
      const output = yield* Queue.unbounded<Uint8Array>();
      const outputProcessed = yield* Queue.unbounded<void>();
      let kills = 0;
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                getOutputFd: neverReadyControlChannel,
                stdout: Stream.fromQueue(output),
                exitCode: Effect.never,
                kill: () =>
                  Effect.sync(() => {
                    kills += 1;
                  }),
              }),
            ),
          ),
        ),
        backendOutputLog: {
          writeOutputChunk: () => Queue.offer(outputProcessed, undefined).pipe(Effect.asVoid),
        },
        onStartupFailure: (failure) => Queue.offer(reports, failure.reason).pipe(Effect.asVoid),
      });
      const writeOutput = (text: string) =>
        Queue.offer(output, new TextEncoder().encode(text)).pipe(
          Effect.andThen(Queue.take(outputProcessed)),
        );
      yield* instance.start;
      yield* writeOutput(`${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n`);
      for (let step = 1; step <= 12; step++) {
        yield* TestClock.adjust(Duration.minutes(4));
        yield* writeOutput(`${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${step} of 12)\n`);
      }
      yield* TestClock.adjust(Duration.minutes(4));
      assert.deepStrictEqual(yield* drain(reports), []);
      assert.equal(kills, 0);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
