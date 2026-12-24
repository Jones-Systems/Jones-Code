// oxlint-disable effecttsgo/node-builtin-import -- The harness hashes with node:crypto and observes through node:sqlite, so it adds no dependency.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";
import * as BaseSchemasContract from "@t3tools/contracts/baseSchemas";
import * as OrchestrationV2Contract from "@t3tools/contracts/orchestrationV2";
import * as OrchestratorMcpContract from "@t3tools/contracts/orchestratorMcp";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Links from "../../peer/PeerLinks.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { LinkedRequestSentAtOverride } from "../peerTransport/LinkedRequestContext.ts";
import { withTestMigrationTemplate } from "../persistence/migrationTemplate.ts";
import * as IntentStore from "../remoteDelegation/IntentStore.ts";
import { DELEGATED_LAUNCH_CANCELLATION_VERSION } from "../remoteDelegation/LaunchCancellation.ts";
import { DELEGATED_LAUNCH_LOOKUP_VERSION } from "../remoteDelegation/LaunchLookup.ts";
import * as Lifecycle from "../remoteDelegation/Lifecycle.ts";
import * as ObservationSupport from "../remoteDelegation/ObservationSupport.ts";
import { makeOriginLookup } from "../remoteDelegation/OriginLookup.ts";
import { envelope as fixture } from "../remoteDelegation/RemoteDelegation.testkit.ts";
import { canonicalJson, terminalRetentionCutoff } from "../remoteDelegation/shared.ts";

/**
 * Deterministic simulation of launch intents (W12 DST-3). Real: the intent store, the lifecycle,
 * the origin lookup and SQLite, reopened at each restart. Simulated: the network, the receiving
 * server, the local orchestrator port, owner decisions, time and randomness. Every action runs
 * as a `TestClock` wake-up, so a seed fixes the interleaving.
 */
export type Invariant =
  | "at-most-once"
  | "honest-disposition"
  | "payload-binding"
  | "restart-durability"
  | "convergence";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
class SimViolation extends Data.TaggedError("SimViolation")<{
  readonly seed: number;
  readonly step: number;
  readonly invariant: Invariant;
  readonly detail: string;
  readonly trace: ReadonlyArray<string>;
}> {
  override get message() {
    return `DST-3 seed ${this.seed}, step ${this.step}: ${this.invariant} violated: ${this.detail}\n${this.trace.join("\n")}`;
  }
}

/** mulberry32: every simulated choice draws from this one seeded stream, in program order. */
const makePrng = (seed: number) => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const between = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <A>(items: ReadonlyArray<A>): A => items[between(0, items.length - 1)]!;
  return { next, between, pick };
};

const PARENT = fixture.request.parentThreadId;
const DESTINATION = fixture.environmentId;
const projectId = fixture.launch.projectId!;
const EPOCH = Date.UTC(2026, 9, 21);
const TABLES = [
  "jones_remote_delegation_intents",
  "orchestration_command_receipts",
  "orchestration_v2_projection_subagents",
];
const INTENTS = `SELECT *, json_extract(envelope_json, '$.launch.clientRequestId') AS launch_key
  FROM jones_remote_delegation_intents ORDER BY command_id`;
const TASKS = "SELECT payload_json FROM orchestration_v2_projection_subagents ORDER BY subagent_id";
const FEATURES = {
  remoteTaskObservationVersion: ObservationSupport.version,
  delegatedLaunchCancellationVersion: DELEGATED_LAUNCH_CANCELLATION_VERSION,
  delegatedLaunchLookupVersion: DELEGATED_LAUNCH_LOOKUP_VERSION,
};
const LINK = { linkedAt: DateTime.makeUnsafe(fixture.linkedAt), access: "full-access" };
const LINKS = {
  currentGeneration: () => Effect.succeedSome(fixture.linkGeneration),
  get: () => Effect.succeedSome(LINK),
};

const encodeJson = (value: unknown) => JSON.stringify(value);
const decodeJson = (text: string): unknown => JSON.parse(text);
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

