/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as P from "@t3tools/contracts/jones/workstreamsPersonal";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../../../config.ts";
import * as SupersededTerminalTrace from "../../orchestration/SupersededTerminalTrace.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Queue from "../../../orchestration-v2/QueueCompatibility.ts";
import * as Launch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Sink from "../../../orchestration-v2/EventSink.ts";
import * as Outbox from "../../../orchestration-v2/EffectOutbox.ts";
import * as Clones from "../../../project/ProjectCloneTracker.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import personalMigration from "../../persistence/Migrations/153_JonesPersonalWorkstreams.ts";
import lifecycleMigration from "../../persistence/Migrations/159_JonesWorkstreamLifecycleRevision.ts";
import snoozeMigration from "../../persistence/Migrations/160_JonesWorkstreamSnooze.ts";
import nameIconMigration from "../../persistence/Migrations/161_JonesWorkstreamNameIcons.ts";
import fleetMigration from "../../persistence/Migrations/168_JonesPersonalWorkstreamFleet.ts";
import autoRouteMigration from "../../persistence/Migrations/158_JonesWorkstreamAutoRoute.ts";
import routedUnseenMigration from "../../persistence/Migrations/182_JonesWorkstreamRoutedUnseen.ts";
import descriptionsMigration from "../../persistence/Migrations/200_JonesWorkstreamDescriptions.ts";
import profileMigration from "../../persistence/Migrations/202_JonesSidebarProfiles.ts";
import * as SidebarProfiles from "../../sidebarProfiles/service.ts";
import * as SidebarProfileChanges from "../../sidebarProfiles/changes.ts";
import * as Personal from "../personal/service.ts";
import * as AutoRoute from "./WorkstreamAutoRoute.ts";
import * as Model from "./WorkstreamClassifierModel.ts";
import type { FailCode } from "./policy.ts";

const environmentId = EnvironmentId.make("synthetic-auto-route-server");
const projectId = ProjectId.make("synthetic-project");
const now = "2026-01-01T00:00:00.000Z";
const SECRET_PROMPT = "synthetic-dispatched-prompt-body-7f3c";

type Shell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "title" | "lineage" | "delegatedFrom" | "archivedAt"
> & { deletedAt?: unknown };

const makeFixture = () => {
  const shells = new Map<string, Shell>();
  const model = {
    calls: 0,
    prompts: [] as string[],
    next: (): Effect.Effect<string, Model.WorkstreamClassifierModelError> =>
      Effect.succeed('{"choice":null,"confidence":"low","runnerUp":null,"basis":"none"}'),
  };
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL,
        archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL)`;
      yield* sql`CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_projects VALUES(${projectId}, 'Synthetic project', NULL)`;
      yield* personalMigration;
      yield* lifecycleMigration;
      yield* snoozeMigration;
      yield* nameIconMigration;
      yield* fleetMigration;
      yield* autoRouteMigration;
      yield* routedUnseenMigration;
      yield* descriptionsMigration;
      yield* profileMigration;
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  const base = SidebarProfiles.layer.pipe(
    Layer.provideMerge(Personal.layer),
    Layer.provide(SidebarProfileChanges.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        Config.ServerConfig.layerTest(process.cwd(), { prefix: "auto-route-test-" }),
        Layer.succeed(Environment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed((shells.get(id) ?? null) as OrchestrationV2ThreadShell | null),
        dispatch: () => Effect.succeed({ sequence: 42, storedEvents: [] }),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(
        Model.WorkstreamClassifierModel,
        Model.WorkstreamClassifierModel.of({
          run: (input) =>
            Effect.gen(function* () {
              model.calls += 1;
              model.prompts.push(input.prompt);
              const requested = { instanceId: "fake", model: "fake-model" };
              yield* input.onRequested(requested);
              return yield* model.next();
            }),
        }),
      ),
    ),
  );
  const thread = (
    id: string,
    title: string,
    options: { lineage?: Shell["lineage"]; delegated?: boolean; updatedAt?: string } = {},
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make(id);
      const lineage = options.lineage ?? {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      };
      const payload = {
        lineage,
        ...(options.delegated
          ? { delegatedFrom: { environmentId, threadId: "peer", title: "x" } }
          : {}),
      };
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES(${threadId}, ${projectId},
        ${title}, ${options.updatedAt ?? now}, NULL, NULL, ${JSON.stringify(payload)})`;
      shells.set(threadId, {
        id: threadId,
        projectId,
        title,
        lineage,
        archivedAt: null,
        ...(options.delegated
          ? {
              delegatedFrom: {
                environmentId,
                threadId: ThreadId.make("peer"),
                title: "x",
              },
            }
          : {}),
      } as Shell);
      return threadId;
    });
  return { base, model, thread, shells };
};

