// oxlint-disable effecttsgo/node-builtin-import -- The harness hashes with node:crypto and observes through node:sqlite, so it adds no dependency.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";
import * as BaseSchemasContract from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Random from "effect/Random";
import * as References from "effect/References";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { withTestMigrationTemplate } from "../persistence/migrationTemplate.ts";
import * as StartRefusals from "../startRefusal/Store.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import { readMonitorSettlementBlocker } from "../threadMonitor/guardedSettle.ts";
import * as Changes from "../threadResultDependencies/DependencyChanges.ts";
import {
  DependencyWakeCommit,
  type WakeCommit,
} from "../threadResultDependencies/DependencyCommit.ts";
import * as Reactor from "../threadResultDependencies/DependencyReactor.ts";
import { makeDependencyStore } from "../threadResultDependencies/DependencyStore.ts";
import * as Watch from "../threadResultDependencies/RequestWatch.ts";
import { makeCommit } from "../threadResultDependencies/Transactions.ts";
import * as Fixture from "../threadResultDependencies/testkit.ts";

/**
 * Deterministic simulation of result wakes and guarded settlement (W12 DST-2). Real: migrated
 * SQLite reopened at each restart, the event sink, the dependency store, reactor and request watch,
 * and both settle guards. Simulated: the orchestrator port, both agents, crashes, time and
 * randomness. Every action runs as a `TestClock` wake-up, so a seed fixes the order.
 */
export type Invariant =
  | "durability"
  | "at-most-once"
  | "wake-binding"
  | "settle-safety"
  | "outbox"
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
    return `DST-2 seed ${this.seed}, step ${this.step}: ${this.invariant} violated: ${this.detail}\n${this.trace.join("\n")}`;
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

const WAITER = BaseSchemasContract.ThreadId.make("waiter");
const RECEIVER = BaseSchemasContract.ThreadId.make("receiver");
const EPOCH = DateTime.toEpochMillis(Fixture.time);
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const OPEN = new Set(["sending", "awaiting", "resolved"]);
const ENDINGS = ["completed", "completed", "failed", "cancelled"] as const;
/** Dependency states only move forward; delivered and released are final in this model. */
const RANK: Record<string, number> = { sending: 0, awaiting: 1, resolved: 2, delivered: 3 };
const DEPENDENCIES = `SELECT dependency_id AS id, state, generation, request_id AS request,
  wake_message_id AS wake, outcome, result_text AS result, observation_json AS observation,
  changed_sequence AS changed FROM jones_thread_result_dependencies ORDER BY 1`;
const REQUESTS = `SELECT request_id AS id, message_id AS message, state, result_text AS result,
  requester_released_at AS releasedAt, changed_sequence AS changed
  FROM jones_thread_result_requests ORDER BY 1`;
const WAKES = `SELECT m.message_id AS id, json_extract(m.payload_json, '$.text') AS text, r.status
  FROM orchestration_v2_projection_messages m JOIN orchestration_v2_projection_runs r
  ON r.run_id = m.run_id WHERE m.thread_id = 'waiter'
  AND json_type(m.payload_json, '$.notification') = 'object' ORDER BY 1`;
const SETTLED = `SELECT json_extract(payload_json, '$.settledAt') AS at
  FROM orchestration_v2_projection_threads WHERE thread_id = 'waiter'`;
const SETTLE_EFFECTS =
  "SELECT command_id AS id FROM orchestration_v2_effect_outbox WHERE command_id LIKE 'settle:%' ORDER BY 1";
const SETTLE_RECEIPTS = `SELECT command_id AS id FROM orchestration_command_receipts
  WHERE command_id LIKE 'settle:%' AND status = 'accepted' ORDER BY 1`;
const HIGH_WATER = "SELECT COALESCE(MAX(sequence), 0) AS n FROM orchestration_events";

const encodeJson = (value: unknown) => JSON.stringify(value);
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