type Task = OrchestrationV2Contract.OrchestrationV2Subagent;
type Command = Parameters<Threads.ThreadManagementService["Service"]["dispatch"]>[0];
type WireInput = { readonly clientRequestId?: string; readonly wireRequestId?: string };
type Wire = [McpThreadInvocationScope, { readonly name: string }, unknown, WireInput];
type Reply = Exit.Exit<unknown, OrchestratorMcpContract.OrchestratorMcpFailure>;
type Launch = { readonly threadId?: string | null; readonly runId?: string | null };
type Row = Record<"command_id" | "created_at" | "request_json" | "envelope_json", string> & {
  readonly launch_key: string;
  readonly launched_json: string | null;
  readonly task_id: string | null;
  readonly launch_started: number;
  readonly status: "pending" | "recorded" | "stopped" | "denied";
};
/** What the receiving server holds for one wire request id. */
interface Remote {
  readonly launchKey: string;
  payload?: string;
  threadId?: string;
  runId?: string;
  /** A cancellation closed the key before any thread existed: a late launch is refused. */
  fenced?: boolean;
  /** A cancellation closed a shell thread: its first run never starts. */
  startFenced?: boolean;
  admission?: { readonly id: string; readonly bindingDigest: string; status: string };
}

const connect = (database: string, scope: Scope.Scope) =>
  Layer.buildWithScope(NodeSqliteClient.layer({ filename: database }), scope).pipe(
    Effect.map((context) => Context.get(context, SqlClient.SqlClient)),
    Effect.tap((sql) => sql`PRAGMA foreign_keys = ON`),
    Effect.orDie,
  );

let databases = 0;
/**
 * One migrated shared-cache in-memory database for a run of histories, named per thread as shared
 * cache spans the process. This scope keeps it alive, so a restart really reconnects.
 */
export const makeDatabase = Effect.gen(function* () {
  const database = `file:launch-intent-sim-${NodeWorkerThreads.threadId}-${++databases}?mode=memory&cache=shared`;
  const keeper = yield* connect(database, yield* Effect.scope);
  yield* withTestMigrationTemplate(runMigrations()).pipe(
    Effect.provideService(SqlClient.SqlClient, keeper),
    Effect.orDie,
  );
  return database;
});

