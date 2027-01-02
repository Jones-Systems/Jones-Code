import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Restore from "../settlementRestore/SettlementRestore.ts";
import * as StartAdmission from "../provider/StartAdmission.ts";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Boundary from "./NativeBoundary.ts";
import { threadId, selection } from "./ManagedConsumer.testkit.ts";
import { fixture } from "./CheckoutObservationBatch.testkit.ts";

const spawnerProxy = vi.hoisted(() => ({
  spawner: undefined as ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined,
  rawNodeServicesLayer: undefined as typeof NodeServices.layer | undefined,
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Route real NodeServices.layer child spawns through Linux proxy processes without editing ManagedConsumer.testkit.ts.
vi.mock("@effect/platform-node/NodeServices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/platform-node/NodeServices")>();
  const LayerMod = await import("effect/Layer");
  const SpawnerMod = await import("effect/process/ChildProcessSpawner");
  spawnerProxy.rawNodeServicesLayer = actual.layer;
  return {
    ...actual,
    layer: LayerMod.suspend(() =>
      spawnerProxy.spawner === undefined
        ? actual.layer
        : LayerMod.merge(
            actual.layer,
            LayerMod.succeed(SpawnerMod.ChildProcessSpawner, spawnerProxy.spawner),
          ),
    ),
  };
});

const decodeOriginalInput = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      input: Schema.Struct({ transitionId: Schema.String, requestDigest: Schema.String }),
    }),
  ),
);

const testPlatformLayer = () => Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

beforeAll(() =>
  Effect.gen(function* () {
    const rawLayer = spawnerProxy.rawNodeServicesLayer ?? NodeServices.layer;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Linux-only fork page-table offload for test subprocesses.
    if (process.platform === "linux") {
      const spawners: Array<ChildProcessSpawner.ChildProcessSpawner["Service"]> = [];
      for (let i = 0; i < 4; i++) {
        const ctx = yield* Layer.build(
          Layer.fresh(
            NodeChildProcessSpawner.layerProxyProcess({
              executable: process.execPath,
              env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: "1",
                NODE_OPTIONS: undefined,
                WATCH_REPORT_DEPENDENCIES: undefined,
              },
            }),
          ).pipe(Layer.provide(rawLayer)),
        );
        spawners.push(Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner));
      }
      let cursor = 0;
      spawnerProxy.spawner = ChildProcessSpawner.make((command) =>
        spawners[cursor++ % spawners.length]!.spawn(command),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          spawnerProxy.spawner = undefined;
        }),
      );
    }
    yield* Effect.void.pipe(Effect.provide(Sqlite.layerMemory));
  }),
);

