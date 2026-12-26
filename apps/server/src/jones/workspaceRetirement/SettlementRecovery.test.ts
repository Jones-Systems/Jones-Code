import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Config from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import {
  fixture,
  projectId,
  selection,
  threadId,
} from "../workspaceLifecycle/ManagedConsumer.testkit.ts";
import { ClaimAbsence } from "./ClaimReconciliation.ts";
import type { Probe } from "./ConsumerProbe.ts";
import { NativeObservations } from "./NativeObservations.ts";
import { binding } from "./OutputAttestation.ts";
import {
  checkExactDuties,
  Receipts,
  layer,
  settlementClaimId,
  type SettlementIntent,
} from "./Receipts.ts";
import { evaluate } from "./Runtime.ts";
import * as Recovery from "./SettlementRecovery.ts";
import { TargetObservation } from "./TargetPresence.ts";

it.effect(
  "restart resumes a never-issued settlement once; redelivery and a second recovery do not replay it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          const command = {
            type: "thread.settle" as const,
            commandId: CommandId.make("settle-restart"),
            threadId,
          };
          yield* f.dispatch(command);
          const sql = yield* SqlClient.SqlClient;
          const store = yield* Receipts.pipe(Effect.provide(layer));
          const before = yield* store.recoveryBatch(0);
          expect(before).toHaveLength(1);
          expect(before[0]!.script_state).toBe("pending");
          expect(before[0]!.identity_json).toContain('"status":"bound"');
          yield* f.dispatch(command);
          expect(yield* store.recoveryBatch(0)).toEqual(before);
          let issued = 0;
          const resume = (intent: SettlementIntent) =>
            Effect.gen(function* () {
              if (!(yield* store.startScript(intent.event_id, true))) return;
              issued++;
              yield* store.finishScript(intent.event_id, "completed", 0);
              yield* store.outcome(intent.event_id, {
                ...Recovery.held(intent, "fixture", "Synthetic completion.", "None."),
                state: "proposed",
              });
            }).pipe(Effect.orDie);
          const recover = yield* Recovery.make(store, resume, () => Effect.void);
          yield* recover();
          const restarted = yield* Recovery.make(
            store,
            () =>
              Effect.sync(() => {
                issued++;
              }),
            () => Effect.void,
          );
          yield* restarted();
          expect(issued).toBe(1);
          expect(yield* sql`SELECT script_state FROM jones_workspace_retirement_intents`).toEqual([
            { script_state: "completed" },
          ]);
          expect(
            yield* sql`SELECT claim_id FROM jones_workspace_duty_claims WHERE released_at IS NULL`,
          ).toEqual([]);
          for (let index = 0; index < 101; index++) {
            yield* sql`INSERT INTO jones_workspace_retirement_intents(event_id,thread_id,worktree,settled_at) VALUES(${`old-${index}`},${threadId},${f.linked},'2000-01-01T00:00:00.000Z')`;
          }
          const bounded = yield* Recovery.make(
            store,
            () => Effect.die("obsolete intent issued"),
            () => Effect.void,
          );
          yield* bounded();
          expect(
            yield* sql`SELECT COUNT(*) AS count FROM jones_workspace_retirement_intents WHERE script_state='pending'`,
          ).toEqual([{ count: 1 }]);
          yield* bounded();
          expect(
            yield* sql`SELECT COUNT(*) AS count FROM jones_workspace_retirement_intents WHERE script_state='pending'`,
          ).toEqual([{ count: 0 }]);
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["unsettled", "time", "branch", "replacement", "legacy"] as const)(
  "restart revalidates the still-settled binding and original incarnation (%s)",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-revalidate"),
            threadId,
          });
          const sql = yield* SqlClient.SqlClient;
          const store = yield* Receipts.pipe(Effect.provide(layer));
          if (mode === "unsettled")
            yield* f.dispatch({
              type: "thread.unsettle",
              commandId: CommandId.make("unsettle"),
              reason: "user",
              threadId,
            });
          if (mode === "time")
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.settledAt','2026-11-09T00:00:00.000Z') WHERE thread_id=${threadId}`;
          if (mode === "branch")
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch','other') WHERE thread_id=${threadId}`;
          if (mode === "replacement") {
            yield* f.fs.rename(f.linked, `${f.linked}-original`);
            yield* f.fs.makeDirectory(f.linked);
          }
          if (mode === "legacy")
            yield* sql`DELETE FROM jones_workspace_duty_identity WHERE claim_id LIKE 'settlement-intent:%'`;
          let issued = 0;
          const recover = yield* Recovery.make(
            store,
            () =>
              Effect.sync(() => {
                issued++;
              }),
            () => Effect.void,
          );
          yield* recover();
          expect(issued).toBe(0);
          const [intent] = yield* sql<{
            script_state: string;
          }>`SELECT script_state FROM jones_workspace_retirement_intents`;
          expect(intent!.script_state).toBe(
            ["unsettled", "time"].includes(mode) ? "cancelled" : "pending",
          );
          if (!["unsettled", "time"].includes(mode)) {
            const rows = yield* sql<{
              outcome_json: string;
            }>`SELECT outcome_json FROM jones_workspace_retirement_intents`;
            expect(JSON.parse(rows[0]!.outcome_json).reasonCodes).toEqual([
              mode === "replacement"
                ? "target_incarnation_changed"
                : "settlement_incarnation_unverified",
            ]);
          }
          expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "retiring atomically refuses manual unsettle and exposes the checkout hold through the client error mapper",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-conflict"),
            threadId,
          });
          const sql = yield* SqlClient.SqlClient;
          const engine = yield* Orchestrator.OrchestratorV2;
          const before = (yield* engine.getThreadProjection(threadId)).thread;
          const intents = yield* sql`SELECT * FROM jones_workspace_retirement_intents`;
          yield* sql`INSERT INTO jones_workspace_retirement_state VALUES(${f.linked},'synthetic-incarnation','retiring','synthetic-receipt')`;
          const result = yield* f
            .dispatch({
              type: "thread.unsettle",
              commandId: CommandId.make("unsettle-conflict"),
              threadId,
              reason: "user",
            })
            .pipe(Effect.exit);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            const error = Cause.squash(result.cause);
            expect(userFacingDispatchErrorMessage(error)).toContain("retiring");
          }
          expect((yield* engine.getThreadProjection(threadId)).thread).toEqual(before);
          expect(yield* sql`SELECT * FROM jones_workspace_retirement_intents`).toEqual(intents);
          expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["present", "unknown", "absent", "changed-holder", "completed-race"] as const)(
  "issued scripts never replay; only exact verified absence cancels (%s)",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* Effect.gen(function* () {
          yield* f.seed;
          yield* f.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-issued"),
            threadId,
          });
          const sql = yield* SqlClient.SqlClient;
          const store = yield* Receipts.pipe(Effect.provide(layer));
          const [intent] = yield* store.recoveryBatch(0);
          expect(yield* store.startScript(intent!.event_id)).toBe(true);
          let issued = 0;
          const recover = yield* Recovery.make(
            store,
            () =>
              Effect.sync(() => {
                issued++;
              }),
            () => Effect.void,
          ).pipe(
            Effect.provideService(ClaimAbsence, {
              observe: (claim) =>
                Effect.gen(function* () {
                  if (mode === "changed-holder")
                    yield* sql`UPDATE jones_workspace_duty_claims SET holder_json='"successor"' WHERE claim_id=${claim.claim_id}`;
                  if (mode === "completed-race") {
                    yield* store.finishScript(intent!.event_id, "completed", 0);
                    yield* store.outcome(intent!.event_id, {
                      ...Recovery.held(intent!, "fixture", "Synthetic completion.", "None."),
                      state: "proposed",
                    });
                  }
                  return {
                    holder: claim.holder_json,
                    status:
                      mode === "present"
                        ? ("present" as const)
                        : mode === "unknown"
                          ? ("unknown" as const)
                          : ("verified_absent" as const),
                  };
                }).pipe(Effect.orDie),
            }),
          );
          yield* recover();
          yield* recover();
          expect(issued).toBe(0);
          const [after] = yield* sql<{
            script_state: string;
          }>`SELECT script_state FROM jones_workspace_retirement_intents`;
          expect(after!.script_state).toBe(
            mode === "absent" ? "cancelled" : mode === "completed-race" ? "completed" : "running",
          );
          const claims = yield* store.claims(f.linked);
          expect(
            claims.some((claim) => claim.claim_id === settlementClaimId(intent!.event_id)),
          ).toBe(!["absent", "completed-race"].includes(mode));
          const rows = yield* sql<{
            outcome_json: string;
          }>`SELECT outcome_json FROM jones_workspace_retirement_intents`;
          const outcome = JSON.parse(rows[0]!.outcome_json);
          if (mode === "completed-race") expect(outcome.state).toBe("proposed");
          else
            expect(outcome.reasonCodes).toEqual([
              mode === "absent"
                ? "settle_script_cancelled"
                : mode === "present"
                  ? "settle_script_running"
                  : "settle_script_holder_unverified",
            ]);
        }).pipe(Effect.provide(f.layer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// Children that settle in their parent's checkout, and how often recovery rechecks intents.
const parentId = threadId;
const childId = ThreadId.make("shared-child");
type Fixture = Effect.Success<typeof fixture>;

const live = <A, E>(body: (f: Fixture) => Effect.Effect<A, E, Layer.Success<Fixture["layer"]>>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* fixture;
      return yield* body(f).pipe(Effect.provide(f.layer));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const createChild = Effect.fn(function* (f: Fixture) {
  yield* f.seed;
  yield* f.dispatch({
    type: "thread.create",
    commandId: CommandId.make("child-birth"),
    threadId: childId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Shared child",
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "work",
    worktreePath: f.linked,
  });
});
const linkToParent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId',${parentId}) WHERE thread_id=${childId}`;
});
const settle = (f: Fixture, threadId: ThreadId) =>
  f.dispatch({
    type: "thread.settle",
    commandId: CommandId.make(`settle-${threadId}`),
    threadId,
  });
// The rows an earlier build left: a pending intent with a real claim, for a child whose lineage
// was never consulted. Linking after the settle writes exactly those rows.
const legacyPendingChild = Effect.fn(function* (f: Fixture) {
  yield* createChild(f);
  yield* settle(f, childId);
  yield* linkToParent;
});
const intentOf = Effect.fn(function* (thread: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    event_id: string;
    script_state: string;
    script_started_at: string | null;
    outcome_json: string | null;
  }>`SELECT * FROM jones_workspace_retirement_intents WHERE thread_id=${thread} ORDER BY rowid DESC LIMIT 1`;
  return rows[0]!;
});
const reasons = (row: { outcome_json: string | null }) =>
  row.outcome_json === null ? null : JSON.parse(row.outcome_json).reasonCodes;
