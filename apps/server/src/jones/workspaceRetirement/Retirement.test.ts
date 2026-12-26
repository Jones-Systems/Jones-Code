// oxlint-disable effecttsgo/node-builtin-import -- Interruption cases use disposable native Git worktrees.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../../config.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../workspaceLifecycle/RegistryCli.ts";
import { command, ownedFixture } from "./Conformance.testkit.ts";
import { layer } from "./Receipts.ts";
import { retire } from "./RetirementExecutor.ts";
import { NativeObservations } from "./NativeObservations.ts";
import { evaluate } from "./Runtime.ts";
import {
  absentCheckoutCases,
  fixtureSql,
  retirementCases,
  type EvaluateRetirement,
} from "./Retirement.testkit.ts";
it.each(Object.entries(retirementCases))("%s", (_name, run) => run());

// These cases need real fiber interruption. The standalone interpreter is sequential.
const interruptionFixture = Effect.acquireRelease(Effect.promise(ownedFixture), (fixture) =>
  Effect.promise(fixture.release),
);
const interruptionSql = (base: string, name: string) =>
  Effect.acquireRelease(
    Effect.promise(() => fixtureSql(NodePath.join(base, name))),
    (fixture) => Effect.sync(fixture.close),
  );

effectIt.effect("an interrupted request never leaves a permanently retiring checkout", () =>
  Effect.gen(function* () {
    const { base, repo, worktree, input } = yield* interruptionFixture;
    const f = yield* interruptionSql(base, "interrupted-request.sqlite3");
    const observing = yield* Deferred.make<void>();
    let observations = 0;
    let removals = 0;
    const run = retire({
      cause: "owner_action",
      projectRoot: repo,
      worktree,
      maxLevel: "branch-retained",
      admit: Effect.void,
      observe: Effect.gen(function* () {
        if (++observations === 2) yield* Deferred.succeed(observing, undefined);
        return input;
      }),
      revalidate: Effect.void,
      finalizeOutputs: () => Effect.void,
      remove: Effect.promise(async () => {
        removals++;
        await command(repo, ["worktree", "remove", "--", worktree]);
      }),
    }).pipe(Effect.provide(layer), Effect.provideService(SqlClient.SqlClient, f.sql));
    const fiber = yield* run.pipe(Effect.forkChild);
    yield* Deferred.await(observing);
    yield* Fiber.interrupt(fiber);
    const states = f.db
      .prepare("SELECT state FROM jones_workspace_retirement_state")
      .all()
      .map((row) => row.state);
    NodeAssert.ok(
      !states.includes("retiring"),
      `removals ${removals}, state ${JSON.stringify(states)}`,
    );
    if (!removals) NodeAssert.equal((yield* run).state, "retired");
    yield* Effect.promise(() => NodeAssert.rejects(NodeFSP.lstat(worktree), { code: "ENOENT" }));
  }),
);

effectIt.effect("an interruption during native removal is settled by readback", () =>
  Effect.gen(function* () {
    const { base, repo, worktree, input } = yield* interruptionFixture;
    const f = yield* interruptionSql(base, "interrupted-removal.sqlite3");
    const removing = yield* Deferred.make<void>();
    const fiber = yield* retire({
      cause: "sweep",
      projectRoot: repo,
      worktree,
      maxLevel: "branch-retained",
      admit: Effect.void,
      observe: Effect.succeed(input),
      revalidate: Effect.void,
      finalizeOutputs: () => Effect.void,
      remove: Deferred.succeed(removing, undefined).pipe(
        Effect.andThen(Effect.promise(() => command(repo, ["worktree", "remove", "--", worktree]))),
        Effect.asVoid,
      ),
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(SqlClient.SqlClient, f.sql),
      Effect.forkChild,
    );
    yield* Deferred.await(removing);
    yield* Fiber.interrupt(fiber);
    NodeAssert.deepEqual(
      f.db.prepare("SELECT state FROM jones_workspace_retirement_receipts").all(),
      [{ __proto__: null, state: "retired" }],
    );
    NodeAssert.deepEqual(f.db.prepare("SELECT state FROM jones_workspace_retirement_state").all(), [
      { __proto__: null, state: "retired" },
    ]);
  }),
);

const probe = () => ({
  observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
  status: "complete" as const,
  paths: [],
  limits: ["synthetic native adapter"],
});
// Settings evaluation with no lifecycle registry, thread or native workload configured.
const settingsEvaluation: EvaluateRetirement = (sql, { registry, admit, ...request }) =>
  evaluate({
    ...request,
    threadId: null,
    rules: resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, ProjectId.make("synthetic-project")),
    admit: admit ?? Effect.void,
    revalidate: Effect.void,
  }).pipe(
    registry
      ? Effect.provideService(
          Registry.LifecycleRegistry,
          registry as unknown as Registry.LifecycleRegistry["Service"],
        )
      : (effect) => effect,
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(Config.ServerConfig, {
      workspaceLifecycle: undefined,
    } as unknown as Config.ServerConfig["Service"]),
    Effect.provideService(
      Projections.ProjectionStoreV2,
      {} as unknown as Projections.ProjectionStoreV2["Service"],
    ),
    Effect.provideService(NativeObservations, {
      temporaryRoots: [],
      services: async () => probe(),
      processes: async () => probe(),
      workloads: () => Effect.succeed(probe()),
    }),
  );
it.each(Object.entries(absentCheckoutCases(settingsEvaluation)))("%s", (_name, run) => run());
