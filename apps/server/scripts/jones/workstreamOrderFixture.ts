// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-console -- This dev-only CLI owns its subprocess, synthetic home, and startup deadline.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { PersonalWorkstream } from "@t3tools/contracts/jones/workstreamsPersonal";
import {
  ORCHESTRATION_V2_WS_METHODS as RPC,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import { PersistedServerRuntimeState } from "../../src/serverRuntimeState.ts";

const root = NodePath.resolve(import.meta.dirname, "../../../..");
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
// Inherited app settings can point a dev process at the caller's runtime or integrations.
const fixtureEnvironment = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG,
};
const fixtureMarker = "workstream-order-fixture.json";
const alphaId = "workstream-order-alpha";
const primary = ProjectId.make("workstream-order-primary");
const secondary = ProjectId.make("workstream-order-secondary");
const unassigned = {
  title: "U1",
  projectId: primary,
  orderKey: "t",
  workstreamId: null,
  snoozed: false,
};
const scenarios = {
  tied: [
    { title: "A1", projectId: primary, orderKey: "m", workstreamId: alphaId, snoozed: false },
    { title: "A2", projectId: primary, orderKey: "m", workstreamId: alphaId, snoozed: false },
    { title: "A3", projectId: secondary, orderKey: "n", workstreamId: alphaId, snoozed: true },
    unassigned,
  ],
  keyless: [
    // Newest first, then ID on a timestamp tie. Creating A2 first puts A1 above it either way.
    { title: "A2", projectId: secondary, orderKey: null, workstreamId: alphaId, snoozed: false },
    { title: "A1", projectId: primary, orderKey: null, workstreamId: alphaId, snoozed: false },
    { title: "A3", projectId: primary, orderKey: "m", workstreamId: alphaId, snoozed: false },
    unassigned,
  ],
} as const;
type Scenario = keyof typeof scenarios;
const threadId = (title: string) => ThreadId.make(`workstream-order-${title.toLowerCase()}`);
const commandId = (step: string) => CommandId.make(`workstream-order-fixture:${step}`);
const runtimeFile = (home: string) => NodePath.join(home, "userdata", "server-runtime.json");

type Expected = "refused" | "placed";
type FixtureRow = {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly anchorEpochMs: number;
  readonly snoozed: boolean;
  readonly orderKey: string | null;
  readonly workstreamId: string | null;
};

export function verifyWorkstreamOrder(
  rows: readonly FixtureRow[],
  expected: Expected,
  scenario: Scenario = "tied",
) {
  for (const seed of scenarios[scenario]) {
    const matches = rows.filter(({ id }) => id === threadId(seed.title));
    const row = matches[0];
    const moved = expected === "placed" && seed.title === "U1";
    if (
      matches.length !== 1 ||
      row?.title !== seed.title ||
      row.projectId !== seed.projectId ||
      row.snoozed !== seed.snoozed ||
      row.orderKey !== (moved ? "g" : seed.orderKey) ||
      row.workstreamId !== (moved ? alphaId : seed.workstreamId)
    ) {
      throw new Error(`Unexpected saved position or Workstream for ${seed.title}.`);
    }
  }
  const order = rows
    .filter(({ workstreamId }) => workstreamId === alphaId)
    .sort((left, right) => {
      if (left.orderKey !== right.orderKey)
        return (left.orderKey ?? "") < (right.orderKey ?? "") ? -1 : 1;
      if (left.orderKey === null && left.anchorEpochMs !== right.anchorEpochMs)
        return right.anchorEpochMs - left.anchorEpochMs;
      return left.id.localeCompare(right.id);
    })
    .map(({ title }) => title)
    .join(",");
  const placedOrder = scenario === "keyless" ? "A1,A2,U1,A3" : "U1,A1,A2,A3";
  const expectedOrder = expected === "placed" ? placedOrder : "A1,A2,A3";
  if (order !== expectedOrder)
    throw new Error(`Unexpected saved Alpha order: ${order}. Expected ${expectedOrder}.`);
}