type Dep = Record<"id" | "state" | "observation", string> & {
  readonly generation: number;
  readonly changed: number;
} & Record<"request" | "wake" | "outcome" | "result", string | null>;
type Ask = Record<"id" | "message" | "state", string> & {
  readonly result: string | null;
  readonly releasedAt: string | null;
  readonly changed: number;
};
type Wake = { readonly id: string; readonly text: string; readonly status: string };
type Command = Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0];
const runOf = (row: Dep, wakes: ReadonlyArray<Wake>) =>
  wakes.find(({ id }) => id === row.wake)?.status ?? "-";
/** Released, or delivered with its wake's run ended: nothing left that the waiter owes. */
const finished = (row: Dep, wakes: ReadonlyArray<Wake>) =>
  row.state === "released" || (row.state === "delivered" && TERMINAL.has(runOf(row, wakes)));

const connect = (database: string, scope: Scope.Scope) =>
  Layer.buildWithScope(NodeSqliteClient.layer({ filename: database }), scope).pipe(
    Effect.map((context) => Context.get(context, SqlClient.SqlClient)),
    Effect.tap((sql) => sql`PRAGMA foreign_keys = ON`),
    Effect.orDie,
  );

let databases = 0;
/**
 * One migrated shared-cache in-memory database for a run of histories. This scope keeps it
 * alive, so a simulated restart really closes the server's connection and opens a new one.
 * Shared cache spans the process, so the name carries the thread that runs the histories.
 */
export const makeDatabase = Effect.gen(function* () {
  const name = `wake-settle-sim-${NodeWorkerThreads.threadId}-${++databases}`;
  const database = `file:${name}?mode=memory&cache=shared`;
  const keeper = yield* connect(database, yield* Effect.scope);
  yield* withTestMigrationTemplate(runMigrations()).pipe(
    Effect.provideService(SqlClient.SqlClient, keeper),
    Effect.orDie,
  );
  // A history clears every table the migrations left empty. Seeded tables refuse deletes.
  const observer = new NodeSqlite.DatabaseSync(database);
  const names = observer
    .prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main'
      AND type IN ('table', 'virtual') AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ readonly name: string }>;
  const empty = (name: string) =>
    observer.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get() === undefined;
  const tables = names.map(({ name }) => name).filter(empty);
  // AUTOINCREMENT counters outlive deleted rows; a history restarts the cleared tables' counters.
  const counters = `DELETE FROM sqlite_sequence WHERE name IN (${tables.map((name) => `'${name}'`).join()})`;
  observer.close();
  return { database, tables: [...tables.map((name) => `DELETE FROM "${name}"`), counters] };
});
export type Database = Effect.Success<typeof makeDatabase>;