describe.concurrent("ManagedConsumers", () => {
  it.effect(
    "real recreation invalidates the absent prior lineage then records a new physical incarnation before provider use",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            yield* f.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("initial-settle"),
              threadId,
            });
            yield* f.dispatch({
              type: "thread.unsettle",
              commandId: CommandId.make("lineage"),
              threadId,
              reason: "user",
            });
            const prior = f.state.view().binding!;
            yield* f.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("settle-before-removal"),
              threadId,
            });
            const sql = yield* SqlClient.SqlClient;
            const adminResult = yield* f.runGit(["rev-parse", "--absolute-git-dir"], f.linked);
            const admin = adminResult.stdout.trim();
            const reflog = yield* f.fs.readFileString(`${admin}/logs/HEAD`);
            // Manual deletion retains the exact registration and HEAD reflog that C8 can reconcile.
            yield* f.fs.remove(f.linked, { recursive: true });
            expect(yield* f.fs.readFileString(`${admin}/logs/HEAD`)).toBe(reflog);
            expect((yield* f.runGit(["worktree", "list", "--porcelain"])).stdout).toContain(
              `worktree ${f.linked}\nHEAD ${prior.head}\nbranch refs/heads/work\n`,
            );
            expect(yield* f.fs.exists(f.linked)).toBe(false);
            yield* f.dispatch({
              type: "thread.unsettle",
              commandId: CommandId.make("plain-unsettle-before-turn"),
              threadId,
              reason: "user",
            });
            expect(yield* f.fs.exists(f.linked)).toBe(false);
            expect(f.calls).not.toContain("git-create");
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
            let sourceInvalidated = false;
            f.state.beforeRegistryRead = Effect.gen(function* () {
              if (!f.calls.includes("git-created") || sourceInvalidated) return;
              expect(
                yield* sql`SELECT transition_id FROM jones_workspace_lifecycle_bindings WHERE worktree=${f.linked}`,
              ).toEqual([]);
              sourceInvalidated = true;
              f.calls.push("source-invalidated");
            }).pipe(Effect.orDie);
            f.state.beforeProviderUse = Effect.sync(() => {
              expect(sourceInvalidated).toBe(true);
              expect(f.state.view().binding!.incarnation_id).not.toBe(prior.incarnation_id);
              expect(f.state.view().binding!.source_generation).not.toBe(prior.source_generation);
            });
            yield* f.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("recreate-work"),
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("recreate-work"),
              text: "Synthetic recreation",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            expect(f.state.view().binding!.incarnation_id).toBe(prior.incarnation_id);
            yield* (yield* Worker.OrchestrationEffectWorkerV2).drain(20);
            const effects = yield* (yield* Outbox.EffectOutboxV2).listByCommandId(
              CommandId.make("recreate-work"),
            );
            expect(
              effects
                .filter((effect) => effect.request.type === "provider-turn.start")
                .map((effect) => ({ status: effect.status, lastError: effect.lastError })),
            ).toEqual([{ status: "succeeded", lastError: null }]);
            expect(f.calls).toContain("provider-send");
            expect(f.calls.indexOf("git-create")).toBeLessThan(f.calls.indexOf("provider-open"));
            expect(f.calls[f.calls.indexOf("git-create") - 1]).toBe("show");
            expect(f.calls.indexOf("git-created")).toBeLessThan(
              f.calls.indexOf("source-invalidated"),
            );
            expect(f.calls.indexOf("source-invalidated")).toBeLessThan(
              f.calls.indexOf("provider-open"),
            );
            expect(f.state.view().binding!.incarnation_id).not.toBe(prior.incarnation_id);
            expect(f.state.view().binding!.head).toBe(prior.head);
            expect(yield* f.fs.exists(f.linked)).toBe(true);
            expect((yield* f.runGit(["rev-parse", "HEAD"], f.linked)).stdout.trim()).toBe(
              prior.head,
            );
            yield* (yield* Worker.OrchestrationEffectWorkerV2).drain(20);
            expect(f.calls.filter((call) => call === "git-create")).toHaveLength(1);
            expect(f.calls.filter((call) => call === "git-created")).toHaveLength(1);
            expect(f.calls.filter((call) => call === "provider-send")).toHaveLength(1);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect.each(["ensure", "baseline"] as const)(
    "real managed %s survives multiple claim intervals without replaying its registry transition",
    (waitAt) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const ensureEntered = yield* Deferred.make<void>();
            const baselineEntered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            // Baseline capture overlaps native loading. Wait for its sibling to finish real Git
            // work before advancing the test clock through the Git subprocess timeout.
            f.state.beforeProviderEnsure = Deferred.succeed(ensureEntered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
            if (waitAt === "baseline") {
              f.state.beforeBaseline = Deferred.succeed(baselineEntered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              );
            }
            const commandId = CommandId.make(`long-${waitAt}`);
            yield* f.dispatch({
              type: "message.dispatch",
              commandId,
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`long-${waitAt}`),
              text: "Synthetic long initialization",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const outbox = yield* Outbox.EffectOutboxV2;
            const start = (yield* outbox.listByCommandId(commandId)).find(
              (row) => row.request.type === "provider-turn.start",
            );
            if (start === undefined || start.request.type !== "provider-turn.start")
              return yield* Effect.die("Missing exact synthetic provider start");
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const admitted = yield* orchestrator.getThreadProjection(threadId);
            const runId = start.request.runId;
            const attemptId = admitted.runs.find((run) => run.id === runId)!.activeAttemptId;
            const worker = yield* Worker.OrchestrationEffectWorkerV2;
            const pending = yield* worker.drain(20).pipe(Effect.forkChild);
            yield* Deferred.await(ensureEntered);
            if (waitAt === "baseline") yield* Deferred.await(baselineEntered);
            const original = Option.getOrThrow(yield* outbox.get(start.id));
            const resumes = f.state.resumes;
            for (let interval = 0; interval < 4; interval++) {
              yield* TestClock.adjust("10 seconds");
              const live = Option.getOrThrow(yield* outbox.get(start.id));
              expect(live.status, `Custody observation ${interval + 1}: ${live.lastError}`).toBe(
                "running",
              );
              expect(live.leaseOwner).toBe(original.leaseOwner);
              expect(live.attemptCount).toBe(original.attemptCount);
              expect(live.commandId).toBe(original.commandId);
              expect(live.payloadIdentity).toBe(original.payloadIdentity);
              expect(live.updatedAt).toBe(original.updatedAt);
              expect(f.state.resumes).toBe(resumes);
              expect(f.calls.filter((call) => call === "provider-send")).toHaveLength(0);
            }
            yield* Deferred.succeed(release, undefined);
            yield* outbox.awaitCompletion([start.id]);
            yield* Fiber.join(pending);
            expect(f.calls.filter((call) => call === "provider-send")).toHaveLength(1);
            const settled = Option.getOrThrow(yield* outbox.get(start.id));
            expect(settled.status).toBe("succeeded");
            expect(settled.attemptCount).toBe(original.attemptCount);
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run = projection.runs.find((candidate) => candidate.id === runId)!;
            expect(run.status).toBe("running");
            expect(run.activeAttemptId).toBe(attemptId);
            const sql = yield* SqlClient.SqlClient;
            const transitions = yield* sql<{
              readonly transition_id: string;
              readonly state: string;
            }>`
        SELECT transition_id,state FROM jones_workspace_lifecycle_transitions`;
            expect(transitions.every((transition) => transition.state === "confirmed")).toBe(true);
            expect(
              new Set(
                transitions.map((transition) =>
                  transition.transition_id.replace(/:(start|resume)$/, ""),
                ),
              ).size,
            ).toBe(1);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect.each(["worker", "attempt", "command", "request", "generation"] as const)(
    "a changed claim %s during real baseline loses custody without sending or settling its successor",
    (change) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const entered = yield* Deferred.make<void>();
            f.state.beforeBaseline = Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
            );
            const commandId = CommandId.make(`lost-${change}`);
            yield* f.dispatch({
              type: "message.dispatch",
              commandId,
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`lost-${change}`),
              text: "Synthetic lost claim",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const outbox = yield* Outbox.EffectOutboxV2;
            const start = (yield* outbox.listByCommandId(commandId)).find(
              (row) => row.request.type === "provider-turn.start",
            );
            if (start === undefined || start.request.type !== "provider-turn.start")
              return yield* Effect.die("Missing exact synthetic provider start");
            const runId = start.request.runId;
            const pending = yield* (yield* Worker.OrchestrationEffectWorkerV2)
              .drain(20)
              .pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            const sql = yield* SqlClient.SqlClient;
            if (change === "worker")
              yield* sql`UPDATE orchestration_v2_effect_outbox SET lease_owner='successor' WHERE effect_id=${start.id}`;
            if (change === "attempt")
              yield* sql`UPDATE orchestration_v2_effect_outbox SET attempt_count=attempt_count+1 WHERE effect_id=${start.id}`;
            if (change === "command")
              yield* sql`UPDATE orchestration_v2_effect_outbox SET command_id='successor' WHERE effect_id=${start.id}`;
            if (change === "request")
              yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json=json_set(payload_json,'$.runId','successor') WHERE effect_id=${start.id}`;
            if (change === "generation") {
              const changedGeneration = "2099-01-01T00:00:00.000Z";
              yield* sql`UPDATE orchestration_v2_effect_outbox SET updated_at=${changedGeneration} WHERE effect_id=${start.id}`;
            }
            const successor = yield* outbox.get(start.id);
            yield* TestClock.adjust("10 seconds");
            // Join the exact claimant; custody loss must reach normal run failure
            // persistence even though the blocked baseline never returned.
            yield* Fiber.await(pending);
            expect(f.calls.filter((call) => call === "provider-send")).toHaveLength(0);
            expect(yield* outbox.get(start.id)).toEqual(successor);
            const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
              threadId,
            );
            expect(projection.runs.find((run) => run.id === runId)!.status).toBe("failed");
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect(
    "real command precommit issues present and removed unsettle/restore attestations; registry I/O stays outside SQL transactions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const sql = yield* SqlClient.SqlClient;
            f.state.beforeRegistryRead = Effect.gen(function* () {
              expect(Option.isNone(yield* Effect.serviceOption(sql.transactionService))).toBe(true);
            });
            const settle = (id: string) =>
              f.dispatch({ type: "thread.settle", commandId: CommandId.make(id), threadId });
            const unsettle = (id: string) =>
              f.dispatch({
                type: "thread.unsettle",
                reason: "user",
                commandId: CommandId.make(id),
                threadId,
              });
            yield* settle("settle-present");
            yield* unsettle("unsettle-present");
            expect(yield* f.fs.exists(f.linked)).toBe(true);
            expect(f.calls).not.toContain("git-create");
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
            const original = f.state.view().binding!;
            expect(original).not.toBeNull();
            yield* settle("settle-restore-present");
            yield* (yield* Restore.SettlementRestore).restore({
              threadId,
              settleCommandId: CommandId.make("settle-restore-present"),
              commandId: CommandId.make("restore-present"),
            });
            yield* settle("settle-removed");
            yield* f.runGit(["worktree", "remove", f.linked]);
            yield* unsettle("unsettle-removed");
            expect(yield* f.fs.exists(f.linked)).toBe(false);
            expect(f.calls).not.toContain("git-create");
            expect(f.state.view().binding!.incarnation_id).toBe(original.incarnation_id);
            const rows = yield* sql<{
              source_json: string;
            }>`SELECT source_json FROM jones_workspace_lifecycle_transitions WHERE transition_id='command:unsettle-removed:unsettle'`;
            expect(rows[0]!.source_json).toContain('\\"missing\\":true');
            yield* settle("settle-restore");
            yield* (yield* Restore.SettlementRestore).restore({
              threadId,
              settleCommandId: CommandId.make("settle-restore"),
              commandId: CommandId.make("restore-removed"),
            });
            expect(f.state.view().binding!.incarnation_id).toBe(original.incarnation_id);
            expect(f.state.resumes).toBe(4);
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
            expect(yield* sql`SELECT state FROM jones_workspace_lifecycle_transitions`).toEqual([
              { state: "confirmed" },
              { state: "confirmed" },
              { state: "confirmed" },
              { state: "confirmed" },
            ]);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect(
    "real worker/start/session consumers read CAS back before provider effects and check a loaded-session resume again",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            // Keep the worker's original admission live through the loaded-session probes.
            const captured =
              yield* Deferred.make<Effect.Effect<void, Adapter.ProviderAdapterError>>();
            const loaded = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            f.state.beforeProviderEnsure = Effect.gen(function* () {
              const revalidation = yield* StartAdmission.CurrentRevalidation;
              if (revalidation === undefined)
                return yield* Effect.die("The worker did not supply native load admission");
              yield* Deferred.succeed(captured, revalidation);
            });
            f.state.beforeProviderUse = Deferred.succeed(loaded, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
            yield* f.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("start-work"),
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("start-work"),
              text: "Synthetic work",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const worker = yield* Worker.OrchestrationEffectWorkerV2;
            const draining = yield* worker.drain(20).pipe(Effect.forkChild);
            yield* Effect.raceFirst(
              Deferred.await(loaded),
              Fiber.join(draining).pipe(
                Effect.andThen(Effect.die("The worker did not reach the loaded provider")),
              ),
            );
            const revalidate = yield* Deferred.await(captured);
            const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
              threadId,
            );
            const providerThread = projection.providerThreads[0]!;
            const live = yield* (yield* Sessions.ProviderSessionManagerV2).get(
              providerThread.providerSessionId!,
            );
            expect(Option.isSome(live)).toBe(true);
            if (Option.isNone(live)) return;
            const beforeEnsure = f.state.resumes;
            yield* live.value
              .ensureThread({
                threadId,
                existingProviderThread: providerThread,
                modelSelection: selection,
                runtimePolicy: Adapter.ProviderAdapterRuntimePolicy.make({
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: f.linked,
                }),
              })
              .pipe(Effect.provideService(StartAdmission.CurrentRevalidation, revalidate));
            // The adapter's nested native admission reuses this operation's original transition.
            expect(f.state.resumes).toBe(beforeEnsure + 1);
            const count = f.state.resumes;
            const externalResumes = f.calls.filter((call) => call === "provider-resume").length;
            const resume = () =>
              live.value
                .resumeThread({
                  threadId,
                  providerThread,
                  modelSelection: selection,
                  runtimePolicy: Adapter.ProviderAdapterRuntimePolicy.make({
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: f.linked,
                  }),
                })
                .pipe(Effect.provideService(StartAdmission.CurrentRevalidation, revalidate));
            yield* resume();
            expect(f.state.resumes).toBe(count + 1);
            expect(f.calls.filter((call) => call === "provider-resume")).toHaveLength(
              externalResumes,
            );
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch','changed') WHERE thread_id=${threadId}`;
            expect(Exit.isFailure(yield* Effect.exit(resume()))).toBe(true);
            expect(f.calls.filter((call) => call === "provider-resume")).toHaveLength(
              externalResumes,
            );
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch',${projection.thread.branch}) WHERE thread_id=${threadId}`;
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(draining);
            expect(f.calls).toContain("provider-open");
            expect(
              yield* sql`SELECT last_error FROM orchestration_v2_effect_outbox WHERE last_error IS NOT NULL`,
            ).toEqual([]);
            expect(f.calls).toContain("provider-send");
            expect(f.calls.indexOf("cas")).toBeLessThan(f.calls.indexOf("provider-open"));
            expect(f.calls[f.calls.indexOf("provider-open") - 1]).toBe("show");
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect.each(["present", "removed"] as const)(
    "implicit new work invalidates the exact %s checkout before command commit",
    (presence) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            yield* f.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("settle-before-lineage"),
              threadId,
            });
            yield* f.dispatch({
              type: "thread.unsettle",
              reason: "user",
              commandId: CommandId.make("record-lineage"),
              threadId,
            });
            const original = f.state.view().binding!;
            yield* f.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("settle-before-work"),
              threadId,
            });
            if (presence === "removed") yield* f.runGit(["worktree", "remove", f.linked]);
            yield* f.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("implicit-work"),
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("implicit-work"),
              text: "Synthetic queued work",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            expect(f.state.view().binding!.incarnation_id).toBe(original.incarnation_id);
            expect(f.state.resumes).toBe(2);
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect.each(["attempt", "assignment", "birth", "head", "directory", "cancellation"] as const)(
    "fresh production attestation holds a changed %s before the first provider effect",
    (change) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const sql = yield* SqlClient.SqlClient;
            yield* f.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("start-work"),
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("start-work"),
              text: "Synthetic work",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            f.state.afterResume = Effect.gen(function* () {
              f.state.afterResume = Effect.void;
              if (change === "assignment")
                yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch','changed') WHERE thread_id=${threadId}`;
              if (change === "attempt")
                yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.activeAttemptId','changed') WHERE thread_id=${threadId}`;
              if (change === "birth")
                yield* sql`UPDATE orchestration_events SET event_id='replaced-birth' WHERE stream_id=${threadId} AND event_type='thread.created'`;
              if (change === "head")
                yield* f
                  .runGit(["commit", "--allow-empty", "-m", "successor"], f.linked)
                  .pipe(Effect.orDie);
              if (change === "directory") {
                yield* f.fs.rename(f.linked, `${f.linked}-old`).pipe(Effect.orDie);
                yield* f.fs.makeDirectory(f.linked).pipe(Effect.orDie);
                yield* f.fs.copyFile(`${f.linked}-old/.git`, `${f.linked}/.git`).pipe(Effect.orDie);
              }
              if (change === "cancellation")
                yield* sql`UPDATE orchestration_v2_effect_outbox SET status='cancelled' WHERE thread_id=${threadId} AND status='running'`;
            }).pipe(Effect.orDie);
            yield* (yield* Worker.OrchestrationEffectWorkerV2).drain(20).pipe(Effect.exit);
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
            expect(f.state.resumes).toBe(1);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect.each(["assignment", "birth", "head", "directory"] as const)(
    "nested activation keeps the original operation and refuses a changed %s after opening the session",
    (change) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const sql = yield* SqlClient.SqlClient;
            yield* f.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("nested-work"),
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("nested-work"),
              text: "Synthetic nested work",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            f.state.beforeRegistryRead = Effect.gen(function* () {
              if (!f.calls.includes("provider-open")) return;
              f.state.beforeRegistryRead = Effect.void;
              if (change === "assignment")
                yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch','changed') WHERE thread_id=${threadId}`;
              if (change === "birth")
                yield* sql`UPDATE orchestration_events SET event_id='replaced-birth' WHERE stream_id=${threadId} AND event_type='thread.created'`;
              if (change === "head")
                yield* f
                  .runGit(["commit", "--allow-empty", "-m", "nested successor"], f.linked)
                  .pipe(Effect.orDie);
              if (change === "directory") {
                yield* f.fs.rename(f.linked, `${f.linked}-old`).pipe(Effect.orDie);
                yield* f.fs.makeDirectory(f.linked).pipe(Effect.orDie);
                yield* f.fs.copyFile(`${f.linked}-old/.git`, `${f.linked}/.git`).pipe(Effect.orDie);
              }
            }).pipe(Effect.orDie);
            yield* (yield* Worker.OrchestrationEffectWorkerV2).drain(20).pipe(Effect.exit);
            expect(f.calls).toContain("provider-open");
            expect(f.calls).not.toContain("provider-ensure");
            expect(f.calls).not.toContain("provider-send");
            const originals = yield* sql<{
              transition_id: string;
            }>`SELECT transition_id FROM jones_workspace_lifecycle_transitions`;
            expect(originals).toHaveLength(2);
            expect(
              new Set(originals.map((row) => row.transition_id.replace(/:(start|resume)$/, "")))
                .size,
            ).toBe(1);
            expect(f.state.resumes).toBe(2);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect(
    "lost CAS response reconciles the stored original after restart without reissuing native execution authority",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const sql = yield* SqlClient.SqlClient;
            yield* f.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("start-work"),
              threadId,
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("start-work"),
              text: "Synthetic work",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            f.state.loseResponse = true;
            yield* (yield* Worker.OrchestrationEffectWorkerV2).drain(20).pipe(Effect.exit);
            const rows = yield* sql<{
              transition_id: string;
              source_json: string;
              expected_generation: string | null;
            }>`SELECT transition_id,source_json,expected_generation FROM jones_workspace_lifecycle_transitions WHERE state='invoking'`;
            expect(rows).toHaveLength(1);
            const { input } = yield* decodeOriginalInput(rows[0]!.source_json);
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  Boundary.withOriginalTransition(
                    input.transitionId.replace(/:start$/, ""),
                    null,
                    Boundary.beforeUse({ threadId, boundary: "start" }).pipe(
                      Effect.provideService(Boundary.OriginalNativeTransition, {
                        id: input.transitionId.replace(/:start$/, ""),
                        requestDigest: input.requestDigest,
                      }),
                    ),
                  ).pipe(Effect.provide(Layer.fresh(f.restartLifecycle))),
                ),
              ),
            ).toBe(true);
            expect(
              yield* sql`SELECT state,expected_generation FROM jones_workspace_lifecycle_transitions`,
            ).toEqual([{ state: "confirmed", expected_generation: rows[0]!.expected_generation }]);
            expect(f.state.resumes).toBe(1);
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );

  it.effect.each(["lineage", "branch", "head"] as const)(
    "missing checkout refuses a missing prior %s before recreation",
    (missing) =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* f.seed;
            const sql = yield* SqlClient.SqlClient;
            yield* f.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("first-settle"),
              threadId,
            });
            if (missing !== "lineage") {
              yield* f.dispatch({
                type: "thread.unsettle",
                commandId: CommandId.make("lineage"),
                threadId,
                reason: "user",
              });
              yield* f.dispatch({
                type: "thread.settle",
                commandId: CommandId.make("second-settle"),
                threadId,
              });
            }
            yield* f.runGit(["worktree", "remove", f.linked]);
            if (missing === "branch")
              yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch',NULL) WHERE thread_id=${threadId}`;
            if (missing === "head") yield* f.runGit(["update-ref", "-d", "refs/heads/work"]);
            const result = yield* Effect.exit(
              f.dispatch({
                type: "thread.unsettle",
                commandId: CommandId.make("missing-work"),
                threadId,
                reason: "user",
              }),
            );
            expect(Exit.isFailure(result)).toBe(true);
            expect(f.state.resumes).toBe(missing === "lineage" ? 0 : 1);
            expect(f.calls).not.toContain("git-create");
            expect(f.calls.some((call) => call.startsWith("provider-"))).toBe(false);
          }).pipe(Effect.provide(f.layer));
        }),
      ).pipe(Effect.provide(testPlatformLayer())),
  );
});
