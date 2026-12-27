import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TimerPeerInput, type TimerInput } from "@t3tools/contracts/jones/bulletproofTimer";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as Peers from "../../../peer/PeerMcpClient.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as Scheduler from "../../../scheduling/Scheduler.ts";
import { scanAndSettle } from "../dueDispatch.ts";
import * as Timers from "./BulletproofTimers.ts";
import * as Delivery from "./TimerDelivery.ts";
import { invalid, iso, occurrenceKey } from "./policy.ts";

const decodePeer = Schema.decodeUnknownEffect(TimerPeerInput);
const hosts = [EnvironmentId.make("A"), EnvironmentId.make("B"), EnvironmentId.make("C")] as const;
const owner = ThreadId.make("origin-thread");
const jobKey = "test-bulletproof-watch";
const due = 100_000;
const schedule = {
  runAt: iso(due),
  prompt: "Report once",
  members: hosts.map((environmentId) => ({
    environmentId,
    projectId: ProjectId.make("project-" + environmentId),
    instanceId: ProviderInstanceId.make("provider-" + environmentId),
    model: "test",
  })),
};
const arm = { action: "arm", jobKey, revision: 1, schedule } satisfies TimerInput;

// Three independent service scopes and migrated databases. Only the network and providers
// are synthetic. Rebuild the timer layer over the same database to model a process restart.
const fleet = Effect.gen(function* () {
  const nodes = new Map<EnvironmentId, Timers.BulletproofTimers["Service"]>();
  const dbs = new Map<EnvironmentId, SqlClient.SqlClient>();
  const offline = new Set<EnvironmentId>();
  const noAgent = new Set<EnvironmentId>();
  const onInspect = new Map<EnvironmentId, Effect.Effect<void>>();
  const fired: string[] = [];
  const notices: string[] = [];
  const restart = Effect.fn("test.restart")(function* (id: EnvironmentId) {
    const sql =
      dbs.get(id) ?? Context.get(yield* Layer.build(Sqlite.layerMemory), SqlClient.SqlClient);
    dbs.set(id, sql);
    const deps = Layer.mergeAll(
      Layer.succeed(SqlClient.SqlClient, sql),
      Layer.succeed(Environment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(id),
      }),
      Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
      Layer.succeed(Peers.PeerMcpClient, {
        call: (input) =>
          Effect.gen(function* () {
            const other = nodes.get(input.environmentId);
            if (offline.has(input.environmentId) || offline.has(id) || !other)
              return yield* invalid("Disconnected.");
            const request = yield* decodePeer(input.arguments).pipe(Effect.orDie);
            if (request.action === "inspect")
              yield* onInspect.get(input.environmentId) ?? Effect.void;
            return (yield* other.peer(request)) as never;
          }),
      }),
      Layer.succeed(Delivery.TimerDelivery, {
        lineage: () => Effect.undefined,
        validate: () => Effect.void,
        notify: (_job, _due, text) =>
          Effect.sync(() => {
            notices.push(text);
          }),
        dispatch: (job, here, slot) =>
          Effect.gen(function* () {
            const key = occurrenceKey(job, slot);
            const at = iso(yield* Clock.currentTimeMillis);
            const thread = job.schedule.target?.threadId ?? "launched-" + key;
            const instance = "provider-" + id;
            const state = noAgent.has(id) ? "failed" : "completed";
            yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
            VALUES (${key},${thread},${key},'user',0,${at},${at},'{}')`;
            yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
            VALUES (${key},${thread},1,'test',${instance},${state},${at},'{}')`;
            yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
            VALUES (${key},${thread},${key},1,${key},'test',${instance},${key},${state},'{}')`;
            yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,payload_json)
            VALUES (${key},${thread},${key},${key},${key},1,${state},${at},'{}')`;
            if (noAgent.has(id))
              yield* sql`INSERT INTO orchestration_v2_projection_turn_items
              (turn_item_id, thread_id, run_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
              VALUES (${key},${thread},${key},${key},1,'assistant_message','failed',${at},'{"text":""}')`;
            fired.push(here);
          }),
      }),
    );
    const services = yield* Layer.build(Timers.layer.pipe(Layer.provide(deps)));
    nodes.set(id, Context.get(services, Timers.BulletproofTimers));
  });
  for (const id of hosts) yield* restart(id);
  const node = (i: number) => nodes.get(hosts[i]!)!;
  const tick = (i: number, at: number) =>
    TestClock.setTime(at).pipe(Effect.andThen(scanAndSettle(node(i).scan)));
  const request = (input: TimerInput) => node(0).request(owner, input);
  return { restart, node, tick, request, offline, noAgent, fired, notices, onInspect };
});

it.effect("retains a slot when the clock rolls back during a peer check", () =>
  Effect.gen(function* () {
    const f = yield* fleet;
    yield* f.request(arm);
    f.onInspect.set(hosts[1], TestClock.setTime(due - 1));
    yield* f.tick(0, due);
    assert.deepEqual(f.fired, []);
    f.onInspect.clear();
    yield* f.tick(0, due);
    assert.deepEqual(f.fired, ["A"]);
  }),
);