export async function resolveWorkstreamFixtureHome(worktree: string, dir: string) {
  const root = await NodeFSP.realpath(worktree);
  const home = NodePath.resolve(root, dir);
  const relative = NodePath.relative(root, home);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  )
    throw new Error("The fixture home must be inside this worktree.");
  const parent = NodePath.dirname(home);
  if ((await NodeFSP.realpath(parent)) !== parent)
    throw new Error("The fixture home's parent must not be symlinked.");
  return home;
}

const decodeRuntime = Schema.decodeUnknownSync(Schema.fromJsonString(PersistedServerRuntimeState));

export function workstreamFixtureOrigin(runtime: PersistedServerRuntimeState) {
  const origin = new URL(runtime.origin);
  if (
    runtime.pid <= 0 ||
    runtime.serviceManaged ||
    runtime.host !== "127.0.0.1" ||
    origin.origin !== `http://127.0.0.1:${runtime.port}` ||
    runtime.origin !== origin.origin
  )
    throw new Error("The fixture requires its own loopback development server.");
  return origin.origin;
}

const fixtureIdentity = Schema.Struct({
  pid: Schema.Int,
  startedAt: Schema.String,
  scenario: Schema.Literals(["tied", "keyless"]),
});
const decodeTicket = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }));
const decodeIdentity = Schema.decodeUnknownSync(Schema.fromJsonString(fixtureIdentity));
const encodeIdentity = Schema.encodeSync(Schema.fromJsonString(fixtureIdentity));

async function readRuntime(home: string) {
  if ((await NodeFSP.realpath(runtimeFile(home))) !== runtimeFile(home))
    throw new Error("The fixture runtime descriptor must not be symlinked.");
  const runtime = decodeRuntime(await NodeFSP.readFile(runtimeFile(home), "utf8"));
  workstreamFixtureOrigin(runtime);
  process.kill(runtime.pid, 0);
  return runtime;
}

