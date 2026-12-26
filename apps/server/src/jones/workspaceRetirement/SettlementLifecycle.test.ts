import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkspaceRetirementOutcome } from "@t3tools/contracts/jones/workspaceRetirement";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import {
  fixture,
  fixtureOn,
  threadId,
  projectId,
  selection,
} from "../workspaceLifecycle/ManagedConsumer.testkit.ts";
import { command } from "./Conformance.testkit.ts";
import { ClaimAbsence } from "./ClaimReconciliation.ts";
import * as RetirementOutcome from "./Outcome.ts";
import { Receipts, layer } from "./Receipts.ts";
import * as Recovery from "./SettlementRecovery.ts";
import { TargetObservation } from "./TargetPresence.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Config from "../../config.ts";
import { layerReaderDatabase, traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import { NativeObservations } from "./NativeObservations.ts";
import { evaluate } from "./Runtime.ts";

it.effect("deleting a thread cancels its never-issued settlement script", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.gen(function* () {
        yield* f.seed;
        yield* f.dispatch({ type: "thread.settle", commandId: CommandId.make("settle"), threadId });
        const store = yield* Receipts.pipe(Effect.provide(layer));
        const [intent] = yield* store.recoveryBatch(0);
        expect(intent?.script_state).toBe("pending");
        yield* f.dispatch({ type: "thread.delete", commandId: CommandId.make("delete"), threadId });
        expect(yield* store.startScript(intent!.event_id)).toBe(false);
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT script_state FROM jones_workspace_retirement_intents WHERE event_id=${intent!.event_id}`,
        ).toEqual([{ script_state: "cancelled" }]);
        expect((yield* store.claims(f.linked)).map((claim) => claim.claim_id)).not.toContain(
          `settlement-intent:${intent!.event_id}`,
        );
      }).pipe(Effect.provide(f.layer));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["pending", "completed", "failed", "cancelled", "running"] as const)(
  "absence reconciles %s truthfully and idempotently without replay or retirement receipts",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("absent"),
            threadId,
          });
          const sql = yield* SqlClient.SqlClient;
          const store = yield* Receipts.pipe(Effect.provide(layer));
          const [intent] = yield* store.recoveryBatch(0);
          if (state !== "pending") {
            expect(yield* store.startScript(intent!.event_id)).toBe(true);
            if (state !== "running")
              yield* store.finishScript(intent!.event_id, state, state === "completed" ? 0 : null);
          }
          yield* Effect.promise(() => command(f.repo, ["worktree", "remove", f.linked]));
          let issued = 0;
          const recover = yield* Recovery.make(
            store,
            () =>
              Effect.sync(() => {
                issued++;
              }),
            () =>
              Effect.sync(() => {
                issued++;
              }),
          ).pipe(
            Effect.provideService(ClaimAbsence, {
              observe: (claim) => Effect.succeed({ holder: claim.holder_json, status: "unknown" }),
            }),
          );
          yield* recover();
          const before = yield* sql`SELECT * FROM jones_workspace_retirement_intents`;
          yield* recover();
          expect(yield* sql`SELECT * FROM jones_workspace_retirement_intents`).toEqual(before);
          const rows = yield* sql<{
            script_state: string;
            script_exit_code: number | null;
            outcome_json: string;
          }>`SELECT * FROM jones_workspace_retirement_intents`;
          const outcome = JSON.parse(rows[0]!.outcome_json);
          expect(rows[0]!.script_state).toBe(state === "pending" ? "cancelled" : state);
          expect(rows[0]!.script_exit_code).toBe(state === "completed" ? 0 : null);
          expect(outcome.reasonCodes).toEqual([
            state === "running" ? "settle_script_holder_unverified" : "worktree_already_absent",
          ]);
          expect(outcome.receiptId).toBeNull();
          expect(yield* sql`SELECT * FROM jones_workspace_retirement_receipts`).toEqual([]);
          expect(yield* sql`SELECT * FROM jones_workspace_retirement_state`).toEqual([]);
          expect((yield* store.claims(f.linked)).length).toBe(state === "running" ? 1 : 0);
          expect(issued).toBe(0);
          if (state !== "running") expect(yield* store.recoveryBatch(0)).toEqual([]);
          expect(
            yield* Effect.promise(() => command(f.repo, ["branch", "--list", "work"])),
          ).toContain("work");
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["unsettle", "recreate", "issued"] as const)(
  "absence revalidation refuses a concurrent %s before cancelling or reporting terminal absence",
  (race) =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({ type: "thread.settle", commandId: CommandId.make("race"), threadId });
          const store = yield* Receipts.pipe(Effect.provide(layer));
          const [intent] = yield* store.recoveryBatch(0);
          const engine = yield* Orchestrator.OrchestratorV2;
          let observations = 0;
          // Guarded store operations are also exercised directly with real transactions below.
          const guarded = {
            ...store,
            cancelPendingScript: (
              event: string,
              guard?: Effect.Effect<void, import("./Receipts.ts").RetirementError>,
              result?: unknown,
            ) =>
              Effect.gen(function* () {
                if (race === "unsettle")
                  yield* engine
                    .dispatch({
                      type: "thread.unsettle",
                      commandId: CommandId.make("resume-race"),
                      threadId,
                      reason: "user",
                    })
                    .pipe(Effect.orDie);
                if (race === "issued") yield* store.startScript(intent!.event_id);
                return yield* store.cancelPendingScript(event, guard, result);
              }),
          };
          const run = yield* Recovery.make(
            guarded,
            () => Effect.void,
            () => Effect.void,
          ).pipe(
            Effect.provideService(TargetObservation, async () =>
              ++observations > 1 && race === "recreate"
                ? { status: "present" }
                : { status: "absent_unregistered" },
            ),
          );
          yield* run();
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{
            script_state: string;
            outcome_json: string | null;
          }>`SELECT * FROM jones_workspace_retirement_intents`;
          expect(rows[0]!.script_state).toBe(
            race === "issued" ? "running" : race === "unsettle" ? "cancelled" : "pending",
          );
          expect(rows[0]!.outcome_json).toBeNull();
          expect((yield* store.claims(f.linked)).length).toBe(race === "unsettle" ? 0 : 1);
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "completed observation holds retry in a small cooled-down batch and update their outcomes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("retry"),
            threadId,
          });
          const store = yield* Receipts.pipe(Effect.provide(layer));
          const [first] = yield* store.recoveryBatch(0);
          yield* store.startScript(first!.event_id);
          yield* store.finishScript(first!.event_id, "completed", 0);
          for (let i = 0; i < 7; i++) {
            const extraId = ThreadId.make(`retry-${i}`);
            yield* f.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`birth-${i}`),
              threadId: extraId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Retry fixture",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "work",
              worktreePath: f.linked,
            });
            yield* f.dispatch({
              type: "thread.settle",
              commandId: CommandId.make(`settle-${i}`),
              threadId: extraId,
            });
            const extra = (yield* store.recoveryBatch(0)).find((row) => row.thread_id === extraId)!;
            yield* store.startScript(extra.event_id);
            yield* store.finishScript(extra.event_id, "completed", 0);
            yield* store.outcome(
              extra.event_id,
              Recovery.held(extra, "observation_failed", "failed probe", "retry"),
            );
          }
          yield* store.outcome(
            first!.event_id,
            Recovery.held(first!, "observation_failed", "failed probe", "retry"),
          );
          let proposed = 0;
          const recover = yield* Recovery.make(
            store,
            () => Effect.die("completed script replayed"),
            () =>
              Effect.sync(() => {
                proposed++;
              }),
          );
          yield* recover();
          expect(proposed).toBe(3);
          yield* recover();
          expect(proposed).toBe(6);
          yield* recover();
          expect(proposed).toBe(8);
          yield* recover();
          expect(proposed).toBe(8);
          // The current exact intent is the only one allowed to persist the recovered proposal.
          const latest = (yield* store.settlement(threadId, f.linked, first!.settled_at))!;
          for (const old of (yield* store.recoveryBatch(0)).filter(
            (i) => i.event_id !== latest.event_id,
          ))
            yield* store.outcome(
              old.event_id,
              Recovery.held(old, "active_consumer", "real holder", "wait"),
            );
          const recovered = yield* Recovery.make(
            store,
            () => Effect.die("replayed"),
            () =>
              store.outcome(latest.event_id, {
                ...Recovery.held(latest, "", "fresh observation", "none"),
                state: "proposed",
                reasonCodes: [],
              }),
          );
          yield* recovered();
          yield* recovered();
          expect((yield* store.recoveryBatch(0)).some((i) => i.event_id === latest.event_id)).toBe(
            false,
          );
          yield* store.outcome(first!.event_id, {
            ...Recovery.held(first!, "active_consumer", "real holder", "wait"),
            reasonCodes: ["observation_failed", "active_consumer"],
          });
          expect((yield* store.recoveryBatch(0)).some((i) => i.event_id === first!.event_id)).toBe(
            false,
          );
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("a completed proposal cannot persist a stale outcome after the thread resumes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.gen(function* () {
        yield* f.seed;
        yield* f.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("completed-race"),
          threadId,
        });
        const store = yield* Receipts.pipe(Effect.provide(layer));
        const [intent] = yield* store.recoveryBatch(0);
        yield* store.startScript(intent!.event_id);
        yield* store.finishScript(intent!.event_id, "completed", 0);
        const old = Recovery.held(intent!, "observation_failed", "previous observation", "retry");
        yield* store.outcome(intent!.event_id, old);
        const engine = yield* Orchestrator.OrchestratorV2;
        const recover = yield* Recovery.make(
          store,
          () => Effect.die("replayed"),
          () =>
            Effect.gen(function* () {
              yield* engine
                .dispatch({
                  type: "thread.unsettle",
                  commandId: CommandId.make("completed-resume"),
                  threadId,
                  reason: "user",
                })
                .pipe(Effect.orDie);
              yield* store.outcome(intent!.event_id, {
                ...old,
                state: "proposed",
                reasonCodes: [],
              });
            }),
        );
        yield* recover();
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          outcome_json: string;
        }>`SELECT outcome_json FROM jones_workspace_retirement_intents`;
        expect(JSON.parse(rows[0]!.outcome_json)).toEqual(old);
      }).pipe(Effect.provide(f.layer));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "an older never-issued intent cannot keep ownership when a newer intent has the same binding and timestamp",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("superseded-event"),
            threadId,
          });
          const sql = yield* SqlClient.SqlClient;
          const store = yield* Receipts.pipe(Effect.provide(layer));
          const [intent] = yield* store.recoveryBatch(0);
          yield* sql`INSERT INTO jones_workspace_retirement_intents(event_id,thread_id,worktree,settled_at) VALUES('newer-intent',${threadId},${f.linked},${intent!.settled_at})`;
          const recover = yield* Recovery.make(
            store,
            () => Effect.die("superseded intent replayed"),
            () => Effect.void,
          );
          yield* recover();
          const older = yield* sql<{
            script_state: string;
            outcome_json: string;
          }>`SELECT * FROM jones_workspace_retirement_intents WHERE event_id=${intent!.event_id}`;
          expect(older[0]!.script_state).toBe("cancelled");
          expect(JSON.parse(older[0]!.outcome_json).reasonCodes).toEqual(["settlement_superseded"]);
          expect(yield* store.claims(f.linked)).toEqual([]);
          expect(
            (yield* store.settlement(threadId, f.linked, intent!.settled_at))!.script_state,
          ).toBe("pending");
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

describe("retirement outcome lookup", () => {
  const outcome = {
    state: "retired",
    reasonCodes: [],
    receiptId: "retirement-receipt",
    fingerprint: null,
    paths: ["/synthetic/work"],
    details: [],
    outputObligations: [],
  } satisfies WorkspaceRetirementOutcome;

  const insertOutcome = (eventId: string, retirement: WorkspaceRetirementOutcome) =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
      INSERT INTO jones_workspace_retirement_intents (event_id, thread_id, worktree, settled_at, outcome_json)
      VALUES (${eventId}, ${threadId}, '/synthetic/work', '2026-01-01T00:00:00.000Z', ${JSON.stringify(retirement)})
    `,
    );

  it.effect("reads the committed outcome while a writer holds an uncommitted outcome", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const lookup = yield* RetirementOutcome.lookup;
      yield* insertOutcome("committed", outcome);
      const next = { ...outcome, state: "held", reasonCodes: ["observation_failed"] } as const;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* insertOutcome("uncommitted", next);
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(release);
          }),
        ),
        { startImmediately: true },
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(held);
        const reader = yield* Effect.forkChild(lookup(threadId), { startImmediately: true });
        // The fixture's single WAL reader finishes its earlier reads before this fence.
        yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
        yield* Effect.yieldNow;
        expect(reader.pollUnsafe(), "lookup is still waiting for the held writer").toBeDefined();
        expect(yield* Fiber.join(reader)).toEqual({
          retirementObservation: "recorded",
          retirement: outcome,
        });
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(writer);
      expect(yield* lookup(threadId)).toEqual({
        retirementObservation: "recorded",
        retirement: next,
      });
    }).pipe(Effect.provide(layerReaderDatabase)),
  );

  it.effect("reads its own uncommitted outcome inside a write transaction", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const lookup = yield* RetirementOutcome.lookup;
      expect(yield* lookup(threadId)).toEqual({ retirementObservation: "none" });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* insertOutcome("uncommitted", outcome);
          expect(yield* lookup(threadId)).toEqual({
            retirementObservation: "recorded",
            retirement: outcome,
          });
        }),
      );
    }).pipe(Effect.provide(layerReaderDatabase)),
  );

  it.effect("reports an unavailable outcome without a SQL client", () =>
    Effect.gen(function* () {
      const lookup = yield* RetirementOutcome.lookup;
      expect(yield* lookup(threadId)).toEqual({ retirementObservation: "unavailable" });
    }),
  );

  it.effect("reports an unavailable outcome when the query fails", () =>
    Effect.gen(function* () {
      const lookup = yield* RetirementOutcome.lookup;
      expect(yield* lookup(threadId)).toEqual({ retirementObservation: "unavailable" });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("checkout lookups", () => {
  const probe = () => ({
    observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
    status: "complete" as const,
    paths: [],
    limits: ["synthetic native adapter"],
  });

  /** A settled, pushed, clean checkout on a file database, ready to retire. */
  const settledCheckout = Effect.gen(function* () {
    const f = yield* fixtureOn(layerReaderDatabase);
    const setup = Effect.gen(function* () {
      yield* f.seed;
      const head = (yield* f.runGit(["rev-parse", "HEAD"], f.linked)).stdout.trim();
      yield* f.runGit(["update-ref", "refs/remotes/origin/work", head]);
      yield* f.dispatch({ type: "thread.settle", commandId: CommandId.make("settle"), threadId });
      const store = yield* Receipts.pipe(Effect.provide(layer));
      const [intent] = yield* store.recoveryBatch(0);
      yield* store.startScript(intent!.event_id);
      yield* store.finishScript(intent!.event_id, "completed", 0);
    });
    const run = (input: {
      readonly ownerCoverage?: { readonly fingerprint: string; readonly paths: readonly string[] };
      readonly revalidate?: Effect.Effect<void>;
    }) =>
      evaluate({
        worktree: f.linked,
        projectRoot: f.repo,
        threadId,
        cause: "owner_action",
        execute: input.ownerCoverage !== undefined,
        ...(input.ownerCoverage ? { ownerCoverage: input.ownerCoverage } : {}),
        rules: resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, projectId),
        admit: Effect.void,
        revalidate: input.revalidate ?? Effect.void,
      }).pipe(
        Effect.provideService(Config.ServerConfig, { ...f.config, workspaceLifecycle: undefined }),
        Effect.provideService(NativeObservations, {
          temporaryRoots: [],
          services: async () => probe(),
          processes: async () => probe(),
          workloads: () => Effect.succeed(probe()),
        }),
      );
    return { f, setup, run };
  });

  /** Which connection each checkout lookup used, in order. `begin` is the reservation's own write. */
  const lookupLanes = (queries: ReturnType<typeof traceSqlRouting>["queries"]) =>
    queries.flatMap(({ query, connection }) =>
      /FROM orchestration_v2_projection_threads\s+WHERE json_extract\(payload_json,'\$\.worktreePath'\) IN/.test(
        query,
      )
        ? [String(connection)]
        : /INSERT INTO jones_workspace_retirement_state/.test(query)
          ? ["begin"]
          : [],
    );
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

  it.effect(
    "checkout lookups leave the writer until the retirement begins, then recheck on it",
    () =>
      Effect.gen(function* () {
        const { f, setup, run } = yield* settledCheckout;
        yield* Effect.gen(function* () {
          yield* setup;
          const proposing = traceSqlRouting();
          const proposal = yield* proposing.trace(run({}));
          assert.equal(proposal.outcome.state, "proposed", JSON.stringify(proposal.outcome));
          assert.deepEqual(lookupLanes(proposing.queries), ["reader", "reader"]);

          const retiring = traceSqlRouting();
          const { outcome } = yield* retiring.trace(
            run({
              ownerCoverage: { fingerprint: proposal.outcome.fingerprint!, paths: [] },
            }),
          );
          assert.equal(outcome.state, "retired", JSON.stringify(outcome));
          assert.isFalse(yield* f.fs.exists(f.linked));
          const lanes = lookupLanes(retiring.queries);
          const begin = lanes.indexOf("begin");
          assert.deepEqual(new Set(lanes.slice(0, begin)), new Set(["reader"]));
          assert.deepEqual(new Set(lanes.slice(begin + 1)), new Set(["writer"]));
          assert.isAtLeast(lanes.length - begin - 1, 2);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
  );

  it.effect.each([
    { status: "running", state: "not_retired" },
    { status: "idle", state: "retired" },
  ] as const)(
    "a $status thread bound just before the retirement begins: $state",
    ({ status, state }) =>
      Effect.gen(function* () {
        const { f, setup, run } = yield* settledCheckout;
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* setup;
          const proposal = yield* run({});
          const late = ThreadId.make("late-thread");
          let bound = false;
          // Runs after the last check before `begin`, and again in the recheck after it.
          const bindOnce = Effect.suspend(() => {
            if (bound) return Effect.void;
            bound = true;
            return orchestrator
              .dispatch({
                type: "thread.create",
                commandId: CommandId.make("late-create"),
                threadId: late,
                projectId,
                createdBy: "user",
                creationSource: "web",
                title: "Late",
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "work",
                worktreePath: f.linked,
              })
              .pipe(
                Effect.andThen(
                  sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.status',${status}) WHERE thread_id=${late}`,
                ),
                Effect.asVoid,
                Effect.orDie,
              );
          });
          const { outcome } = yield* run({
            ownerCoverage: { fingerprint: proposal.outcome.fingerprint!, paths: [] },
            revalidate: bindOnce,
          });
          assert.isTrue(bound);
          assert.equal(outcome.state, state, JSON.stringify(outcome));
          assert.equal(yield* f.fs.exists(f.linked), status === "running");
          if (status === "running") assert.deepEqual(outcome.reasonCodes, ["final_check_conflict"]);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
  );

  it.effect("an unreadable thread row still holds the checkout", () =>
    Effect.gen(function* () {
      const { f, setup, run } = yield* settledCheckout;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setup;
        const proposal = yield* run({});
        const columns = (yield* sql<{ name: string }>`
        SELECT name FROM pragma_table_info('orchestration_v2_projection_threads')`).map(
          ({ name }) => name,
        );
        const select = columns.map((name) =>
          name === "thread_id" ? "'unreadable'" : name === "payload_json" ? "'{'" : `"${name}"`,
        );
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_threads (${columns.map((name) => `"${name}"`).join(",")})
         SELECT ${select.join(",")} FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
          [threadId],
        );
        for (const input of [
          {},
          { ownerCoverage: { fingerprint: proposal.outcome.fingerprint!, paths: [] } },
        ]) {
          const { outcome } = yield* run(input);
          assert.equal(outcome.state, "held", JSON.stringify(outcome));
          assert.include(outcome.reasonCodes, "observation_failed");
        }
        assert.isTrue(yield* f.fs.exists(f.linked));
      }).pipe(Effect.provide(f.layer));
    }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
  );
});