const route = Layer.build(AutoRoute.layerWorker).pipe(
  Effect.map((context) => Context.get(context, AutoRoute.WorkstreamAutoRoute)),
);
const w = (id: string, name = id) =>
  P.newPersonalWorkstream({ id, name, orderKey: "n", now, origin: "fixture" });
const observation = (threadId: ThreadId, commandId = "cmd-1") => ({
  threadId,
  commandId,
  messageId: `msg-${commandId}`,
  text: SECRET_PROMPT,
});
const reply = (choice: number | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ choice, confidence: "high", runnerUp: null, basis: "both", ...extra });
const rows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<
    Record<string, unknown>
  >`SELECT * FROM jones_workstream_auto_route_decisions ORDER BY created_at, rowid`;
});

/** Two groups: "voice" with one member thread, "updates" empty; candidates order voice=1, updates=2. */
const seed = (fixture: ReturnType<typeof makeFixture>) =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const member = yield* fixture.thread("member-1", "Voice cleanup prompt tuning");
    yield* s.assign({ threadId: member, workstream: w("voice", "Voice"), expectedRevision: 0 });
    yield* s.put(w("updates", "Updates"));
    return s;
  });

type Fixture = ReturnType<typeof makeFixture>;

const run = <A, E>(
  body: (fixture: Fixture) => Effect.Effect<A, E, Layer.Success<Fixture["base"]> | Scope.Scope>,
) => {
  const fixture = makeFixture();
  return Effect.scoped(body(fixture)).pipe(Effect.provide(fixture.base));
};

it.effect("assigns a clear match, marks it automatic, and stores no prompt text", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Tighten voice cleanup wording");
      const router = yield* route;
      const subscribed = yield* Deferred.make<void>();
      const updates = yield* s.changes.pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      f.model.next = () => Effect.succeed(reply(1));
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome.state, "assigned");
      const read = yield* s.readThread(target);
      assert.deepStrictEqual(read.assignment.workstreamId, "voice");
      assert.strictEqual(read.assignment.revision, 1);
      assert.deepStrictEqual(read.autoRoute?.state, "assigned");
      const snapshot = yield* s.snapshot();
      assert.deepStrictEqual(
        snapshot.autoAssignments?.map((a) => [a.threadId, a.workstreamId, a.revision]),
        [[target, "voice", 1]],
      );
      const [before, after] = yield* Fiber.join(updates);
      assert.strictEqual(after?.sequence, before!.sequence + 1);
      assert.deepStrictEqual(after?.autoAssignments, snapshot.autoAssignments);
      const routedAt = read.assignment.updatedAt;
      if (routedAt === null) throw new Error("Expected an assignment timestamp");
      const arrival = {
        threadId: target,
        workstreamId: "voice",
        revision: 1,
        routedAt,
      };
      assert.deepStrictEqual(after?.routedUnseen, [arrival]);
      const acknowledged = yield* s.acknowledgeRouted({
        arrivals: [{ threadId: target, workstreamId: "voice", revision: 1 }],
      });
      assert.strictEqual(acknowledged.acknowledgedCount, 1);
      const acknowledgedSnapshot = yield* s.snapshot();
      assert.deepStrictEqual(acknowledgedSnapshot.routedUnseen, []);
      assert.deepStrictEqual(acknowledgedSnapshot.autoAssignments, snapshot.autoAssignments);
      assert.deepStrictEqual((yield* s.readThread(target)).autoRoute, read.autoRoute);
      const stored = yield* rows;
      assert.strictEqual(stored.length, 1);
      assert.include(f.model.prompts[0]!, SECRET_PROMPT);
      assert.include(f.model.prompts[0]!, "Voice cleanup prompt tuning");
      assert.notInclude(JSON.stringify(stored), SECRET_PROMPT);
      assert.notInclude(JSON.stringify(stored), "Tighten voice");
      assert.deepStrictEqual(stored[0]?.requested_model, "fake-model");
      assert.deepStrictEqual(stored[0]?.origin, "queue_http");
    }),
  ),
);