async function waitForRuntime(home: string, signal: AbortSignal) {
  for (let attempt = 0; attempt < 240; attempt++) {
    signal.throwIfAborted();
    try {
      return await readRuntime(home);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    await NodeTimersPromises.setTimeout(250, undefined, { signal });
  }
  throw new Error("Timed out waiting for the fixture runtime descriptor.");
}

const mutateProject = async (
  origin: string,
  token: string,
  project: { id: ProjectId; title: string; cwd: string },
  signal: AbortSignal,
) => {
  const response = await fetch(`${origin}/api/projects/mutate`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      type: "project.create",
      commandId: commandId(project.id),
      projectId: project.id,
      title: project.title,
      workspaceRoot: project.cwd,
    }),
    signal,
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Fixture project creation failed (HTTP ${response.status}).`);
  await response.arrayBuffer();
};

async function operate(
  home: string,
  runtime: PersistedServerRuntimeState,
  signal: AbortSignal,
  scenario: Scenario,
  expected?: Expected,
) {
  const baseline = scenarios[scenario];
  signal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const origin = workstreamFixtureOrigin(runtime);
  const { stdout } = await execFile(
    process.execPath,
    [
      "apps/server/src/bin.ts",
      "auth",
      "session",
      "issue",
      "--token-only",
      "--label",
      "Workstream order fixture",
      "--base-dir",
      home,
    ],
    { cwd: root, env: fixtureEnvironment, signal, timeout: 10_000 },
  );
  const token = stdout.trim();
  if (!token) throw new Error("The fixture server did not issue a session.");
  const response = await fetch(`${origin}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    signal,
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(`Fixture socket authentication failed (HTTP ${response.status}).`);
  const { ticket } = decodeTicket(await response.json());
  const socket = new URL("/ws", origin);
  socket.protocol = "ws:";
  socket.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
  socket.searchParams.set("wsTicket", ticket);
  if (expected === undefined) {
    const projects = [
      { id: primary, title: "Primary", cwd: NodePath.join(home, "projects", "Primary") },
      { id: secondary, title: "Secondary", cwd: NodePath.join(home, "projects", "Secondary") },
    ];
    for (const project of projects) {
      await NodeFSP.mkdir(project.cwd, { recursive: true });
      // Separate repositories keep the sidebar project filter from coalescing both fixture projects.
      await execFile("git", ["init", "--quiet", "--initial-branch=main"], {
        cwd: project.cwd,
        env: fixtureEnvironment,
        signal,
        timeout: 5_000,
      });
      await mutateProject(origin, token, project, signal);
    }
  }
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(socket.href)),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerJson),
  );
  const readback = Effect.gen(function* () {
    const client = yield* RpcClient.make(WsRpcGroup);
    const dispatch = (command: OrchestrationV2Command) => client[RPC.dispatchCommand](command);
    if (expected === undefined) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const alpha: PersonalWorkstream = {
        id: alphaId,
        name: "Alpha",
        lifecycle: "active",
        color: null,
        orderKey: "m",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        rev: 1,
        origin: "workstream-order-fixture",
      };
      const { workstream } = yield* client["workstreamsPersonal.put"]({ workstream: alpha });
      for (const seed of baseline) {
        const id = threadId(seed.title);
        yield* dispatch({
          type: "thread.create",
          commandId: commandId(`create:${id}`),
          threadId: id,
          projectId: seed.projectId,
          title: seed.title,
          titleRenamed: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("devReplay"),
            model: "showcase",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        if (seed.orderKey !== null)
          yield* dispatch({
            type: "thread.active.reorder",
            commandId: commandId(`order:${id}`),
            threadId: id,
            orderKey: seed.orderKey,
          });
        if (seed.workstreamId !== null)
          yield* client["workstreamsPersonal.assign"]({
            threadId: id,
            workstream,
            expectedRevision: 0,
          });
        if (seed.snoozed)
          yield* dispatch({
            type: "thread.snooze",
            commandId: commandId(`snooze:${id}`),
            threadId: id,
            snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 })),
          });
      }
    }
    const snapshot = yield* client["workstreamsPersonal.subscribe"]({}).pipe(Stream.runHead);
    const projections = yield* Effect.forEach(baseline, ({ title }) =>
      client[RPC.getThreadProjection]({ threadId: threadId(title) }),
    );
    return { snapshot, projections };
  });
  const { snapshot, projections } = await Effect.runPromise(
    readback.pipe(Effect.provide(protocol), Effect.scoped, Effect.timeout("20 seconds")),
    { signal },
  ).catch((cause: unknown) => {
    if (signal.aborted) throw signal.reason;
    const message = cause instanceof Error ? cause.message : "Fixture RPC failed.";
    throw new Error(message.replaceAll(ticket, "[redacted]").replaceAll(token, "[redacted]"), {
      cause,
    });
  });

  if (snapshot._tag === "None") throw new Error("Missing Workstream snapshot.");
  const assignments = new Map(
    snapshot.value.assignments.map(({ threadId, workstreamId }) => [threadId, workstreamId]),
  );
  const fixtureIds = new Set(baseline.map(({ title }) => threadId(title)));
  if (
    snapshot.value.assignments.some(
      ({ threadId, workstreamId }) => workstreamId === alphaId && !fixtureIds.has(threadId),
    )
  )
    throw new Error("Unexpected member in Alpha.");
  const rows = projections.map(({ thread, messages, runs }) => {
    if (messages.length || runs.length || thread.pinnedAt != null)
      throw new Error(`Unexpected fixture history or pin for ${thread.title}.`);
    return {
      id: thread.id,
      title: thread.title,
      projectId: thread.projectId,
      anchorEpochMs: Math.max(
        DateTime.toEpochMillis(thread.createdAt),
        thread.unsettledAt == null ? 0 : DateTime.toEpochMillis(thread.unsettledAt),
      ),
      snoozed: thread.snoozedUntil != null,
      orderKey: thread.activeOrderKey ?? null,
      workstreamId: assignments.get(thread.id) ?? null,
    };
  });
  verifyWorkstreamOrder(rows, expected ?? "refused", scenario);
}

async function stopFixtureRunner(
  child: NodeChildProcess.ChildProcess | undefined,
  exited: Promise<number | null> | undefined,
) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  // The dev runner owns its detached children. Let it finish its scoped shutdown.
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
  await exited;
}