const written = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ n: number }>`SELECT total_changes() AS n`)[0]!.n;
});
const probe = (status: Probe["status"] = "complete"): Probe => ({
  observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
  status,
  paths: [],
  limits: ["synthetic native adapter"],
});
const noScript = () => Effect.die("a shared child's script was issued");
const noProposal = () => Effect.die("a proposal was evaluated");

it.effect("a child settled in its parent's worktree ends with a closed intent and no claim", () =>
  live(
    Effect.fn(function* (f) {
      yield* createChild(f);
      yield* linkToParent;
      yield* settle(f, childId);
      const store = yield* Receipts.pipe(Effect.provide(layer));
      const intent = yield* intentOf(childId);
      expect(intent.script_state).toBe("cancelled");
      expect(intent.script_started_at).toBeNull();
      expect(reasons(intent)).toEqual(["settle_script_not_applicable"]);
      expect(yield* store.claims(f.linked)).toEqual([]);
      expect(yield* store.recoveryBatch(0)).toEqual([]);
      expect(yield* store.startScript(intent.event_id)).toBe(false);
    }),
  ),
);

it.effect.each([
  "bound",
  "branch-changed",
  "identity-missing",
  "parent-deleted",
  "parent-moved",
  "replaced",
] as const)(
  "an existing pending child closes only while its live parent owns the path (%s)",
  (mode) =>
    live(
      Effect.fn(function* (f) {
        yield* legacyPendingChild(f);
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Receipts.pipe(Effect.provide(layer));
        if (mode === "branch-changed")
          yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch','other') WHERE thread_id=${childId}`;
        if (mode === "identity-missing")
          yield* sql`DELETE FROM jones_workspace_duty_identity WHERE claim_id LIKE 'settlement-intent:%'`;
        if (mode === "parent-deleted")
          yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.deletedAt','2026-11-09T00:00:00.000Z') WHERE thread_id=${parentId}`;
        if (mode === "parent-moved")
          yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.worktreePath','/elsewhere') WHERE thread_id=${parentId}`;
        if (mode === "replaced") {
          yield* f.fs.rename(f.linked, `${f.linked}-original`);
          yield* f.fs.makeDirectory(f.linked);
        }
        let resumed = 0;
        const recover = yield* Recovery.make(
          store,
          () =>
            Effect.sync(() => {
              resumed++;
            }),
          noProposal,
        );
        yield* recover();
        const intent = yield* intentOf(childId);
        const claimed = (yield* store.claims(f.linked)).map((claim) => claim.claim_id);
        const closes = ["bound", "branch-changed", "identity-missing"].includes(mode);
        expect(intent.script_state).toBe(closes ? "cancelled" : "pending");
        expect(claimed).toEqual(closes ? [] : [settlementClaimId(intent.event_id)]);
        expect(resumed).toBe(mode.startsWith("parent-") ? 1 : 0);
        expect(reasons(intent)).toEqual([
          closes
            ? "settle_script_not_applicable"
            : mode === "replaced"
              ? "target_incarnation_changed"
              : "settle_script_recovery_pending",
        ]);
      }),
    ),
);

