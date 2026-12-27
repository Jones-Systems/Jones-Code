import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TimerDefinition,
  TimerReplica,
  type TimerInput,
  type TimerPeerInput,
  type TimerResult,
} from "@t3tools/contracts/jones/bulletproofTimer";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as Peers from "../../../peer/PeerMcpClient.ts";
import type * as SqlError from "effect/sql/SqlError";
import * as Scheduler from "../../../scheduling/Scheduler.ts";
import { canonicalJson, makeKeyedLock } from "../../remoteDelegation/shared.ts";
import { makeDueDispatcher, DUE_DISPATCH_CONCURRENCY } from "../dueDispatch.ts";
import { GRACE_MS, ids, invalid, iso, latestSlot, offset, validSlot } from "./policy.ts";
import * as Delivery from "./TimerDelivery.ts";

interface Row {
  readonly definition: string;
  readonly next_ms: number | null;
  readonly sync_ms: number | null;
  readonly review_ms: number | null;
}

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(TimerDefinition));
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const isFailure = Schema.is(OrchestratorMcpFailure);
const unavailable = (cause: unknown) =>
  isFailure(cause)
    ? cause
    : new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Timer operation failed. Check status with the same jobKey before retrying.",
      });

export class BulletproofTimers extends Context.Service<
  BulletproofTimers,
  {
    readonly request: (
      threadId: ThreadId,
      input: TimerInput,
    ) => Effect.Effect<TimerResult, OrchestratorMcpFailure>;
    readonly peer: (input: TimerPeerInput) => Effect.Effect<TimerReplica, OrchestratorMcpFailure>;
    readonly scan: Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/jones/scheduledTasks/timers/BulletproofTimers") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const here = yield* (yield* Environment.ServerEnvironmentIdentity).getEnvironmentId;
  const peers = yield* Peers.PeerMcpClient;
  const delivery = yield* Delivery.TimerDelivery;
  const scheduler = yield* Scheduler.Scheduler;
  const { locked } = makeKeyedLock<string>();

  const load = Effect.fn("BulletproofTimers.load")(function* (key: string) {
    const [row] = yield* sql<Row>`SELECT definition, next_ms, sync_ms, review_ms
      FROM jones_bulletproof_timers WHERE job_key = ${key}`;
    return row ? { ...row, job: yield* decode(row.definition) } : null;
  });
  const evidence = (job: TimerDefinition, due: number) =>
    Delivery.readEvidence(job, here, due).pipe(Effect.provideService(SqlClient.SqlClient, sql));

  const save = Effect.fn("BulletproofTimers.save")(function* (
    job: TimerDefinition,
    replica: boolean,
  ) {
    const previous = (yield* load(job.jobKey))?.job;
    const owner = job.owner.environmentId === here;
    const members = ids(job);
    const start = Date.parse(job.schedule.runAt);
    if (
      owner === replica ||
      (!owner && !members.includes(here)) ||
      new Set(members).size !== 3 ||
      !Number.isFinite(start) ||
      iso(start) !==
        (job.schedule.runAt.includes(".")
          ? job.schedule.runAt
          : job.schedule.runAt.replace("Z", ".000Z")) ||
      (job.schedule.target && !members.includes(job.schedule.target.environmentId))
    ) {
      return yield* invalid(
        "Check the UTC time, three distinct environments and target membership.",
      );
    }
    if (previous && same(previous, job)) return;
    if (
      (previous &&
        (!same(previous.owner, job.owner) ||
          !same(ids(previous), members) ||
          previous.revision >= job.revision ||
          previous.cancelled)) ||
      (!replica && job.revision !== (previous?.revision ?? 0) + 1)
    ) {
      return yield* invalid(
        "Timer revision conflict. Read status. Keep owner and hosts fixed and use the next revision.",
      );
    }
    const now = yield* Clock.currentTimeMillis;
    if (!job.cancelled) {
      if (owner && start <= now) return yield* invalid("Choose a future UTC time.");
      yield* delivery.validate(job, here);
    }
    const delay = offset(job, here);
    yield* sql`INSERT INTO jones_bulletproof_timers (job_key, revision, definition, next_ms, sync_ms, review_ms)
      VALUES (${job.jobKey}, ${job.revision}, ${canonicalJson(job)},
        ${job.cancelled || delay < 0 ? null : start + delay}, ${owner ? now + 30_000 : null},
        ${owner && !job.cancelled ? start + GRACE_MS : null})
      ON CONFLICT(job_key) DO UPDATE SET revision = excluded.revision, definition = excluded.definition,
      next_ms = excluded.next_ms, sync_ms = excluded.sync_ms, review_ms = excluded.review_ms
      WHERE revision < excluded.revision`;
  });

  const inspect = Effect.fn("BulletproofTimers.inspect")(function* (
    key: string,
    occurrence?: string,
  ) {
    const row = yield* load(key);
    let proof = null;
    if (row) {
      const { job } = row;
      const due =
        occurrence === undefined
          ? latestSlot(job, Date.parse(job.schedule.runAt), yield* Clock.currentTimeMillis)
          : Date.parse(occurrence);
      if (validSlot(job, due)) proof = yield* evidence(job, due);
    }
    return {
      environmentId: here,
      definition: row?.job ?? null,
      nextRunAt: row?.next_ms == null ? null : iso(row.next_ms),
      evidence: proof,
    } satisfies TimerReplica;
  });

  // Never hold the local lock across a peer call. Two recovering peers may inspect one another.
  const dispatch = Effect.fn("BulletproofTimers.dispatch")(function* (
    job: TimerDefinition,
    due: number,
    eligibleAt = due,
  ) {
    const row = yield* load(job.jobKey);
    const now = yield* Clock.currentTimeMillis;
    if (
      !same(row?.job ?? null, job) ||
      job.cancelled ||
      !validSlot(job, due) ||
      now >= due + GRACE_MS
    )
      return false;
    if (now < eligibleAt) return false;
    if (yield* evidence(job, due)) return true;
    yield* delivery
      .dispatch(job, here, due)
      .pipe(Effect.timeout(Math.min(15_000, due + GRACE_MS - now)));
    yield* evidence(job, due);
    return true;
  });
  const peer: BulletproofTimers["Service"]["peer"] = Effect.fn("BulletproofTimers.peer")(function* (
    input,
  ) {
    const key = input.jobKey;
    if (input.action === "replicate") {
      if (!input.definition || input.definition.jobKey !== key)
        return yield* invalid("Missing replica definition.");
      yield* locked(key, save(input.definition, true));
    } else if (input.action === "deliver") {
      const job = (yield* load(key))?.job;
      if (
        !job ||
        job.schedule.target?.environmentId !== here ||
        job.revision !== input.revision ||
        !input.occurrence
      )
        return yield* invalid("Timer destination or revision mismatch.");
      yield* locked(key, dispatch(job, Date.parse(input.occurrence)));
    }
    return yield* inspect(key, input.occurrence);
  }, Effect.mapError(unavailable));

  const remote = Effect.fn("BulletproofTimers.remote")(function* (
    environmentId: EnvironmentId,
    input: TimerPeerInput,
  ) {
    const result = yield* peers
      .call({
        environmentId,
        tool: "t3_timer_replica",
        arguments: { ...input },
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: TimerReplica,
      })
      .pipe(
        Effect.timeout(input.action === "inspect" ? 2500 : 8000),
        Effect.orElseSucceed(() => null),
      );
    return result?.environmentId === environmentId ? result : null;
  });
  const census = Effect.fn("BulletproofTimers.census")(function* (
    job: TimerDefinition,
    replicate: boolean,
    occurrence?: string,
  ) {
    const members = ids(job);
    const hosts =
      !replicate && job.owner.environmentId !== here && !members.includes(job.owner.environmentId)
        ? [...members, job.owner.environmentId]
        : members;
    const reports = yield* Effect.forEach(
      hosts,
      (id) =>
        id === here
          ? inspect(job.jobKey, occurrence)
          : remote(id, {
              jobKey: job.jobKey,
              ...(occurrence ? { occurrence } : {}),
              ...(replicate ? { action: "replicate", definition: job } : { action: "inspect" }),
            }),
      { concurrency: 4 },
    );
    if (replicate) {
      const complete = reports.every((r) => r && same(r.definition, job));
      const retry = complete ? null : (yield* Clock.currentTimeMillis) + 60_000;
      yield* sql`UPDATE jones_bulletproof_timers SET sync_ms=${retry}
        WHERE job_key=${job.jobKey} AND revision=${job.revision}`;
    }
    return reports;
  });

  const request: BulletproofTimers["Service"]["request"] = Effect.fn("BulletproofTimers.request")(
    function* (threadId, input) {
      const key = input.jobKey;
      const job = yield* locked(
        key,
        Effect.gen(function* () {
          const previous = (yield* load(key))?.job;
          if (
            previous &&
            (previous.owner.environmentId !== here || previous.owner.threadId !== threadId)
          )
            return yield* invalid("Use the originating thread for this timer.");
          if (input.action === "status") {
            if (!previous) return yield* invalid("Unknown timer.");
            return previous;
          }
          const schedule = input.action === "cancel" ? previous?.schedule : input.schedule;
          if (!schedule || !input.revision)
            return yield* invalid("Supply revision and a schedule when arming.");
          const lineage =
            previous?.revision === input.revision || input.action === "cancel"
              ? previous?.lineage
              : yield* delivery.lineage(threadId);
          const job: TimerDefinition = {
            ...(lineage ? { lineage } : {}),
            jobKey: key,
            owner: { threadId, environmentId: here },
            schedule,
            revision: input.revision,
            cancelled: input.action === "cancel",
          };
          yield* save(job, false);
          return job;
        }),
      );
      const reports = yield* census(job, input.action !== "status", input.occurrence);
      const replicas = ids(job).map((environmentId, i): TimerResult["replicas"][number] => {
        const r = reports[i];
        const next = r?.nextRunAt ?? null;
        return {
          environmentId,
          nextRunAt: next,
          evidence: r?.evidence ?? null,
          state: !r
            ? "unreachable"
            : !same(job, r.definition)
              ? "mismatch"
              : job.cancelled
                ? "cancelled"
                : !next
                  ? "spent"
                  : validSlot(job, Date.parse(next) - offset(job, environmentId))
                    ? "armed"
                    : "mismatch",
        };
      });
      return {
        jobKey: key,
        revision: job.revision,
        cancelled: job.cancelled,
        runAt: job.schedule.runAt,
        everyMs: job.schedule.everyMs ?? null,
        armed: replicas.filter((r) => r.state === "armed").length,
        replicas,
      };
    },
    Effect.mapError(unavailable),
  );

  const fire = Effect.fn("BulletproofTimers.fire")(function* (job: TimerDefinition, next: number) {
    const delay = offset(job, here);
    const due = latestSlot(job, next - delay, (yield* Clock.currentTimeMillis) - delay);
    const every = job.schedule.everyMs;
    const advance = sql`UPDATE jones_bulletproof_timers SET next_ms=${every ? due + every + delay : null}
      WHERE job_key=${job.jobKey} AND revision=${job.revision} AND next_ms=${next}`;
    if ((yield* Clock.currentTimeMillis) >= due + GRACE_MS) return yield* advance;
    const reports = yield* census(job, false, iso(due));
    // A peer lookup can span a clock correction or a local cancellation. Leave a
    // future slot pending instead of consuming it on the strength of an old scan.
    if (
      (yield* Clock.currentTimeMillis) < due + delay ||
      !same((yield* load(job.jobKey))?.job ?? null, job)
    )
      return;
    for (const report of reports) {
      const newer = report?.definition;
      if (
        newer &&
        newer.jobKey === job.jobKey &&
        newer.revision > job.revision &&
        same(job.owner, newer.owner)
      ) {
        if (job.owner.environmentId !== here) yield* locked(job.jobKey, save(newer, true));
        return;
      }
    }
    if (
      !reports.some(
        (r) =>
          r?.evidence?.startedAt && same(r.definition, job) && r.evidence.occurrence === iso(due),
      )
    ) {
      const target = job.schedule.target?.environmentId;
      if (target && target !== here) {
        const receipt = yield* remote(target, {
          action: "deliver",
          jobKey: job.jobKey,
          revision: job.revision,
          occurrence: iso(due),
        });
        if (!receipt?.evidence) return;
      } else {
        if (!(yield* locked(job.jobKey, dispatch(job, due, due + delay)))) return;
      }
    }
    yield* advance;
  });

  const review = Effect.fn("BulletproofTimers.review")(function* (
    job: TimerDefinition,
    deadline: number,
  ) {
    const first = deadline - GRACE_MS;
    const due = latestSlot(job, first, (yield* Clock.currentTimeMillis) - GRACE_MS);
    const reports = yield* census(job, false, iso(due));
    if (
      (yield* Clock.currentTimeMillis) < due + GRACE_MS ||
      !same((yield* load(job.jobKey))?.job ?? null, job)
    )
      return;
    const proved = reports.some(
      (r) =>
        r?.evidence?.startedAt &&
        same(r.definition, job) &&
        r.evidence.occurrence === iso(due) &&
        Date.parse(r.evidence.startedAt) < due + GRACE_MS,
    );
    if (!proved || due !== first) {
      const text = `Timer ${job.jobKey} revision ${job.revision}: ${due !== first ? `unverified intervals since ${iso(first)}. ` : ""}${proved ? "Latest start confirmed" : "No confirmed agent start within 90 seconds"} for ${iso(due)}. Report this to the owner. Check status before replaying.`;
      yield* delivery.notify(job, due, text).pipe(Effect.timeout(10_000));
    }
    const every = job.schedule.everyMs;
    yield* sql`UPDATE jones_bulletproof_timers SET review_ms=${every ? due + every + GRACE_MS : null}
      WHERE job_key=${job.jobKey} AND revision=${job.revision} AND review_ms=${deadline}`;
  });
  const dispatcher = yield* makeDueDispatcher<{ key: string; kind: "fire" | "review" | "sync" }>({
    concurrency: DUE_DISPATCH_CONCURRENCY,
    keyOf: (item) => item.key + ":" + item.kind,
    run: Effect.fn("BulletproofTimers.work")(
      function* ({ key, kind }) {
        const row = yield* load(key);
        const now = yield* Clock.currentTimeMillis;
        if (!row) return;
        if (kind === "fire" && row.next_ms !== null && row.next_ms <= now)
          yield* fire(row.job, row.next_ms);
        if (kind === "review" && row.review_ms !== null && row.review_ms <= now)
          yield* review(row.job, row.review_ms);
        if (kind === "sync" && row.sync_ms !== null && row.sync_ms <= now)
          yield* census(row.job, true);
      },
      Effect.catch(() => Effect.logWarning("Timer work failed. The next scan will retry.")),
    ),
  });
  const scan = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{
      job_key: string;
      next_ms: number | null;
      review_ms: number | null;
      sync_ms: number | null;
    }>`
      SELECT job_key,next_ms,review_ms,sync_ms FROM jones_bulletproof_timers
      WHERE next_ms<=${now} OR review_ms<=${now} OR sync_ms<=${now} ORDER BY next_ms IS NULL,next_ms`;
    yield* dispatcher.submit(
      rows.flatMap((r) => [
        ...(r.next_ms !== null && r.next_ms <= now
          ? [{ key: r.job_key, kind: "fire" as const }]
          : []),
        ...(r.review_ms !== null && r.review_ms <= now
          ? [{ key: r.job_key, kind: "review" as const }]
          : []),
        ...(r.sync_ms !== null && r.sync_ms <= now
          ? [{ key: r.job_key, kind: "sync" as const }]
          : []),
      ]),
    );
  });
  yield* scheduler.register("bulletproof-timers", scan);
  return BulletproofTimers.of({ request, peer, scan });
});
export const layer = Layer.effect(BulletproofTimers, make);