it.effect(
  "reads back UTC offsets, recovers before due and suppresses repeat scans and reachable backups",
  () =>
    Effect.gen(function* () {
      const f = yield* fleet;
      const armed = yield* f.request(arm);
      assert.equal(armed.armed, 3);
      assert.deepEqual(
        armed.replicas.map((r) => r.nextRunAt),
        [iso(due), iso(due + 20000), iso(due + 40000)],
      );
      yield* f.tick(0, due - 1);
      yield* f.restart(hosts[0]);
      assert.deepEqual(f.fired, []);
      yield* f.tick(0, due);
      yield* f.tick(0, due + 1);
      yield* f.tick(1, due + 20000);
      yield* f.tick(2, due + 40000);
      assert.deepEqual(f.fired, ["A"]);
      const status = yield* f.request({ action: "status", jobKey });
      assert.equal(status.replicas[0]?.evidence?.startedAt, iso(due));
      assert.equal(status.replicas[0]?.evidence?.instanceId, "provider-A");
      assert.equal((yield* f.request(arm)).armed, 0);
    }),
);

it.effect.each([1, 2] as const)("the first surviving host fires with %i down", (down) =>
  Effect.gen(function* () {
    const f = yield* fleet;
    yield* f.request(arm);
    for (const host of hosts.slice(0, down)) f.offline.add(host);
    for (let i = down; i < 3; i++) yield* f.tick(i, due + i * 20000);
    assert.deepEqual(f.fired, [hosts[down]!]);
  }),
);

it.effect("fails over a provider failure even with an accepted message and a turn timestamp", () =>
  Effect.gen(function* () {
    const f = yield* fleet;
    yield* f.request(arm);
    f.noAgent.add(hosts[0]);
    yield* f.tick(0, due);
    yield* f.tick(1, due + 20000);
    yield* f.tick(2, due + 40000);
    assert.deepEqual(f.fired, ["A", "B"]);
    const { replicas } = yield* f.request({ action: "status", jobKey });
    assert.isNull(replicas[0]?.evidence?.startedAt);
    assert.equal(replicas[1]?.evidence?.instanceId, "provider-B");
  }),
);

it.effect("favors a duplicate across a partition and suppresses a third after reconnection", () =>
  Effect.gen(function* () {
    const f = yield* fleet;
    yield* f.request(arm);
    yield* f.tick(0, due);
    f.offline.add(hosts[0]);
    yield* f.tick(1, due + 20000);
    f.offline.clear();
    yield* f.tick(2, due + 40000);
    assert.deepEqual(f.fired, ["A", "B"]);
  }),
);

it.effect("deduplicates concurrent delivery at the existing thread's host", () =>
  Effect.gen(function* () {
    const f = yield* fleet;
    yield* f.request({
      ...arm,
      schedule: {
        ...schedule,
        target: { environmentId: hosts[2], threadId: ThreadId.make("destination") },
      },
    });
    yield* TestClock.setTime(due);
    const deliver = f
      .node(2)
      .peer({ action: "deliver", revision: 1, jobKey, occurrence: iso(due) });
    const reports = yield* Effect.all([deliver, deliver], { concurrency: 2 });
    assert.deepEqual(f.fired, ["C"]);
    assert.equal(reports[1].evidence?.threadId, "destination");
  }),
);

it.effect(
  "reconciles a partial arm, revision change and cancellation missed offline, even after restart",
  () =>
    Effect.gen(function* () {
      const f = yield* fleet;
      f.offline.add(hosts[2]);
      assert.equal((yield* f.request(arm)).armed, 2);
      f.offline.clear();
      yield* f.tick(0, 61000);
      assert.equal((yield* f.request({ action: "status", jobKey })).armed, 3);
      const old = (yield* f.node(2).peer({ action: "inspect", jobKey })).definition!;
      yield* f.request({ ...arm, revision: 2, schedule: { ...schedule, runAt: iso(200000) } });
      f.offline.add(hosts[2]);
      const cancel = yield* f.request({ action: "cancel", jobKey, revision: 3 });
      assert.equal(cancel.replicas[2]?.state, "unreachable");
      f.offline.clear();
      yield* f.restart(hosts[2]);
      yield* f.tick(2, 240000);
      assert.isTrue((yield* f.node(2).peer({ action: "inspect", jobKey })).definition?.cancelled);
      assert.isTrue(
        yield* Effect.isFailure(f.node(2).peer({ action: "replicate", jobKey, definition: old })),
      );
      assert.deepEqual(f.fired, []);
    }),
);

it.effect(
  "skips expired work, notifies once, preserves interval phase and resists backward jumps",
  () =>
    Effect.gen(function* () {
      const f = yield* fleet;
      yield* f.request({ ...arm, schedule: { ...schedule, everyMs: 120000 } });
      yield* f.tick(0, due + 91000);
      yield* f.tick(0, due + 95000);
      assert.equal(f.notices.length, 1);
      assert.deepEqual(f.fired, []);
      yield* f.tick(0, due + 120000);
      yield* f.tick(0, due);
      assert.deepEqual(f.fired, ["A"]);
      assert.equal(
        (yield* f.node(0).peer({ action: "inspect", jobKey })).nextRunAt,
        iso(due + 240000),
      );
    }),
);