it.effect("abstains without assigning when the model names a runner-up", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Something");
      const router = yield* route;
      f.model.next = () => Effect.succeed(reply(1, { runnerUp: 2 }));
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome, {
        state: "abstained",
        code: "ambiguous",
        confidence: "high",
        basis: "both",
        candidateCount: 2,
      });
      assert.strictEqual((yield* s.readThread(target)).assignment.revision, 0);
    }),
  ),
);

it.effect(
  "skips assigned, previously cleared, subagent and delegated threads without a model call",
  () =>
    run((f) =>
      Effect.gen(function* () {
        const s = yield* seed(f);
        const router = yield* route;
        const assigned = yield* f.thread("assigned", "A");
        yield* s.assign({
          threadId: assigned,
          workstream: w("voice", "Voice"),
          expectedRevision: 0,
        });
        const cleared = yield* f.thread("cleared", "B");
        yield* s.assign({
          threadId: cleared,
          workstream: w("voice", "Voice"),
          expectedRevision: 0,
        });
        yield* s.assign({ threadId: cleared, workstream: null, expectedRevision: 1 });
        const sub = yield* f.thread("sub", "C", {
          lineage: {
            parentThreadId: assigned,
            relationshipToParent: "subagent",
            rootThreadId: assigned,
          },
        });
        const delegated = yield* f.thread("delegated", "D", { delegated: true });
        const codes = [];
        for (const id of [assigned, cleared, sub, delegated]) {
          const result = yield* router.process(observation(id));
          codes.push(
            result.type === "decided" && result.outcome.state === "skipped" && result.outcome.code,
          );
        }
        assert.deepStrictEqual(codes, [
          "already_assigned",
          "previously_assigned",
          "not_main_thread",
          "not_main_thread",
        ]);
        assert.strictEqual(f.model.calls, 0);
        assert.strictEqual((yield* s.readThread(assigned)).assignment.revision, 1);
      }),
    ),
);

it.effect("cannot route a prompt to a group whose offline close the laptop accepted", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Release updates");
      const [group] = yield* s.readDefinitions(["updates"]);
      yield* s.designateFleet([
        { environmentId: EnvironmentId.make("offline-peer"), linkGeneration: "fixture-link" },
      ]);
      const close = yield* s.requestOperation({
        requestId: "close-updates",
        workstreamId: "updates",
        expected: group!,
        action: { kind: "edit", patch: { lifecycle: "completed" } },
      });
      assert.strictEqual(close.operation.status, "pending");
      assert.strictEqual(close.workstream?.lifecycle, "active");

      const router = yield* route;
      f.model.next = () => Effect.succeed(reply(2, { basis: "name" }));
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome, {
        state: "failed",
        code: "workstream_unavailable",
      });
      assert.strictEqual((yield* s.readThread(target)).assignment.workstreamId, null);
    }),
  ),
);

it.effect("a concurrent human assignment wins the compare-and-swap", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Race");
      const router = yield* route;
      f.model.next = () =>
        s
          .assign({ threadId: target, workstream: w("updates", "Updates"), expectedRevision: 0 })
          .pipe(Effect.orDie, Effect.as(reply(1)));
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome, {
        state: "skipped",
        code: "assignment_changed",
      });
      assert.strictEqual((yield* s.readThread(target)).assignment.workstreamId, "updates");
      assert.deepStrictEqual((yield* s.snapshot()).autoAssignments, []);
    }),
  ),
);

it.effect("a human choosing the same group keeps manual provenance", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Voice changes");
      const router = yield* route;
      f.model.next = () =>
        s
          .assign({ threadId: target, workstream: w("voice", "Voice"), expectedRevision: 0 })
          .pipe(Effect.orDie, Effect.as(reply(1)));
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome, {
        state: "skipped",
        code: "already_assigned",
      });
      assert.deepStrictEqual((yield* s.snapshot()).autoAssignments, []);
      assert.strictEqual((yield* s.readThread(target)).autoRoute?.workstreamId, null);
    }),
  ),
);