it.effect("existing pending rows drain in bounded passes", () =>
  live(
    Effect.fn(function* (f) {
      yield* legacyPendingChild(f);
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Receipts.pipe(Effect.provide(layer));
      const { event_id: event } = yield* intentOf(childId);
      const numbers = sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<149)`;
      yield* sql`${numbers} INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,active_provider_thread_id,created_at,updated_at,archived_at,deleted_at,payload_json) SELECT 'child-'||i,project_id,title,default_provider,runtime_mode,interaction_mode,active_provider_thread_id,created_at,updated_at,archived_at,deleted_at,json_set(payload_json,'$.id','child-'||i) FROM n,orchestration_v2_projection_threads WHERE thread_id=${childId}`;
      yield* sql`${numbers} INSERT INTO jones_workspace_retirement_intents(event_id,thread_id,worktree,settled_at) SELECT 'event-'||i,'child-'||i,worktree,settled_at FROM n,jones_workspace_retirement_intents WHERE event_id=${event}`;
      yield* sql`${numbers} INSERT INTO jones_workspace_duty_claims SELECT 'settlement-intent:event-'||i,worktree,incarnation_id,kind,'child-'||i,json_set(holder_json,'$.eventId','event-'||i),acquired_at,NULL FROM n,jones_workspace_duty_claims WHERE claim_id=${settlementClaimId(event)}`;
      const open = sql<{ pending: number; claims: number }>`SELECT
        (SELECT COUNT(*) FROM jones_workspace_retirement_intents WHERE script_state='pending') AS pending,
        (SELECT COUNT(*) FROM jones_workspace_duty_claims WHERE released_at IS NULL) AS claims`;
      expect(yield* open).toEqual([{ pending: 150, claims: 150 }]);
      const recover = yield* Recovery.make(store, noScript, noProposal);
      yield* recover();
      expect(yield* open).toEqual([{ pending: 50, claims: 50 }]);
      yield* recover();
      expect(yield* open).toEqual([{ pending: 0, claims: 0 }]);
      expect(yield* store.recoveryBatch(0)).toEqual([]);
    }),
  ),
);

it.effect("closing a child leaves its parent's own claim protecting the shared folder", () =>
  live(
    Effect.fn(function* (f) {
      yield* legacyPendingChild(f);
      yield* settle(f, parentId);
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Receipts.pipe(Effect.provide(layer));
      const parentClaim = settlementClaimId((yield* intentOf(parentId)).event_id);
      expect(yield* store.claims(f.linked)).toHaveLength(2);
      const recover = yield* Recovery.make(store, () => Effect.void, noProposal);
      yield* recover();
      expect((yield* intentOf(childId)).script_state).toBe("cancelled");
      expect((yield* intentOf(parentId)).script_state).toBe("pending");
      expect((yield* store.claims(f.linked)).map((claim) => claim.claim_id)).toEqual([parentClaim]);
      const bound = yield* Effect.promise(() => binding(f.linked));
      const refused = yield* checkExactDuties(sql, bound).pipe(Effect.flip);
      expect(refused.reason).toBe("live_duty");
    }),
  ),
);

it.effect.each(["clean", "uncommitted", "untracked", "unpushed"] as const)(
  "closing a child makes no shared worktree removable (%s)",
  (mode) =>
    live(
      Effect.fn(function* (f) {
        yield* f.fs.writeFileString(`${f.linked}/tracked`, "original");
        yield* f.runGit(["add", "tracked"], f.linked);
        yield* f.runGit(["commit", "-m", "tracked fixture"], f.linked);
        if (mode !== "unpushed")
          yield* f.runGit(["update-ref", "refs/remotes/origin/work", "refs/heads/work"]);
        if (mode === "uncommitted") yield* f.fs.writeFileString(`${f.linked}/tracked`, "changed");
        if (mode === "untracked") yield* f.fs.writeFileString(`${f.linked}/novel`, "new");
        yield* legacyPendingChild(f);
        yield* settle(f, parentId);
        const store = yield* Receipts.pipe(Effect.provide(layer));
        const parent = yield* intentOf(parentId);
        yield* store.startScript(parent.event_id);
        yield* store.finishScript(parent.event_id, "completed", 0);
        const head = (yield* f.runGit(["rev-parse", "refs/heads/work"])).stdout;
        // The strongest automatic request: execution, with every host probe complete and empty.
        const remove = evaluate({
          worktree: f.linked,
          projectRoot: f.repo,
          threadId: parentId,
          cause: "settlement",
          execute: true,
          rules: resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, projectId),
          admit: Effect.void,
          revalidate: Effect.void,
        }).pipe(
          Effect.provideService(Config.ServerConfig, {
            ...f.config,
            workspaceLifecycle: undefined,
          }),
          Effect.provideService(NativeObservations, {
            temporaryRoots: [],
            services: async () => probe(),
            processes: async () => probe(),
            workloads: () => Effect.succeed(probe()),
          }),
        );
        const before = (yield* remove).outcome;
        const recover = yield* Recovery.make(store, noScript, () => Effect.void);
        yield* recover();
        expect((yield* intentOf(childId)).script_state).toBe("cancelled");
        const after = (yield* remove).outcome;
        expect(after.state).toBe("held");
        expect(after.reasonCodes).toEqual(before.reasonCodes);
        expect(yield* f.fs.exists(`${f.linked}/tracked`)).toBe(true);
        expect((yield* f.runGit(["rev-parse", "refs/heads/work"])).stdout).toBe(head);
        expect((yield* f.runGit(["worktree", "list", "--porcelain"])).stdout).toContain(f.linked);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT * FROM jones_workspace_retirement_receipts`).toEqual([]);
      }),
    ),
);