const history = Effect.fnUntraced(function* (database: string, seed: number, steps: number) {
  const prng = makePrng(seed);
  const clock = yield* TestClock.testClockWith(Effect.succeed);
  yield* TestClock.setTime(EPOCH);
  const counts: Record<string, number> = {};
  const count = (name: string, by = 1) => (counts[name] = (counts[name] ?? 0) + by);
  const trace: Array<string> = [];
  const log = (event: string) => trace.push(`${clock.currentTimeMillisUnsafe() - EPOCH} ${event}`);
  let violation: { readonly invariant: Invariant; readonly detail: string } | undefined;
  const violate = (invariant: Invariant, detail: string) => (violation ??= { invariant, detail });
  const profile = {
    keys: prng.between(1, 3),
    preSend: prng.pick([0, 0.1, 0.25]),
    lostReply: prng.pick([0, 0.15, 0.3]),
    slow: prng.pick([0, 0.1, 0.3]),
    hold: prng.pick([0, 0.2, 0.5]),
    shell: prng.pick([0, 0.25]),
    refuse: prng.pick([0, 0.1]),
    hiccup: prng.pick([0, 0.1]),
    race: prng.pick([0, 0, 0.05, 0.15]),
    balk: prng.pick([0, 0, 0.1]),
  };
  log(`profile ${encodeJson(profile)}`);
  const keys = Array.from({ length: profile.keys }, (_, index) => `key-${index}`);
  const world = yield* Effect.scope;
  let healed = false;
  let crashRequested = false;
  /** Runs an effect as a clock wake-up, so the clock orders it against every other fiber. */
  const after = (scope: Scope.Scope, millis: number, effect: Effect.Effect<unknown>) =>
    Effect.forkIn(Effect.andThen(Effect.sleep(millis), effect), scope, { startImmediately: true });
  // The harness observes through its own connection, which sees only what the server committed.
  const observer = new NodeSqlite.DatabaseSync(database);
  yield* Effect.addFinalizer(() => Effect.sync(() => observer.close()));
  for (const table of TABLES) observer.exec(`DELETE FROM ${table}`);
  const reader = <A>(sql: string) => {
    const statement = observer.prepare(sql);
    return () => statement.all() as unknown as Array<A>;
  };
  const rows = reader<Row>(INTENTS);
  const payloads = reader<{ payload_json: string }>(TASKS);
  const tasks = () => payloads().map((row) => decodeJson(row.payload_json) as Task);
  const receipts = reader<{ command_id: string }>(`SELECT * FROM ${TABLES[1]} ORDER BY 1`);

  // The receiving server: an atomic model of its launch, lookup and cancel contract.
  const remotes = new Map<string, Remote>();
  const seen = (key: string) => [...remotes.values()].filter((it) => it.launchKey === key);
  const launches = new Map<string, Array<Remote>>();
  const wires = new Map<string, Set<string>>();
  const ids = ({ threadId = null, runId = null }: Launch = {}) => ({ projectId, threadId, runId });
  const createThread = Effect.fnUntraced(function* (remote: Remote) {
    const ordinal = count("remoteLaunches");
    remote.threadId = `remote:thread:${ordinal}`;
    launches.set(remote.launchKey, [...(launches.get(remote.launchKey) ?? []), remote]);
    log(`receiver created ${remote.threadId} for ${remote.launchKey}`);
    const start = Effect.sync(() => {
      if (remote.startFenced) return;
      remote.runId = `remote:run:${ordinal}`;
      log(`receiver started ${remote.runId}`);
    });
    // A shell thread exists before its first run does.
    if (prng.next() >= profile.shell) yield* start;
    else yield* after(world, healed ? 1 : prng.between(1_000, 600_000), start);
  });
  const decide = Effect.fnUntraced(function* (remote: Remote, approve: boolean) {
    if (remote.admission?.status !== "held") return;
    remote.admission.status = approve ? "dispatched" : "denied";
    log(`owner ${approve ? "approved" : "denied"} ${remote.admission.id}`);
    if (approve) yield* createThread(remote);
  });
  const refusal = (
    code: OrchestratorMcpContract.OrchestratorMcpFailure["code"],
    remote?: Remote,
  ) => {
    // A reply carries the admission as it was when the receiver answered.
    const admission = remote?.admission && { remoteAdmission: { ...remote.admission } as never };
    return Exit.fail(
      new OrchestratorMcpContract.OrchestratorMcpFailure({ code, message: code, ...admission }),
    );
  };
  const receive = Effect.fnUntraced(function* (namespace: string, tool: string, input: WireInput) {
    if (tool === "orchestrator_capabilities") return Exit.succeed({ features: FEATURES });
    if (tool === "t3_delegated_launch_lookup") {
      // Plain absence could race an in-flight launch, so only a fence proves no effect.
      const found = remotes.get(input.wireRequestId!);
      const state = found?.threadId ? "created" : found?.fenced ? "known_no_effect" : "unknown";
      return Exit.succeed({ state, ...ids(found) });
    }
    const launchKey = input.clientRequestId!;
    const wireId = forwardedRequestId(namespace, launchKey);
    const remote: Remote = remotes.get(wireId) ?? { launchKey };
    remotes.set(wireId, remote);
    if (tool === "t3_delegated_launch_cancel") {
      if (remote.runId !== undefined) return Exit.succeed({ state: "started", ...ids(remote) });
      // Closing fences an absent launch or a shell thread's first run, and withdraws a hold.
      if (remote.threadId === undefined) remote.fenced = true;
      else remote.startFenced = true;
      if (remote.admission?.status === "held") remote.admission.status = "cancelled";
      log(`receiver closed ${launchKey}`);
      return Exit.succeed({ state: "closed", projectId });
    }
    if (tool !== "t3_thread_launch") return yield* Effect.die(`Unexpected tool ${tool}`);
    // An outright refusal of one attempt says nothing about what an earlier attempt did.
    if (!healed && prng.next() < profile.balk) return refusal("provider_unavailable");
    const payload = canonicalJson(input);
    remote.payload ??= payload;
    if (remote.payload !== payload) return refusal("request_conflict");
    if (remote.threadId === undefined) {
      if (remote.fenced) return refusal("launch_fenced");
      if (remote.admission === undefined && prng.next() < profile.hold) {
        const id = `admission:${remotes.size}:${launchKey}`;
        remote.admission = { id, bindingDigest: sha256(id), status: "held" };
        // The owner decides eventually, so a held launch cannot poll forever.
        const approve = prng.next() < 0.6;
        const decision = Effect.suspend(() => decide(remote, approve));
        yield* after(world, prng.between(5_000, 300_000), decision);
      }
      if (remote.admission?.status === "held") return refusal("remote_admission_pending", remote);
      if (remote.admission) return refusal("remote_admission_denied", remote);
      yield* createThread(remote);
    }
    const { modelSelection } = fixture.launch;
    return Exit.succeed({ ...ids(remote), status: "running", modelSelection });
  });

  // The network: seeded pre-send failures, lost replies and delays in both directions.
  const unreachable = () =>
    new OrchestratorMcpContract.OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Simulated network.",
    });
  const delay = () =>
    healed ? 1 : prng.next() < profile.slow ? prng.between(1_000, 90_000) : prng.between(1, 40);
  const call = Effect.fnUntraced(function* (...[scope, tool, , input]: Wire) {
    const id = count("networkCalls");
    if (tool.name === "t3_thread_launch") yield* onLaunchSent(scope, input);
    const sent = healed || prng.next() >= profile.preSend;
    const answered = healed || prng.next() >= profile.lostReply;
    const fate = !sent ? "pre-send failure" : answered ? "ok" : "lost reply";
    log(`net ${id} ${tool.name} ${fate}`);
    // A request on the wire reaches the receiver even if this server crashes meanwhile.
    const reply = yield* Deferred.make<unknown, OrchestratorMcpContract.OrchestratorMcpFailure>();
    const deliver = Effect.suspend(() => receive(scope.requestNamespace, tool.name, input));
    const landing = Effect.flatMap(deliver, (exit) => Deferred.done(reply, exit));
    if (sent) yield* after(world, delay(), landing);
    if (fate !== "ok") {
      count(sent ? "lostReplies" : "preSendFailures");
      yield* Effect.sleep(delay());
      return yield* unreachable();
    }
    const result = yield* Deferred.await(reply);
    yield* Effect.sleep(delay());
    log(`net ${id} replied`);
    return result as never;
  });
  // Instant channels for invariant lookups: the receiver's true answer, or no answer.
  const answer = (...[scope, tool, , input]: Wire) =>
    Effect.flatMap(receive(scope.requestNamespace, tool.name, input), (exit): Reply => exit);
  const silent = () => Effect.fail(unreachable());

  /** One server process's orchestrator port, durable in the real receipt and task tables. */
  const makeOrchestrator = (sql: SqlClient.SqlClient) => {
    const stored = sql.unsafe<{ readonly payload_json: string }>(TASKS).pipe(
      Effect.map((found) => found.map((row) => decodeJson(row.payload_json) as Task)),
      Effect.orDie,
    );
    const save = (task: Task) =>
      Effect.orDie(sql`INSERT OR REPLACE INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, driver, origin, status, updated_at, payload_json)
        VALUES (${task.id}, ${task.threadId}, ${task.runId}, ${task.parentNodeId}, 'remote', 'remote',
          ${task.origin}, ${task.status}, ${fixture.linkedAt}, ${encodeJson(task)})`);
    const getCommandReceipt = (commandId: BaseSchemasContract.CommandId) =>
      sql`SELECT status, aggregate_id AS threadId, command_type AS commandType
        FROM orchestration_command_receipts WHERE command_id = ${commandId}`.pipe(
        Effect.map(([row]) => Option.fromUndefinedOr(row)),
        Effect.orDie,
      );
    const refused = ({ commandId, type: commandType }: Command) =>
      new OrchestratorDispatchError({ commandId, commandType, cause: "Simulated refusal." });
    const dispatch = Effect.fnUntraced(function* (command: Command) {
      const done = { sequence: 2, storedEvents: [] };
      const all = "taskId" in command ? yield* stored : [];
      const task = all.find(({ id }) => "taskId" in command && id === command.taskId);
      switch (command.type) {
        case "message.dispatch":
          log(`notice ${command.commandId}`);
          return done;
        case "delegated_task.remote.hold":
          if (task?.result === null && task.remoteChild === undefined)
            yield* save({ ...task, status: "waiting", progress: command.progress });
          return done;
        case "delegated_task.remote.bind": {
          // The first binding stands. A cancellation before it still owes the child's stop.
          const owed = task?.result === null ? {} : { stoppedThere: false };
          if (task !== undefined && task.remoteChild === undefined)
            yield* save({ ...task, remoteChild: { ...command.remoteChild, ...owed } });
          return done;
        }
        case "delegated_task.remote.complete":
          // The first result stands: the dispatcher refuses a completion that records nothing.
          if (task?.result !== null) return task?.remoteChild ? done : yield* refused(command);
          yield* save({ ...task, result: command.result, status: command.status });
          return done;
        case "delegated_task.remote.request": {
          const { commandId, parentThreadId: threadId, parentRunId: runId, parentNodeId } = command;
          const seen = Option.getOrUndefined(yield* getCommandReceipt(commandId));
          if (seen?.status === "rejected") return yield* refused(command);
          if (seen !== undefined) return { ...done, replayed: true };
          // A transient local failure leaves no receipt; a refusal is a durable rejection.
          if (prng.next() < profile.hiccup) return yield* refused(command);
          const status = prng.next() < profile.refuse ? "rejected" : "accepted";
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
            VALUES (${commandId}, 'thread', ${threadId}, ${command.type},
              ${DateTime.formatIso(yield* DateTime.now)}, 1, ${status}, NULL)`.pipe(Effect.orDie);
          if (status === "rejected") return yield* refused(command);
          const id = derive.delegatedTaskNode({ commandId });
          const lineage = { id, threadId, runId, parentNodeId, childThreadId: null };
          const fresh = { origin: "app_owned", driver: "remote", status: "running", result: null };
          const created = { ...lineage, ...fresh } as Task;
          yield* save(created);
          // Crash point: the reservation committed but the intent has not indexed its task.
          if (!healed && prng.next() < 0.05) {
            crashRequested = true;
            log("crash after reservation");
            return yield* Effect.never;
          }
          const event = { type: "subagent.updated", payload: created };
          return { sequence: 1, storedEvents: [{ event }] };
        }
        default:
          return yield* Effect.die(`Unexpected command ${command.type}`);
      }
    });
    const getThreadRecords = (_t: unknown, _k: unknown, only?: { subagentIds?: Array<string> }) =>
      Effect.map(stored, (all) => ({
        subagents: all.filter(({ id }) => only?.subagentIds?.includes(id) ?? true),
      }));
    return { dispatch, getThreadRecords, getCommandReceipt };
  };
  const boot = Effect.gen(function* () {
    // One scope: closing it interrupts the fibers, then closes the connection they used.
    const scope = yield* Scope.make();
    const sql = yield* connect(database, scope);
    const port = makeOrchestrator(sql);
    const [receipt, records] = [port.getCommandReceipt as never, port.getThreadRecords as never];
    const lifecycle = yield* Lifecycle.make(
      (_parent, taskId) => Effect.asVoid(Effect.sync(() => log(`bound ${taskId}`))),
      records,
    ).pipe(
      Effect.provideService(Threads.ThreadManagementService, port as never),
      Effect.provideService(Forwarding.PeerForwarding, { call } as never),
      Effect.provideService(Links.PeerLinks, LINKS as never),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(Scope.Scope, scope),
    );
    const store = yield* IntentStore.make.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const via = (channel: unknown) =>
      makeOriginLookup(store, receipt, records, { call: channel } as never).lookup;
    const lookups = { reachable: via(answer), unreachable: via(silent) };
    return { scope, sql, lifecycle, lookups };
  });
  let server = yield* boot;
  const shutdown = Effect.suspend(() => Scope.close(server.scope, Exit.void));
  yield* Effect.addFinalizer(() => shutdown);
  /** Runs an action on the server, then waits for every fiber it touched to suspend. */
  const act = (effect: Effect.Effect<unknown>) =>
    Effect.andThen(after(server.scope, 1, effect), TestClock.adjust(1));
  const snapshot = Effect.suspend(() =>
    Effect.forEach(TABLES, (table) => server.sql.unsafe(`SELECT * FROM ${table} ORDER BY 1`)),
  ).pipe(Effect.map(encodeJson), Effect.orDie);
  const restart = Effect.gen(function* () {
    count("restarts");
    log("restart");
    crashRequested = false;
    const committed = yield* snapshot;
    yield* shutdown;
    server = yield* boot;
    if ((yield* snapshot) !== committed)
      violate("restart-durability", "the reopened database differs from what the server wrote");
    yield* act(Effect.ignore(server.lifecycle.start));
  });

  // Clients: the retry prelude of Runtime.delegate, cancel and lookup.
  const scopeOf = (session: number): McpThreadInvocationScope => ({
    ...fixture.scope,
    requestNamespace: `provider:source:session-${session}`,
    thread: { ...fixture.scope.thread, providerSessionId: `session-${session}` },
    capabilities: new Set(["orchestration"]),
    client: undefined,
    issuedAt: 0,
  });
  const launchKeyOf = (key: string) => IntentStore.delegateLaunchKey(PARENT, key);
  const lookupOf = (key: string) => ({ clientRequestId: key, environmentId: DESTINATION });
  const requestOf = (key: string, v: number) => ({ ...lookupOf(key), task: `Task ${key} v${v}` });
  const rowFor = (key: string) => rows().find((row) => row.launch_key === launchKeyOf(key));
  const onLaunchSent = Effect.fnUntraced(function* (scope: Wire[0], input: WireInput) {
    const launchKey = input.clientRequestId!;
    const open = rows().filter((row) => row.launch_key === launchKey && row.status === "pending");
    // Write-ahead rule: the durable claim commits before the request leaves.
    if (!open.some((row) => row.launch_started === 1 && row.task_id !== null))
      violate("honest-disposition", `launch for ${launchKey} left before its durable claim`);
    const wireId = forwardedRequestId(scope.requestNamespace, launchKey);
    const sentAt = yield* LinkedRequestSentAtOverride;
    const wire = [wireId, sentAt, canonicalJson(input)].join(" ");
    wires.set(launchKey, (wires.get(launchKey) ?? new Set()).add(wire));
    // Cancellation race: the caller cancels while this request is on the wire.
    const racer = keys.find((key) => launchKeyOf(key) === launchKey)!;
    if (!healed && prng.next() < profile.race)
      yield* after(world, prng.between(1, 60), cancel(racer, "race-cancel"));
  });
  const delegate = Effect.fnUntraced(function* (key: string, variant: number, session: number) {
    const { lifecycle } = server;
    const scope = scopeOf(session);
    const request = requestOf(key, variant);
    const launchKey = launchKeyOf(key);
    const [namespace, name] = [scope.requestNamespace, key].map(encodeURIComponent);
    const commandId = BaseSchemasContract.CommandId.make(
      `command:mcp:${namespace}:remote-delegate:${name}`,
    );
    const bound = rowFor(key);
    const same = bound?.request_json === canonicalJson(request);
    const expected = bound === undefined ? "new" : same ? "same" : "mismatch";
    const id = count("clientCalls");
    log(`call ${id} delegate ${key} v${variant} session-${session} ${expected}`);
    const outcome = yield* Effect.gen(function* () {
      const replayed = yield* lifecycle.replay(commandId, request);
      if (replayed !== undefined) return replayed;
      const earlier = yield* lifecycle.byCallerKey(PARENT, launchKey, request);
      const resumed = earlier && (yield* lifecycle.replay(earlier.commandId, request));
      if (resumed !== undefined) return resumed;
      const { thread, environmentId, requestNamespace } = scope;
      const delegatedFrom = { environmentId, threadId: PARENT, title: "Parent" };
      const { launch } = fixture;
      const intent: IntentStore.IntentEnvelope = {
        ...fixture,
        scope: { environmentId, requestNamespace, thread },
        launch: { ...launch, message: request.task, clientRequestId: launchKey, delegatedFrom },
        request: { ...fixture.request, commandId, task: request.task },
      };
      return yield* lifecycle.submit(commandId, request, intent, launchKey);
    }).pipe(Effect.result);
    if (outcome._tag === "Failure") {
      const { code } = outcome.failure;
      log(`call ${id} failed ${code}`);
      if ((expected === "mismatch") !== (code === "invalid_request"))
        violate("payload-binding", `${expected} request for ${key} failed with ${code}`);
      return;
    }
    const { taskId } = outcome.success;
    log(`call ${id} returned ${taskId}`);
    const row = rows().find((entry) => entry.launch_key === launchKey && entry.task_id === taskId);
    if (expected === "mismatch")
      violate("payload-binding", `a different request for ${key} was accepted`);
    else if (row?.request_json !== canonicalJson(request))
      violate("payload-binding", `${key} returned a task its intent does not hold`);
  });
  const cancel = Effect.fnUntraced(function* (key: string, how = "cancel"): Effect.fn.Return<void> {
    const task = tasks().find(({ id }) => id === rowFor(key)?.task_id);
    // Runtime.cancel takes this path only while the task has no bound remote child.
    if (task === undefined || task.remoteChild !== undefined) return;
    const id = count("clientCalls");
    const commandId = BaseSchemasContract.CommandId.make(
      `command:remote-cancel:${task.id}:cancel:${id}`,
    );
    const cancelling = server.lifecycle.cancelPending(task, commandId, "simulated");
    log(`call ${id} ${how} ${key} ${(yield* Effect.result(cancelling))._tag}`);
  });
  const noEffectClaims = new Set<string>();
  const judge = (
    key: string,
    result: OrchestratorMcpContract.OrchestratorMcpDelegateTaskLookupResult,
    via: string,
  ) => {
    const created = launches.get(launchKeyOf(key)) ?? [];
    const { outcome, receiverThreadId: thread, receiverRunId: run } = result;
    if (outcome === "known_no_effect") noEffectClaims.add(launchKeyOf(key));
    const exists = created.some(
      (remote) => remote.threadId === thread && (run === null || run === remote.runId),
    );
    if (outcome === "known_no_effect" ? created.length > 0 : outcome === "confirmed" && !exists)
      violate(
        "honest-disposition",
        `${via} lookup reports ${outcome} ${thread}/${run} for ${key}, but the receiver created [${created.map((remote) => `${remote.threadId}/${remote.runId}`).join()}]`,
      );
  };
  const lookup = Effect.fnUntraced(function* (key: string) {
    const id = count("clientCalls");
    log(`call ${id} lookup ${key}`);
    const result = yield* server.lifecycle.lookup(scopeOf(1), lookupOf(key));
    log(`call ${id} looked up ${result.outcome}`);
    judge(key, result, "client");
  });

  // Invariants, checked after every step.
  let previous = new Map<string, Row>();
  const judged = new Map<string, string>();
  /** Fields that never change once they hold a value. */
  const writeOnce = (row: Row) => {
    const launched = row.launched_json === null ? {} : (decodeJson(row.launched_json) as Launch);
    const settled = row.status === "pending" ? null : row.status;
    const started = row.launch_started || null;
    const fields = [row.request_json, row.envelope_json, row.created_at, row.task_id, settled];
    return [...fields, started, launched.threadId ?? null, launched.runId ?? null];
  };
  const check = Effect.gen(function* () {
    count("invariantChecks");
    const [intents, all] = [rows(), tasks()];
    const cutoff = yield* terminalRetentionCutoff;
    const current = new Map(intents.map((row) => [row.command_id, row]));
    count("intents", intents.filter((row) => !previous.has(row.command_id)).length);
    count("expired", [...previous.keys()].filter((id) => !current.has(id)).length);
    // Restart durability: committed intents survive, and the ledger only moves forward.
    for (const [id, before] of previous) {
      const after = current.get(id);
      // Pruning may remove a row only when it is finished, past retention and without a task.
      const old = before.status !== "pending" && before.created_at < cutoff;
      const prunable = old && !all.some((task) => task.id === before.task_id);
      if (after === undefined && !prunable) violate("restart-durability", `intent ${id} vanished`);
      if (after === undefined) noEffectClaims.delete(before.launch_key);
      else if (writeOnce(before).some((was, at) => was !== null && was !== writeOnce(after)[at]))
        violate("restart-durability", `intent ${id} regressed`);
    }
    previous = current;
    for (const key of keys) {
      const launchKey = launchKeyOf(key);
      const mine = intents.filter((row) => row.launch_key === launchKey);
      const created = launches.get(launchKey) ?? [];
      // At most one launch per caller key: one intent, one wire request, one remote thread.
      const tally = [mine.length, wires.get(launchKey)?.size ?? 0, created.length];
      if (tally.some((total) => total > 1))
        violate("at-most-once", `${key} has intents/wire requests/remote threads: ${tally}`);
      // Honest disposition: no lookup, with or without the receiver, contradicts the receiver.
      // A lookup is a function of this state, so an unchanged state keeps its verdict.
      const state = encodeJson([
        mine,
        all.filter((task) => mine.some((row) => row.task_id === task.id)),
        receipts().filter((receipt) => mine.some((row) => row.command_id === receipt.command_id)),
        seen(launchKey),
      ]);
      if (judged.get(key) !== state) {
        judged.set(key, state);
        for (const [via, evaluate] of Object.entries(server.lookups))
          judge(key, yield* evaluate(scopeOf(1), lookupOf(key)), via);
      }
      if (noEffectClaims.has(launchKey) && created.length > 0)
        violate("honest-disposition", `${key} was reported known_no_effect and later launched`);
      const closed = mine.find((row) => row.status === "denied" || row.status === "stopped");
      const running = created.find((remote) => remote.runId !== undefined);
      if (closed !== undefined && running !== undefined)
        violate("honest-disposition", `${key} is ${closed.status} while ${running.runId} runs`);
    }
  });
  const fail = (step: number) =>
    new SimViolation({ seed, step, ...violation!, trace: trace.slice() });

  // The fault phase: seeded client calls, owner decisions, crashes and clock jumps.
  const held = () => [...remotes.values()].filter((remote) => remote.admission?.status === "held");
  for (let step = 0; step < steps; step++) {
    count("steps");
    const roll = prng.next();
    const key = prng.pick(keys);
    if (roll < 0.3)
      yield* act(delegate(key, prng.next() < 0.85 ? 0 : 1, prng.next() < 0.8 ? 1 : 2));
    else if (roll < 0.42) yield* act(cancel(key));
    else if (roll < 0.5) yield* act(lookup(key));
    else if (roll < 0.56) {
      if (held().length > 0) yield* act(decide(prng.pick(held()), prng.next() < 0.5));
    } else if (roll < 0.68) yield* restart;
    else {
      // Milliseconds to weeks: short jumps interleave replies, long ones cross retention.
      const scale = prng.pick([50, 50, 5_000, 5_000, 600_000, 600_000, 86_400_000 * 45]);
      const jump = prng.between(1, scale);
      log(`advance ${jump}`);
      yield* TestClock.adjust(jump);
    }
    if (crashRequested) yield* restart;
    yield* check;
    if (violation !== undefined) return yield* fail(step);
  }

  // Convergence: faults stop, owners decide, time passes and each caller retries.
  healed = true;
  log("healed");
  const settle = Effect.fnUntraced(function* (crash: boolean, cancelHolds: boolean) {
    if (violation !== undefined) return;
    count("steps");
    for (const remote of held()) yield* act(decide(remote, prng.next() < 0.5));
    yield* TestClock.adjust("2 hours");
    if (crash) yield* restart;
    for (const key of keys) {
      const row = rowFor(key);
      if (row === undefined) continue;
      // Each caller retries the request its key is bound to, or cancels a launch on hold.
      const variant = row.request_json === canonicalJson(requestOf(key, 0)) ? 0 : 1;
      if (!cancelHolds) yield* act(delegate(key, variant, 1));
      else if (row.status === "pending") yield* act(cancel(key));
    }
    yield* TestClock.adjust("2 hours");
    yield* check;
  });
  const pending = () => [...previous.values()].some((row) => row.status === "pending");
  // One round on the live server and one after a restart, then more only while needed.
  for (let round = 0; round < 4 && (round < 2 || pending()); round++)
    yield* settle(round % 2 === 1, false);
  // A launch may stay on hold only when a denial cannot disprove an earlier attempt and the
  // task says so. Cancelling is the documented way out; then every intent must be terminal.
  for (const key of keys) {
    const row = rowFor(key);
    if (row?.status !== "pending") continue;
    const task = tasks().find(({ id }) => id === row.task_id);
    const [remote] = seen(row.launch_key);
    log(`hold ${key} ${remote?.admission?.status ?? "-"} ${task?.status ?? "-"}`);
    if (
      remote?.threadId !== undefined ||
      remote?.admission?.status !== "denied" ||
      row.launch_started !== 1 ||
      task?.status !== "waiting" ||
      !/execution may already exist/.test(task.progress ?? "")
    )
      violate("convergence", `${key} is still pending without a truthful hold`);
  }
  if (pending()) yield* settle(false, true);
  for (const key of keys) {
    const row = rowFor(key);
    if (row === undefined) continue;
    const [remote] = launches.get(row.launch_key) ?? [];
    const task = tasks().find(({ id }) => id === row.task_id);
    const { outcome } = yield* server.lookups.reachable(scopeOf(1), lookupOf(key));
    log(`final ${key} ${row.status} ${outcome} ${remote?.threadId ?? "-"} ${remote?.runId ?? "-"}`);
    // A recorded intent is bound to the receiver's run; any other end left no run and a result.
    const child = task?.remoteChild;
    const bound = child?.threadId === remote?.threadId && child?.runId === remote?.runId;
    const ran = remote?.runId !== undefined;
    // Known gap: a launch refused outright settles locally, but neither side keeps proof
    // that nothing ran, so its lookup stays unknown.
    const blank = !seen(row.launch_key).some((it) => it.threadId || it.admission || it.fenced);
    if (row.status === "pending") violate("convergence", `${key} is still pending`);
    else if (outcome === "unknown" && !(blank && row.launch_started === 1))
      violate("convergence", `${key} is still unknown`);
    else if (row.status === "recorded" ? !ran || !bound : ran || task?.result === null)
      violate("convergence", `${key} settled as ${row.status}, which the receiver contradicts`);
  }
  if (violation !== undefined) return yield* fail(steps);
  /** Equal digests mean a byte-identical trace and final ledger. */
  return { seed, digest: sha256(encodeJson([trace, rows(), payloads()])), trace, counts };
});

/** Runs one seeded history and checks every invariant after every step. */
export const runHistory = (database: string, seed: number, steps = 24) =>
  history(database, seed, steps).pipe(
    Effect.scoped,
    // The lifecycle's warnings and its retry jitter stay inside the seeded history.
    Effect.provideService(Logger.CurrentLoggers, new Set()),
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: makePrng(seed ^ 0x9e3779b9).next,
      nextIntUnsafe: () => 0,
    }),
    Effect.provide(TestClock.layer()),
    // Fibers resume on microtasks, so a history never waits on the event loop.
    Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
  );