it.effect.each(["voice", "updates"] as const)(
  "an interactive move to %s supersedes the competing initial automatic assignment",
  (targetId) =>
    run((f) =>
      Effect.gen(function* () {
        const s = yield* seed(f);
        const threadId = yield* f.thread("target", "Voice changes");
        const router = yield* route;
        f.model.next = () => Effect.succeed(reply(1));
        yield* router.process(observation(threadId));
        assert.strictEqual((yield* s.snapshot()).autoAssignments?.[0]?.workstreamId, "voice");

        const input = {
          threadId,
          workstream: targetId === "voice" ? w("voice", "Voice") : w("updates", "Updates"),
          expectedRevision: 0,
        };
        const options = { supersedeInitialAutoAssignment: true };
        const applied = yield* s.assign(input, options);
        assert.strictEqual(applied.outcome, "applied");
        assert.strictEqual(applied.assignment.revision, 2);
        assert.strictEqual(applied.assignment.workstreamId, targetId);
        assert.deepStrictEqual((yield* s.snapshot()).autoAssignments, []);
        assert.strictEqual((yield* s.assign(input, options)).outcome, "already_satisfied");
        const conflict = yield* s
          .assign({ ...input, workstream: w("third", "Third") }, options)
          .pipe(Effect.flip);
        assert.strictEqual(conflict.code, "precondition_failed");
      }),
    ),
);

it.effect("an accepted HTTP compatibility dispatch reaches the durable routing worker", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Voice changes");
      const router = yield* route;
      f.model.next = () => Effect.succeed(reply(1));
      const bridge = yield* Queue.QueueCompatibility.pipe(
        Effect.provide(
          Queue.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(AutoRoute.WorkstreamAutoRoute, router),
                Layer.mock(Launch.ThreadLaunchService)({}),
                Layer.mock(Sink.EventSinkV2)({
                  supersededTerminalTrace: SupersededTerminalTrace.make(),
                }),
                Layer.mock(Outbox.EffectOutboxV2)({}),
                Layer.mock(Clones.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
                Layer.mock(Projects.ProjectService)({}),
                Layer.mock(DocumentText.DocumentText)({}),
              ),
            ),
          ),
        ),
      );
      const accepted = yield* bridge.dispatch(
        {
          type: "thread.turn.start",
          threadId: target,
          commandId: "queue-http-cmd",
          createdAt: now,
          runtimeMode: "auto",
          interactionMode: "default",
          message: {
            messageId: "queue-http-message",
            role: "user",
            text: SECRET_PROMPT,
            attachments: [],
          },
        },
        "http",
      );
      assert.deepStrictEqual(accepted, { sequence: 42 });
      yield* router.drain;
      assert.strictEqual(f.model.calls, 1);
      assert.strictEqual((yield* s.readThread(target)).autoRoute?.state, "assigned");
    }),
  ),
);

it.effect("model failures and bad replies leave the thread unassigned", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const router = yield* route;
      const cases: [FailCode, () => Effect.Effect<string, Model.WorkstreamClassifierModelError>][] =
        [
          [
            "model_unavailable",
            () =>
              Effect.fail(
                new Model.WorkstreamClassifierModelError({
                  category: "unavailable",
                }),
              ),
          ],
          [
            "model_timeout",
            () =>
              Effect.fail(
                new Model.WorkstreamClassifierModelError({
                  category: "timeout",
                }),
              ),
          ],
          ["invalid_output", () => Effect.succeed("not json")],
          ["invalid_choice", () => Effect.succeed(reply(7))],
        ];
      for (const [code, next] of cases) {
        const target = yield* f.thread(`t-${code}`, code);
        f.model.next = next;
        const result = yield* router.process(observation(target));
        assert.deepStrictEqual(result.type === "decided" && result.outcome.state, "failed");
        assert.deepStrictEqual(
          result.type === "decided" && "code" in result.outcome && result.outcome.code,
          code,
        );
        assert.strictEqual((yield* s.readThread(target)).assignment.revision, 0);
      }
    }),
  ),
);