it.effect("an unchanged pass writes nothing, and an uncertain intent waits longer each time", () =>
  live(
    Effect.fn(function* (f) {
      yield* createChild(f);
      yield* settle(f, childId);
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Receipts.pipe(Effect.provide(layer));
      let resumed = 0;
      const resume = () =>
        Effect.sync(() => {
          resumed++;
        });
      const recover = yield* Recovery.make(store, resume, noProposal);
      yield* recover();
      expect(resumed).toBe(1);
      expect(reasons(yield* intentOf(childId))).toEqual(["settle_script_recovery_pending"]);
      const before = yield* written;
      // A restart has no memory of the last pass and rechecks the intent.
      const restarted = yield* Recovery.make(store, resume, noProposal);
      yield* restarted();
      expect(resumed).toBe(2);
      expect(yield* written).toBe(before);
      // Due after 1, 2, 4 and 8 minutes, so at minutes 1, 3 and 7 of the next ten.
      for (let minute = 0; minute < 10; minute++) {
        yield* TestClock.adjust("1 minute");
        yield* recover();
      }
      expect(resumed).toBe(5);
      expect(yield* written).toBe(before);
      expect((yield* intentOf(childId)).script_state).toBe("pending");
      // A change to the thread makes it due at once.
      yield* sql`UPDATE orchestration_v2_projection_threads SET updated_at='2026-11-09T00:00:00.000Z' WHERE thread_id=${childId}`;
      yield* recover();
      expect(resumed).toBe(6);
    }),
  ),
);