const history = Effect.fnUntraced(function* (db: Database, seed: number, steps: number) {
  const { database, tables } = db;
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
    keys: prng.between(2, 3),
    refuse: prng.pick([0, 0.1, 0.25]),
    late: prng.pick([0, 0.15, 0.3]),
    twice: prng.pick([0, 0.15, 0.3]),
    lostAck: prng.pick([0, 0.15, 0.3]),
    slowAck: prng.pick([0, 0.2, 0.4]),
    crash: prng.pick([0, 0, 0.04, 0.08]),
    delay: prng.pick([0, 0.2, 0.5]),
    echo: prng.pick([0, 0.1, 0.3]),
    race: prng.pick([0, 0.3, 0.6]),
  };
  log(`profile ${encodeJson(profile)}`);
  const keys = Array.from({ length: profile.keys }, (_, index) => `key-${index}`);
  let healed = false;
  let crashRequested = false;
  /** A crash dropped a publication since the last check. */
  let lost = false;
  const roll = (chance: number) => !healed && prng.next() < chance;
  /** A counted, seeded delay. */
  const pause = (name: string, min: number, max: number) =>
    Effect.suspend(() => {
      count(name);
      return Effect.sleep(prng.between(min, max));
    });
  /** Runs an effect as a clock wake-up, so the clock orders it against every other fiber. */
  const after = (scope: Scope.Scope, millis: number, effect: Effect.Effect<unknown>) =>
    Effect.forkIn(Effect.andThen(Effect.sleep(millis), effect), scope, { startImmediately: true });
  // The harness observes through its own connection, which sees only what the server committed.
  const observer = new NodeSqlite.DatabaseSync(database);
  yield* Effect.addFinalizer(() => Effect.sync(() => observer.close()));
  observer.exec("PRAGMA foreign_keys = OFF");
  for (const statement of tables) observer.exec(statement);
  const reader = <A>(sql: string) => {
    const statement = observer.prepare(sql);
    return () => statement.all() as unknown as Array<A>;
  };
  const deps = reader<Dep>(DEPENDENCIES);
  const asks = reader<Ask>(REQUESTS);
  const wakes = reader<Wake>(WAKES);
  const settledAt = reader<{ readonly at: string | null }>(SETTLED);
  const effects = reader<{ readonly id: string }>(SETTLE_EFFECTS);
  const accepted = reader<{ readonly id: string }>(SETTLE_RECEIPTS);
  const highWater = reader<{ readonly n: number }>(HIGH_WATER);

  // The outbox's subscribers: seeded late and repeated deliveries, and loss when a crash lands.
  const emitted: Array<Changes.Change> = [];
  const wrap = (real: Changes.DependencyChanges["Service"], scope: Scope.Scope) =>
    Changes.DependencyChanges.of({
      ...real,
      publish: (change) =>
        Effect.suspend(() => {
          count("publications");
          // Publication follows commit: the observer must already see the committed facts.
          let visible = -1;
          try {
            visible = highWater()[0]!.n;
            deps();
            asks();
          } catch {
            visible = -1;
          }
          if (visible < change.sequence)
            violate("outbox", `publication ${change.sequence} preceded its commit (${visible})`);
          emitted.push(change);
          if (crashRequested || roll(profile.crash)) {
            // The process dies after the commit and before anyone hears of it.
            crashRequested = lost = true;
            count("lostPublications");
            log(`crash before publishing ${change.threadIds.join()}`);
            return Effect.void;
          }
          const deliver = real.publish(change);
          const late = roll(profile.delay);
          if (late) count("latePublications");
          const echo = roll(profile.echo);
          if (echo) count("repeatedPublications");
          return Effect.andThen(
            late ? after(scope, prng.between(1, 2_000), deliver) : deliver,
            echo ? after(scope, prng.between(1, 500), deliver) : Effect.void,
          );
        }),
    });

  let f: Effect.Success<typeof Fixture.seed>;
  let ordinal = 1;
  // The orchestrator's wake admission: the reactor's dispatch reaches the real event sink.
  const commitWake = (server: Server, command: Command, wake: WakeCommit, again: boolean) =>
    Effect.suspend(() => {
      if (command.type !== "message.dispatch" || command.notification === undefined)
        return Effect.die(`Unexpected dispatch ${command.type}`);
      const { text, notification } = command;
      const id = BaseSchemasContract.MessageId.make(
        again ? `${wake.messageId}:again` : wake.messageId,
      );
      const run = { ...f.run(`run:${id}`, WAITER, "queued", ++ordinal), userMessageId: id };
      const message = { ...f.message(id, run), text, notification };
      const commandId = BaseSchemasContract.CommandId.make(
        again ? `${command.commandId}:again` : command.commandId,
      );
      return server.sink.commitCommand({
        commandId,
        commandType: command.type,
        threadId: WAITER,
        acceptedAt: Fixture.time,
        dependencyWake: { ...wake, messageId: id },
        events: [
          f.event({ type: "run.created", threadId: WAITER, runId: run.id, payload: run }),
          f.event({ type: "message.updated", threadId: WAITER, runId: run.id, payload: message }),
        ],
        effects: [],
      });
    });
  const deliver = Effect.fnUntraced(function* (server: Server, command: Command) {
    const wake = yield* DependencyWakeCommit;
    if (wake === undefined || "kind" in wake) return yield* Effect.die("Unexpected dispatch.");
    const id = count("wakeDispatches");
    const { commandId, type: commandType } = command;
    const refused = (cause: string) =>
      new Orchestrator.OrchestratorDispatchError({ commandId, commandType, cause });
    log(`wake ${id} ${wake.dependencyId} g${wake.generation}`);
    if (roll(profile.refuse)) {
      count("refusedDispatches");
      log(`wake ${id} refused before commit`);
      return yield* refused("Simulated refusal.");
    }
    // A late wake lands after whatever happened meanwhile: release, settle or another wake.
    if (roll(profile.late)) yield* pause("lateWakes", 1_000, 120_000);
    if (roll(profile.twice)) {
      const second = Effect.exit(commitWake(server, command, wake, true));
      const report = Effect.tap(second, (exit) =>
        Effect.sync(() => log(`wake ${id} again ${exit._tag} ${count(`second${exit._tag}`)}`)),
      );
      yield* after(server.scope, prng.between(0, 50), report);
    }
    // Once a commit publishes the dependency as delivered or released, the reactor stops this
    // dispatch's follower. The primary attempt may then end interrupted, committed or not.
    const stopped = Effect.sync(() => log(`wake ${id} stopped ${count("stoppedWakes")}`));
    const primary = Effect.exit(commitWake(server, command, wake, false));
    const exit = yield* Effect.onInterrupt(primary, () => stopped);
    log(`wake ${id} ${exit._tag}`);
    if (exit._tag === "Failure") return yield* refused(`Rejected wake ${count("rejectedWakes")}.`);
    if (roll(profile.lostAck)) return yield* refused(`Lost reply ${count("lostAcks")}.`);
    if (roll(profile.slowAck)) yield* pause("slowAcks", 1_000, 90_000);
    return { sequence: exit.value.receipt.resultSequence, storedEvents: exit.value.storedEvents };
  });

  const boot = Effect.gen(function* () {
    // One scope: closing it interrupts the fibers, then closes the connection they used.
    const scope = yield* Scope.make();
    const sql = yield* connect(database, scope);
    const real = yield* Layer.buildWithScope(Changes.layer, scope);
    const changes = wrap(Context.get(real, Changes.DependencyChanges), scope);
    const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
      Layer.provideMerge(StartRefusals.layer),
    );
    const core = Layer.merge(stores, EventSink.layer.pipe(Layer.provide(stores))).pipe(
      Layer.provideMerge(Layer.succeed(Changes.DependencyChanges, changes)),
      Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
    );
    const context = yield* Layer.buildWithScope(core, scope);
    const store = makeDependencyStore(sql, makeJonesTablePresence(sql));
    const sink = Context.get(context, EventSink.EventSinkV2);
    const projection = Context.get(context, ProjectionStore.ProjectionStoreV2);
    const commit = makeCommit(sql, store, changes);
    const server = { scope, sql, context, sink, projection, store, commit };
    const port = Layer.mock(Orchestrator.OrchestratorV2)({
      ...unusedCorePorts(),
      getThreadRecords: (threadId, fields, filter) =>
        projection.getThreadRecords(threadId, fields, filter).pipe(Effect.orDie),
      getThreadEventSequence: (threadId) => sink.latestSequence({ threadId }).pipe(Effect.orDie),
      streamStoredEventsFrom: (input) => sink.stream(input).pipe(Stream.orDie),
      acquireDomainEvents: Effect.map(Effect.orDie(sink.latestSequence()), (afterSequence) =>
        Stream.orDie(Stream.map(sink.stream({ afterSequence }), ({ event }) => event)),
      ),
      restartContinuationPending: () => Effect.succeed(false),
      awaitRestartContinuation: () => Effect.void,
      delegatedTaskResultPending: () => Effect.succeed(false),
      recoveredQuestionPending: () => Effect.succeed(false),
      finalizeDelegatedTask: () => Effect.void,
      dispatch: (command) => deliver(server, command),
    });
    const peer = Layer.mock(Forwarding.PeerForwarding)({ call: () => Effect.die("No peer.") });
    const links = Layer.mock(PeerLinks.PeerLinks)({});
    const ports = Layer.mergeAll(Layer.succeedContext(context), port, peer, links);
    const worker = Reactor.layer.pipe(Layer.provide(Layer.provideMerge(Watch.layer, ports)));
    const built = yield* Layer.buildWithScope(worker, scope);
    const reactor = Context.get(built, Reactor.DependencyReactor);
    yield* reactor.start().pipe(Effect.provideService(Scope.Scope, scope), Effect.orDie);
    return server;
  });
  type Server = Effect.Success<typeof boot>;
  let server = yield* boot;
  const shutdown = Effect.suspend(() => Scope.close(server.scope, Exit.void));
  yield* Effect.addFinalizer(() => shutdown);
  f = yield* Fixture.seed.pipe(Effect.provide(server.context), Effect.orDie);
  /** Runs an action on the server, then waits for every fiber it touched to suspend. */
  const act = (effect: Effect.Effect<unknown>) =>
    Effect.andThen(after(server.scope, 1, effect), TestClock.adjust(1));
  const restart = Effect.gen(function* () {
    count("restarts");
    log("restart");
    crashRequested = false;
    yield* shutdown;
    server = yield* boot;
  });

  // Agents: the waiter sends, releases and works through wakes; the receiver answers.
  const lifecycle = Effect.fnUntraced(function* (settled: boolean) {
    const current = yield* server.projection.getThread(WAITER).pipe(Effect.orDie);
    const at = settled ? yield* DateTime.now : null;
    const payload = { ...current, settledAt: at, updatedAt: yield* DateTime.now };
    const type = settled ? "thread.settled" : "thread.unsettled";
    return f.event({ type, threadId: WAITER, payload } as never);
  });
  const sent = new Set<string>();
  const send = Effect.fnUntraced(function* (key: string) {
    const { sink, store, projection } = server;
    if ((yield* projection.getThread(WAITER).pipe(Effect.orDie)).settledAt !== null) {
      log(
        `unsettle ${(yield* Effect.exit(sink.write({ events: [yield* lifecycle(false)] })))._tag}`,
      );
    }
    // The send is planned against this waiter generation; a settle may land before it commits.
    const waiterGeneration = yield* Effect.orDie(store.waiterGeneration(WAITER));
    if (!healed) yield* Effect.sleep(prng.between(0, 30));
    const base = f.requestInput(key);
    const input = { ...base, localDependency: { ...base.localDependency!, waiterGeneration } };
    const commit = sink.commitCommand({
      commandId: BaseSchemasContract.CommandId.make(input.commandId),
      threadId: RECEIVER,
      commandType: "message.dispatch",
      acceptedAt: Fixture.time,
      resultRequest: input,
      events: [
        f.event({
          type: "message.updated",
          threadId: RECEIVER,
          runId: f.receiverRun.id,
          payload: f.message(input.messageId, f.receiverRun),
        }),
      ],
      effects: [],
    });
    const exit = yield* Effect.exit(commit);
    log(
      `send ${key} g${waiterGeneration} ${exit._tag} ${count(sent.has(key) ? "resends" : "sends")}`,
    );
    if (exit._tag === "Success") sent.add(key);
  });
  const answer = Effect.fnUntraced(function* (key: string) {
    const request = asks().find(({ id }) => id === `request:${key}`);
    if (request === undefined) return;
    const how = prng.pick(["fulfilled", "fulfilled", "declined", "dropped"] as const);
    const text = `Answer to ${key}: ${how}`;
    const { store, commit } = server;
    const reply =
      how === "dropped"
        ? store.disposeRequests(RECEIVER, "dropped", request.message, text)
        : store.answer(RECEIVER, request.id, how, text, f.receiverRun.id);
    log(`answer ${key} ${how} ${(yield* Effect.exit(commit(reply)))._tag} ${count("answers")}`);
    // A repeated delivery of the same answer is idempotent.
    if (roll(profile.echo))
      log(
        `answer ${key} again ${(yield* Effect.exit(commit(reply)))._tag} ${count("repeatedAnswers")}`,
      );
  });
  const released = new Set<string>();
  const release = Effect.fnUntraced(function* (key: string) {
    const id = `dependency:${key}`;
    const exit = yield* Effect.exit(server.commit(server.store.release(WAITER, id)));
    if (exit._tag === "Success" && exit.value) released.add(id);
    log(`release ${key} ${exit._tag === "Success" ? exit.value : "Failure"} ${count("releases")}`);
  });
  /** The waiter's acknowledgement of a wake: its processing run starts, then ends. */
  const ack = Effect.fnUntraced(function* () {
    if (roll(profile.slowAck)) yield* pause("lateRunAcks", 1_000, 300_000);
    const { sink, projection } = server;
    const { runs } = yield* projection.getThreadRecords(WAITER, ["runs"]).pipe(Effect.orDie);
    const open = runs.filter((run) => run.id !== f.waiterRun.id && !TERMINAL.has(run.status));
    if (open.length === 0) return;
    const run = prng.pick(open);
    const starting = !healed && run.status === "queued" && prng.next() < 0.5;
    const status: typeof run.status = starting
      ? "running"
      : healed
        ? "completed"
        : prng.pick(ENDINGS);
    const now = yield* DateTime.now;
    const payload = starting
      ? { ...run, status, startedAt: now }
      : { ...run, status, completedAt: now };
    const event = f.event({ type: "run.updated", threadId: WAITER, runId: run.id, payload });
    log(
      `ack ${run.id} ${status} ${(yield* Effect.exit(sink.write({ events: [event] })))._tag} ${count("runAcks")}`,
    );
  });
  /** The monitor's settle guard for the waiter, read as the orchestrator reads it. */
  const guard = Effect.gen(function* () {
    const { projection, sql } = server;
    const thread = yield* projection.getThread(WAITER);
    const expected = DateTime.formatIso(thread.updatedAt);
    const blocker = yield* readMonitorSettlementBlocker(projection, WAITER, expected).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    return { settled: thread.settledAt !== null, blocker };
  }).pipe(Effect.orDie);
  let attempts = 0;
  /** The orchestrator's guarded settle: the monitor blocker, then the commit and its own guard. */
  const settle = Effect.fnUntraced(function* () {
    const { settled, blocker } = yield* guard;
    if (settled) return;
    const id = ++attempts;
    if (blocker !== null)
      return log(`settle ${id} blocked ${encodeJson(blocker)} ${count("settlesBlocked")}`);
    // Guard and commit hold the waiter's lock, not the receiver's: a send can land in between.
    if (roll(profile.race)) yield* pause("settleGaps", 1, 30);
    const commandId = BaseSchemasContract.CommandId.make(`settle:${id}`);
    const request = { type: "terminal.cleanup" } as const;
    const cleanup = { id: `cleanup:${id}`, commandId, threadId: WAITER, request };
    const exit = yield* Effect.exit(
      server.sink.commitCommand({
        commandId,
        commandType: "thread.settle",
        threadId: WAITER,
        acceptedAt: Fixture.time,
        events: [yield* lifecycle(true)],
        effects: [cleanup],
      }),
    );
    log(
      `settle ${id} ${exit._tag} ${count(exit._tag === "Success" ? "settles" : "settlesRefusedAtCommit")}`,
    );
  });

  // Invariants, checked after every step against the observer's committed view.
  let previous = new Map<string, Dep>();
  let asked = new Map<string, Ask>();
  const prints = new Map<string, string>();
  let judged = "";
  const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map(({ id }) => id).join();
  const check = Effect.gen(function* () {
    count("invariantChecks");
    const [all, requests, delivered] = [deps(), asks(), wakes()];
    const current = new Map(all.map((row) => [row.id, row]));
    // Durability: committed facts survive restarts and only move forward.
    for (const [id, before] of previous) {
      const now = current.get(id);
      const once = (row: Dep) => [row.request, row.wake, row.result];
      if (now === undefined) violate("durability", `${id} vanished`);
      else if (
        now.generation < before.generation ||
        (RANK[now.state] ?? 4) < (RANK[before.state] ?? 4) ||
        ((before.state === "delivered" || before.state === "released") &&
          now.state !== before.state) ||
        once(before).some((was, at) => was !== null && was !== once(now)[at])
      )
        violate("durability", `${id} regressed from ${encodeJson(before)} to ${encodeJson(now)}`);
    }
    for (const [id, before] of asked) {
      const now = requests.find((row) => row.id === id);
      if (now === undefined) violate("durability", `request ${id} vanished`);
      else if (
        before.state !== "pending" &&
        (now.state !== before.state || now.result !== before.result)
      )
        violate("durability", `request ${id} changed its answer`);
    }
    // At most once: one wake message per dependency.
    const named = new Map<string, Array<Wake>>();
    for (const wake of delivered) {
      const id = /Correlation: dependency (\S+);/.exec(wake.text)?.[1] ?? "unnamed";
      named.set(id, [...(named.get(id) ?? []), wake]);
    }
    for (const [id, list] of named)
      if (list.length > 1) violate("at-most-once", `${id} has ${list.length} wakes: ${ids(list)}`);
    // Wake binding: a wake exists only as a delivered dependency's recorded wake, with its result.
    for (const row of all) {
      const [wake] = named.get(row.id) ?? [];
      if (row.state !== "delivered" ? wake !== undefined : wake?.id !== row.wake)
        violate(
          "wake-binding",
          `${row.id} is ${row.state} with wake ${row.wake}; the waiter holds ${wake?.id}`,
        );
      else if (wake !== undefined && !wake.text.includes(row.result ?? "\0"))
        violate("wake-binding", `wake ${wake.id} does not carry the result of ${row.id}`);
    }
    for (const id of named.keys())
      if (!current.has(id)) violate("wake-binding", `a wake names unknown dependency ${id}`);
    // Settle safety, judged from rows: live work blocks settlement and nothing live is dropped.
    const live = all.filter((row) => OPEN.has(row.state) || !finished(row, delivered));
    if (settledAt()[0]?.at != null && live.length > 0)
      violate("settle-safety", `the waiter settled while ${ids(live)} are live`);
    for (const row of all)
      if (row.state === "released" && !released.has(row.id))
        violate("settle-safety", `${row.id} was released without its waiter releasing it`);
    const state = encodeJson([all, delivered, settledAt()]);
    if (judged !== state) {
      judged = state;
      const { blocker } = yield* guard;
      if ((blocker === "dependency") !== live.length > 0)
        violate("settle-safety", `the guard says ${encodeJson(blocker)}; live: [${ids(live)}]`);
    }
    // Outbox: effects commit with their settlement, and every committed change is published.
    if (ids(effects()) !== ids(accepted()))
      violate(
        "outbox",
        `settle effects [${ids(effects())}] differ from settlements [${ids(accepted())}]`,
      );
    const fresh = emitted.splice(0);
    const rows = [
      ...all.map((row) => [`dependency ${row.id}`, WAITER, row] as const),
      ...requests.map((row) => [`request ${row.id}`, RECEIVER, row] as const),
    ];
    for (const [key, thread, row] of rows) {
      const print = encodeJson(row);
      const heard = fresh.some((it) => it.threadIds.includes(thread) && it.sequence >= row.changed);
      if (prints.get(key) !== print && !lost && !heard)
        violate("outbox", `${key} changed to ${print} without a publication`);
      prints.set(key, print);
    }
    lost = false;
    previous = current;
    asked = new Map(requests.map((row) => [row.id, row]));
  });
  const fail = (step: number) =>
    new SimViolation({ seed, step, ...violation!, trace: trace.slice() });

  // The fault phase: seeded agent actions, settle attempts, crashes and clock jumps.
  for (let step = 0; step < steps; step++) {
    count("steps");
    const choice = prng.next();
    const key = prng.pick(keys);
    if (choice < 0.2) yield* act(send(key));
    else if (choice < 0.36) yield* act(answer(key));
    else if (choice < 0.42) yield* act(release(key));
    else if (choice < 0.56) yield* act(ack());
    else if (choice < 0.7) {
      // Two owners may try to settle at once.
      if (prng.next() < 0.4) yield* after(server.scope, prng.between(1, 20), settle());
      yield* act(settle());
    } else if (choice < 0.77) yield* restart;
    else {
      // Milliseconds to minutes: short jumps interleave replies, long ones run reactor retries.
      const jump = prng.between(1, prng.pick([50, 5_000, 60_000, 600_000]));
      log(`advance ${jump}`);
      yield* TestClock.adjust(jump);
    }
    if (crashRequested) yield* restart;
    yield* check;
    if (violation !== undefined) return yield* fail(step);
  }

  // Convergence: faults stop, every caller sends, the receiver answers and the waiter works.
  healed = true;
  log("healed");
  const unfinished = () => [
    ...keys.filter((key) => !sent.has(key)).map((key) => `${key} was never accepted`),
    ...deps()
      .filter((row) => !finished(row, wakes()))
      .map((row) => `${row.id} ended ${row.state} with wake run ${runOf(row, wakes())}`),
  ];
  const busy = () => wakes().some(({ status }) => !TERMINAL.has(status));
  for (let round = 0; round < 3; round++) {
    if (violation !== undefined || (round > 0 && unfinished().length === 0)) break;
    count("steps");
    // A round that did not finish the work is followed by a clean boot, which reconciles.
    if (round === 1) yield* restart;
    for (const key of keys) if (!sent.has(key)) yield* act(send(key));
    for (const key of keys)
      if (asks().some(({ id, state }) => id === `request:${key}` && state === "pending"))
        yield* act(answer(key));
    yield* TestClock.adjust("2 minutes");
    for (let budget = 0; budget < 12 && busy(); budget++) yield* act(ack());
    yield* TestClock.adjust("2 minutes");
    yield* check;
  }
  for (const detail of unfinished()) violate("convergence", detail);
  // With the work done, a guarded settle must succeed and must leave the waiter settled.
  yield* act(settle());
  yield* check;
  if (settledAt()[0]?.at == null)
    violate("convergence", "the waiter cannot settle after its work ended");
  if (violation !== undefined) return yield* fail(steps);
  /** Equal digests mean a byte-identical trace and final ledger. */
  return { seed, digest: sha256(encodeJson([trace, deps(), asks(), wakes()])), trace, counts };
});