it.effect("a duplicate dispatch is decided once; the switch off writes nothing", () =>
  run((f) =>
    Effect.gen(function* () {
      yield* seed(f);
      const target = yield* f.thread("target", "Dup");
      const router = yield* route;
      yield* router.observe(observation(target));
      yield* router.observe(observation(target));
      yield* router.drain;
      assert.strictEqual((yield* rows).length, 1);
      assert.strictEqual(f.model.calls, 1);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ workstreamAutoRouteEnabled: false });
      const off = yield* f.thread("off", "Off");
      assert.deepStrictEqual(yield* router.process(observation(off)), { type: "disabled" });
      assert.strictEqual((yield* rows).length, 1);
      assert.strictEqual(f.model.calls, 1);
    }),
  ),
);

it.effect("stops calling the model after three attempts on one thread", () =>
  run((f) =>
    Effect.gen(function* () {
      yield* seed(f);
      const target = yield* f.thread("target", "Unclear");
      const router = yield* route;
      for (const command of ["c1", "c2", "c3", "c4"])
        yield* router.process(observation(target, command));
      assert.strictEqual(f.model.calls, 3);
      const last = (yield* rows).at(-1);
      assert.deepStrictEqual([last?.state, last?.code], ["skipped", "attempt_limit"]);
    }),
  ),
);

it.effect("never offers Storage or excluded groups, so only they remain means no candidates", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* Personal.PersonalWorkstreams;
      yield* s.put(w("storage", "Storage"));
      yield* s.put(w("excluded", "Voice work"));
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ workstreamAutoRouteExcludedIds: ["excluded"] });
      const target = yield* f.thread("target", "Old conversation");
      const router = yield* route;
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome, {
        state: "abstained",
        code: "no_candidates",
      });
      assert.strictEqual(f.model.calls, 0);
      yield* s.put(w("voice", "Voice"));
      const other = yield* f.thread("other", "New");
      yield* router.process(observation(other));
      assert.notInclude(f.model.prompts[0]!, "Storage");
      assert.notInclude(f.model.prompts[0]!, "Voice work");
    }),
  ),
);

it.effect("routes profiled and unprofiled threads only among Workstreams in their own scope", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      yield* s.put(w("triage", "Triage"));
      const profiles = yield* SidebarProfiles.SidebarProfiles;
      const target = yield* f.thread("profile-target", "Profile target");
      const loose = yield* f.thread("loose-target", "Triage incoming reports");
      yield* profiles.put({
        profiles: ["work", "home"].map((id) => ({
          id,
          name: id,
          color: null,
          orderKey: "n",
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          rev: 1,
          origin: "fixture",
        })),
        memberships: [
          {
            kind: "thread",
            id: target,
            profileId: "work",
            updatedAt: now,
            rev: 1,
            origin: "fixture",
          },
          {
            kind: "workstream",
            id: "voice",
            profileId: "work",
            updatedAt: now,
            rev: 1,
            origin: "fixture",
          },
          {
            kind: "workstream",
            id: "updates",
            profileId: "home",
            updatedAt: now,
            rev: 1,
            origin: "fixture",
          },
        ],
      });
      const router = yield* route;
      f.model.next = () => Effect.succeed(reply(1));

      yield* router.process(observation(target));
      assert.notInclude(f.model.prompts[0]!, "Updates");
      assert.notInclude(f.model.prompts[0]!, "Triage");
      assert.equal((yield* s.readThread(target)).assignment.workstreamId, "voice");

      f.model.next = () => Effect.succeed(reply(1, { basis: "name" }));
      yield* router.process(observation(loose));
      assert.notInclude(f.model.prompts[1]!, "Voice");
      assert.notInclude(f.model.prompts[1]!, "Updates");
      assert.equal((yield* s.readThread(loose)).assignment.workstreamId, "triage");
    }),
  ),
);