it.effect("a completed intent waits for host evidence before any Git evaluation", () =>
  live(
    Effect.fn(function* (f) {
      yield* f.seed;
      yield* settle(f, parentId);
      const store = yield* Receipts.pipe(Effect.provide(layer));
      const [intent] = yield* store.recoveryBatch(0);
      yield* store.startScript(intent!.event_id);
      yield* store.finishScript(intent!.event_id, "completed", 0);
      yield* store.outcome(
        intent!.event_id,
        Recovery.held(intent!, "consumer_evidence_unavailable", "no host evidence", "wait"),
      );
      let services: Probe["status"] = "partial";
      let processes: Probe["status"] = "complete";
      const calls = { services: 0, processes: 0, proposed: 0 };
      const recover = yield* Recovery.make(store, noScript, () =>
        Effect.sync(() => {
          calls.proposed++;
        }),
      ).pipe(
        Effect.provideService(NativeObservations, {
          temporaryRoots: [],
          services: async () => {
            calls.services++;
            return probe(services);
          },
          processes: async () => {
            calls.processes++;
            return probe(processes);
          },
          workloads: () => Effect.succeed(probe()),
        }),
      );
      const before = yield* written;
      yield* recover();
      yield* recover();
      expect(calls).toEqual({ services: 1, processes: 0, proposed: 0 });
      services = "complete";
      processes = "partial";
      yield* TestClock.adjust("5 minutes");
      yield* recover();
      expect(calls).toEqual({ services: 2, processes: 1, proposed: 0 });
      expect(yield* written).toBe(before);
      processes = "complete";
      yield* TestClock.adjust("5 minutes");
      yield* recover();
      expect(calls.proposed).toBe(0);
      yield* TestClock.adjust("5 minutes");
      yield* recover();
      expect(calls).toEqual({ services: 3, processes: 2, proposed: 1 });
      // Still uncertain after a full evaluation: the next one is not due with the next pass.
      yield* recover();
      yield* TestClock.adjust("4 minutes");
      yield* recover();
      expect(calls.proposed).toBe(1);
      yield* TestClock.adjust("1 minute");
      yield* recover();
      yield* TestClock.adjust("5 minutes");
      yield* recover();
      expect(calls.proposed).toBe(2);
    }),
  ),
);