/** Sets V8's stack trace depth for this thread and returns the previous depth. */
const stackDepth = (depth: number) =>
  Effect.sync(() => {
    const previous = Error.stackTraceLimit;
    Error.stackTraceLimit = depth;
    return previous;
  });

/** Runs one seeded history and checks every invariant after every step. */
export const runHistory = (database: Database, seed: number, steps = 16) => {
  // The reactor's message ids and retry jitter stay inside the seeded history.
  const bytes = makePrng(seed ^ 0x51ed270b);
  const random = (size: number) => Uint8Array.from({ length: size }, () => bytes.between(0, 255));
  return history(database, seed, steps).pipe(
    Effect.scoped,
    // Spans and log records are unobserved here; skipping them keeps 1,000 histories fast.
    Effect.provideService(Logger.CurrentLoggers, new Set()),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.provideService(References.TracerEnabled, false),
    Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(random)),
    Effect.provideService(Random.Random, {
      nextDoubleUnsafe: makePrng(seed ^ 0x9e3779b9).next,
      nextIntUnsafe: () => 0,
    }),
    Effect.provide(TestClock.layer()),
    // Fibers resume on microtasks, so a history never waits on the event loop.
    Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
    // Effect.fn captures a call-site stack at every definition and call unless the depth is 0.
    // No history reads one; a violation carries its seed, step and trace instead.
    (run) => Effect.acquireUseRelease(stackDepth(0), () => run, stackDepth),
  );
};