it.effect("discards the classifier's choice if the Workstream moves to another profile", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const profiles = yield* SidebarProfiles.SidebarProfiles;
      const target = yield* f.thread("moving-workstream", "Moving Workstream");
      yield* profiles.put({
        profiles: [
          {
            id: "work",
            name: "Work",
            color: null,
            orderKey: "n",
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            rev: 1,
            origin: "fixture",
          },
        ],
        memberships: [],
      });
      f.model.next = () =>
        profiles
          .put({
            profiles: [],
            memberships: [
              {
                kind: "workstream",
                id: "voice",
                profileId: "work",
                updatedAt: now,
                rev: 1,
                origin: "fixture",
              },
            ],
          })
          .pipe(Effect.orDie, Effect.as(reply(1)));

      const router = yield* route;
      const result = yield* router.process(observation(target));
      assert.equal(result.type === "decided" && result.outcome.state, "skipped");
      assert.deepEqual((yield* s.readThread(target)).assignment, {
        threadId: target,
        workstreamId: null,
        revision: 0,
        updatedAt: null,
      });
    }),
  ),
);

it.effect("recovery fails interrupted rows and preserves a matching manual assignment", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const sql = yield* SqlClient.SqlClient;
      const pending = yield* f.thread("pending", "P");
      const landed = yield* f.thread("landed", "L");
      const lost = yield* f.thread("lost", "X");
      yield* s.assign({ threadId: landed, workstream: w("voice", "Voice"), expectedRevision: 0 });
      const insert = (threadId: string, state: string, workstream: string | null) =>
        sql`INSERT INTO jones_workstream_auto_route_decisions(thread_id, command_id, message_id,
          origin, state, workstream_id, assignment_revision, created_at)
          VALUES(${threadId}, 'c', 'm', 'queue_http', ${state}, ${workstream},
            ${workstream === null ? null : 1}, ${now})`;
      yield* insert(pending, "pending", null);
      yield* insert(landed, "assigning", "voice");
      yield* insert(lost, "assigning", "voice");
      assert.deepStrictEqual((yield* s.snapshot()).autoAssignments, []);
      yield* route;
      const states = (yield* rows).map((r) => [r.thread_id, r.state, r.code]);
      assert.deepStrictEqual(states, [
        [pending, "failed", "interrupted"],
        [landed, "failed", "interrupted"],
        [lost, "failed", "interrupted"],
      ]);
      assert.strictEqual(f.model.calls, 0);
      assert.strictEqual((yield* s.readThread(landed)).assignment.workstreamId, "voice");
      assert.deepStrictEqual((yield* s.snapshot()).autoAssignments, []);
    }),
  ),
);

it.effect("an owner correction drops the marker and informs the next decision", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Corrected thread title");
      const router = yield* route;
      f.model.next = () => Effect.succeed(reply(1));
      yield* router.process(observation(target));
      yield* s.assign({
        threadId: target,
        workstream: w("updates", "Updates"),
        expectedRevision: 1,
      });
      assert.deepStrictEqual((yield* s.snapshot()).autoAssignments, []);
      const next = yield* f.thread("next", "Next");
      f.model.next = () => Effect.succeed(reply(null, { basis: "none", confidence: "low" }));
      yield* router.process(observation(next));
      const prompt = f.model.prompts[1]!;
      const data = JSON.parse(prompt.slice(prompt.indexOf("Data:\n") + 6));
      assert.deepStrictEqual(data.ownerCorrections, [
        {
          thread: "Corrected thread title",
          assignedAutomaticallyTo: "Voice",
          ownerChose: "Updates",
        },
      ]);
    }),
  ),
);

it.effect("a group deleted during classification is not assigned", () =>
  run((f) =>
    Effect.gen(function* () {
      const s = yield* seed(f);
      const target = yield* f.thread("target", "Deleted");
      const router = yield* route;
      f.model.next = () =>
        // oxlint-disable-next-line effecttsgo/redundant-or-die -- legacy Jones generator dies per step
        Effect.gen(function* () {
          const [voice] = yield* s.readDefinitions(["voice"]).pipe(Effect.orDie);
          yield* s
            .put(P.deletePersonalWorkstream(voice!, "2026-01-02T00:00:00.000Z", "fixture"))
            .pipe(Effect.orDie);
          return reply(1);
        });
      const result = yield* router.process(observation(target));
      assert.deepStrictEqual(result.type === "decided" && result.outcome, {
        state: "failed",
        code: "workstream_unavailable",
      });
      assert.strictEqual((yield* s.readThread(target)).assignment.workstreamId, null);
    }),
  ),
);