it.effect.each(["new observation", "legacy receipt"] as const)(
  "retries a completed settlement once its target can be observed (%s)",
  (fixtureType) =>
    live(
      Effect.fn(function* (f) {
        yield* f.seed;
        yield* settle(f, parentId);
        const store = yield* Receipts.pipe(Effect.provide(layer));
        const [intent] = yield* store.recoveryBatch(0);
        yield* store.startScript(intent!.event_id);
        yield* store.finishScript(intent!.event_id, "completed", 0);

        let observable = false;
        let proposals = 0;
        const recover = yield* Recovery.make(store, noScript, () =>
          Effect.sync(() => {
            proposals++;
          }),
        ).pipe(
          Effect.provideService(TargetObservation, async () =>
            observable
              ? { status: "present" }
              : { status: "unobservable", reason: "target_parent_unreadable" },
          ),
        );
        if (fixtureType === "legacy receipt") {
          yield* store.outcome(
            intent!.event_id,
            Recovery.held(intent!, "target_presence_unavailable", "could not observe", "recheck"),
          );
        } else {
          yield* recover();
          const outcome = JSON.parse((yield* intentOf(parentId)).outcome_json!);
          expect(outcome).toMatchObject({
            state: "held",
            reasonCodes: ["target_observation_unavailable"],
            details: [{ reason: "target_parent_unreadable" }],
          });
        }
        expect(proposals).toBe(0);
        observable = true;
        yield* TestClock.adjust("5 minutes");
        yield* recover();
        expect(proposals).toBe(1);
        expect((yield* intentOf(parentId)).script_state).toBe("completed");
      }),
    ),
);