async function serve(home: string, scenario: Scenario) {
  // Exclusive mkdir rejects files, directories, and dangling symlinks at the destination.
  await NodeFSP.mkdir(home, { mode: 0o700 });
  const controller = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const stop = () => controller.abort();
  for (const signal of signals) process.on(signal, stop);
  let child: NodeChildProcess.ChildProcess | undefined;
  let exited: Promise<number | null> | undefined;
  try {
    child = NodeChildProcess.spawn(
      "vp",
      [
        "run",
        "dev",
        "--no-seed",
        "--no-auto-bootstrap-project-from-cwd",
        "--home-dir",
        home,
        "--host",
        "127.0.0.1",
      ],
      {
        cwd: root,
        env: fixtureEnvironment,
        detached: true,
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    exited = new Promise((resolve, reject) => {
      child!.once("error", reject);
      child!.once("exit", resolve);
    });
    const signal = controller.signal;
    const earlyExit = exited.then((code) => {
      throw new Error(`The fixture dev runner exited (${code ?? "signal"}).`);
    });
    const runtime = await Promise.race([waitForRuntime(home, signal), earlyExit]);
    // Only publish a usable fixture marker after the server readback agrees with the baseline.
    await Promise.race([operate(home, runtime, signal, scenario), earlyExit]);
    await NodeFSP.writeFile(
      NodePath.join(home, fixtureMarker),
      encodeIdentity({ ...runtime, scenario }),
      {
        flag: "wx",
      },
    );
    console.log(`Workstream order fixture ready at ${runtime.devUrl ?? runtime.origin}`);
    if (scenario === "keyless")
      console.log(
        "Disable the Working section. Filter to Primary and drop U1 before A1 (refused). Select All projects and drop U1 after A2 (placed). Reload to see A1,A2,U1,A3.",
      );
    await Promise.race([
      earlyExit,
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
  } catch (error) {
    // An operator signal cancels startup or serving. Startup and unexpected child exits still fail.
    if (!(controller.signal.aborted && error instanceof Error && error.name === "AbortError"))
      throw error;
  } finally {
    controller.abort();
    try {
      await stopFixtureRunner(child, exited);
      await NodeFSP.rm(home, { recursive: true });
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }
}

async function main() {
  const {
    positionals: [action, ...rest],
    values,
  } = NodeUtil.parseArgs({
    options: {
      "home-dir": { type: "string" },
      expect: { type: "string" },
      scenario: { type: "string" },
    },
    allowPositionals: true,
  });
  const dir = values["home-dir"];
  const expected = values.expect;
  const scenario = values.scenario ?? "tied";
  if (
    !dir ||
    rest.length ||
    (scenario !== "tied" && scenario !== "keyless") ||
    !(
      (action === "serve" && expected === undefined) ||
      (action === "verify" &&
        values.scenario === undefined &&
        (expected === "refused" || expected === "placed"))
    )
  )
    throw new Error(
      "Use serve --home-dir <dir> [--scenario tied|keyless] or verify --home-dir <dir> --expect refused|placed.",
    );
  const home = await resolveWorkstreamFixtureHome(root, dir);
  if (action === "serve") return serve(home, scenario);
  if ((await NodeFSP.realpath(home)) !== home)
    throw new Error("The fixture home must not be symlinked.");
  const runtime = await readRuntime(home);
  const marker = NodePath.join(home, fixtureMarker);
  if ((await NodeFSP.realpath(marker)) !== marker)
    throw new Error("The fixture marker must not be symlinked.");
  const identity = decodeIdentity(await NodeFSP.readFile(marker, "utf8"));
  if (identity.pid !== runtime.pid || identity.startedAt !== runtime.startedAt)
    throw new Error("The runtime no longer matches the seeded fixture.");
  await operate(
    home,
    runtime,
    AbortSignal.timeout(30_000),
    identity.scenario,
    expected as Expected,
  );
  console.log(`Verified saved Workstream order (${expected}).`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Workstream order fixture failed.");
    process.exitCode = 1;
  }
}
