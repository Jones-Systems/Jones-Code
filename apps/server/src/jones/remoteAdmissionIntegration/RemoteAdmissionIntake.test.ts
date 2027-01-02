/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Reproduces the released idempotency key for synthetic legacy rows.
import * as NodeCrypto from "node:crypto";
import {
  syntheticReceiverAuth,
  syntheticReceiverLayers,
  awaitDispatched,
} from "./receiver.testkit.ts";
import { expect, it } from "@effect/vitest";
import { AuthAdministrativeScopes, type AuthClientSession } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  publicRemoteAdmission,
  type LinkedRequestContext,
  type RemoteAdmissionEnvelope,
  type RemoteAdmissionRecord,
} from "@t3tools/contracts/jones/remoteAdmission";
import { RemoteAdmissionSnapshot } from "@t3tools/contracts/jones/remoteAdmissionHttp";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceipts from "../../orchestration-v2/CommandReceiptStore.ts";
import migrateCommandReceipts from "../../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import migrateCore from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import migrateIntegration from "../persistence/Migrations/118_JonesRemoteAdmissionIntegration.ts";
import migrateResults from "../persistence/Migrations/133_JonesThreadResultDependencies.ts";
import migrateAnswerRecovery from "../persistence/Migrations/222_JonesAnswerRecovery.ts";
import migrateQuestionAnswers from "../persistence/Migrations/178_JonesRemoteAdmissionQuestionAnswers.ts";
import * as Admission from "../remoteAdmission/RemoteAdmission.ts";
import { interruptedSql } from "../liveness/interruptedSql.testkit.ts";
import * as Intake from "./RemoteAdmissionIntake.ts";
import { isRemoteAdmissionOwner } from "./owner.ts";
import { screensRemoteOperation } from "./operations.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { IncomingLinkedRequestContext } from "../peerTransport/LinkedRequestContext.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { resolveTarget } from "./target.ts";
import migrateLaunchFences from "../persistence/Migrations/172_JonesDelegatedLaunchFences.ts";
import {
  delegatedPeerOrigin,
  makeDelegatedLaunchFences,
} from "../remoteDelegation/LaunchFences.ts";
import { recoveryNamespaceIdentities } from "./LaunchRecovery.ts";
import { claimTrackingLayer, ReceiverClaimTracker } from "./ClaimTracker.ts";
import {
  LinkedQuestionAnswerCommand,
  makeQuestionAnswerStore,
  questionAnswerCommandId,
} from "./QuestionAnswerCommand.ts";

const providers = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
  getInstance: (id) =>
    Effect.succeed(
      id === "claude"
        ? ({
            enabled: true,
            snapshot: {
              getSnapshot: Effect.succeed({
                enabled: true,
                supportsRemoteRequestEvaluation: true,
                models: [
                  {
                    slug: "synthetic",
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "reasoningEffort",
                          type: "select",
                          label: "Effort",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              }),
            },
          } as unknown as ProviderInstance)
        : undefined,
    ),
} as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]);

const invocation: McpInvocationScope = {
  environmentId: EnvironmentId.make("receiver"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  requestNamespace: "client:remote",
  thread: undefined,
  client: { sessionId: "remote", label: "Synthetic peer", access: "full-access", linked: true },
};
const owner: EnvironmentSessionPrincipalShape = {
  sessionId: AuthSessionId.make("owner"),
  subject: "desktop-bootstrap",
  method: "browser-session-cookie",
  scopes: new Set(AuthAdministrativeScopes),
};
const pass = { verdict: "pass", category: "none", reason: "Ordinary work" };
const hold = { verdict: "hold", category: "risky", reason: "Needs the receiving owner" };
const memory = Layer.effectDiscard(
  migrateCore.pipe(Effect.andThen(migrateIntegration), Effect.andThen(syntheticReceiverAuth)),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const sessions = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
  listSessions: () =>
    Effect.succeed([{ sessionId: AuthSessionId.make("remote") } as AuthClientSession]),
} as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);
// The same schema plus thread-result requests, which add the columns that tie an admission
// to a result request.
const memoryWithResultRequests = Layer.effectDiscard(
  migrateCore.pipe(
    Effect.andThen(migrateIntegration),
    Effect.andThen(migrateResults),
    Effect.andThen(syntheticReceiverAuth),
  ),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const receiverLayer = <E>(evaluate: Admission.RemoteAdmissionEvaluator<E>) =>
  Intake.layer.pipe(
    Layer.provide(providers),
    Layer.provideMerge(Admission.layerWithEvaluator(evaluate)),
    Layer.provide(sessions),
    Layer.provide(syntheticReceiverLayers),
  );
const fixture = <E>(
  evaluate: Admission.RemoteAdmissionEvaluator<E>,
  database: typeof memory = memory,
) => receiverLayer(evaluate).pipe(Layer.provideMerge(database));
const enable = (intake: Intake.RemoteAdmissionIntake["Service"]) =>
  intake.updatePolicy({
    expectedRevision: "initial",
    enabled: true,
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "synthetic" },
  });
const target = () => Effect.succeed({ project: "synthetic", model: "synthetic" });
const rejectUnboundWithdrawal = (
  intake: Intake.RemoteAdmissionIntake["Service"],
  record: RemoteAdmissionRecord,
) =>
  Effect.gen(function* () {
    const before = yield* bindings;
    const wrongClient = yield* intake.withdraw(record, "another-client").pipe(Effect.flip);
    expect(wrongClient.cause).toBeInstanceOf(Admission.RemoteAdmissionForbidden);
    const wrongBinding = yield* intake
      .withdraw({ ...record, bindingDigest: "0".repeat(64) }, "remote")
      .pipe(Effect.flip);
    expect(wrongBinding.cause).toBeInstanceOf(Admission.RemoteAdmissionBindingMismatch);
    expect(yield* bindings).toEqual(before);
  });
const input = {
  clientRequestId: "launch-key",
  projectId: "project",
  prompt: "Implement a synthetic change",
  runtimeMode: "full-access",
};

it.effect("read-only linked writes are refused at the MCP admission boundary", () => {
  let evaluations = 0;
  const fixtureLayer = fixture(() =>
    Effect.sync(() => {
      evaluations++;
      return hold;
    }),
  );
  const probe = {
    success: Schema.Struct({}),
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [McpInvocationContext, ThreadManagement.ThreadManagementService],
  };
  const toolkit = Toolkit.make(
    Tool.make("t3_thread_send", { ...probe, parameters: OrchestratorMcpThreadSendInput }),
    Tool.make("t3_environment_preferences_update", {
      ...probe,
      parameters: Schema.Struct({ newWorktreesStartFromOrigin: Schema.Boolean }),
    }),
  );
  const handlers = McpToolAccess.HandlersLayer.layer(
    McpToolAccess.toLayer(toolkit, {
      t3_thread_send: McpToolAccess.writesThreads(
        (input) => [input.threadId],
        () => Effect.die("A read-only send must not dispatch"),
      ),
      t3_environment_preferences_update: McpToolAccess.writesEnvironment(() =>
        Effect.die("A read-only preferences update must not dispatch"),
      ),
    }),
  ).pipe(
    Layer.provideMerge(fixtureLayer),
    Layer.provideMerge(Layer.mock(ThreadManagement.ThreadManagementService)({})),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
    ),
  );
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE auth_sessions SET scopes='["orchestration:read"]' WHERE session_id='remote'`;
    yield* enable(yield* Intake.RemoteAdmissionIntake);
    const tools = yield* toolkit;
    const send = { threadId: "destination", message: "Review" };
    const sends = yield* Effect.forEach([send, { ...send, awaitResult: true }], (params) =>
      tools
        .handle("t3_thread_send", params)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    );
    const preferences = yield* tools
      .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
      .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
    for (const { result } of [...sends, preferences]) {
      expect(result).toMatchObject({ code: "capability_denied" });
      expect(result).not.toHaveProperty("remoteAdmission");
    }
    expect(evaluations).toBe(0);
    expect(yield* sql`SELECT id FROM jones_remote_admissions`).toHaveLength(0);
  }).pipe(
    Effect.provide(handlers),
    Effect.provideService(McpInvocationContext, {
      ...invocation,
      client: { ...invocation.client!, access: "read-only" },
    }),
  );
});

it.effect(
  "enabled policy rejects unsupported instance/model without changing the saved selection",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const saved = yield* enable(intake);
      for (const modelSelection of [
        { instanceId: ProviderInstanceId.make("codex-cli"), model: "gpt-6.1-sol" },
        { instanceId: ProviderInstanceId.make("claude"), model: "missing-model" },
        {
          instanceId: ProviderInstanceId.make("claude"),
          model: "synthetic",
          options: [{ id: "reasoningEffort", value: "unsupported" }],
        },
      ]) {
        yield* intake
          .updatePolicy({ enabled: true, expectedRevision: saved.policy.revision, modelSelection })
          .pipe(Effect.flip);
        expect((yield* intake.snapshot()).policy).toEqual(saved.policy);
      }
      const selected = {
        ...saved.policy.modelSelection!,
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const updated = yield* intake.updatePolicy({
        enabled: true,
        expectedRevision: saved.policy.revision,
        modelSelection: selected,
      });
      expect(updated.policy.modelSelection).toEqual(selected);
      const disabled = yield* intake.updatePolicy({
        enabled: false,
        expectedRevision: updated.policy.revision,
        modelSelection: updated.policy.modelSelection,
      });
      expect(disabled.policy.modelSelection).toEqual(selected);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(pass)))),
);

it.effect(
  "attention counts only actionable held requests across every request lifecycle status",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const sql = yield* SqlClient.SqlClient;
      yield* enable(intake);
      intake.register("t3_thread_launch", () => Effect.die("held request cannot dispatch"), target);
      yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
      const record = (yield* intake.snapshot()).pending[0]!;
      for (const status of [
        "held",
        "evaluating",
        "passed",
        "approved",
        "denied",
        "cancelled",
        "dispatching",
        "dispatched",
      ]) {
        const commandId = ["dispatching", "dispatched"].includes(status)
          ? "synthetic-command"
          : null;
        yield* sql`UPDATE jones_remote_admissions SET status = ${status}, command_id = ${commandId} WHERE id = ${record.id}`;
        expect((yield* intake.attention()).count).toBe(status === "held" ? 1 : 0);
      }
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect(
  "evaluator failure stays held and actionable without dispatch or risk misclassification",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      intake.register(
        "t3_thread_launch",
        () => Effect.die("failed evaluation cannot dispatch"),
        target,
      );
      yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
      expect((yield* intake.snapshot()).pending[0]).toMatchObject({
        status: "held",
        category: "evaluation_unavailable",
      });
      expect((yield* intake.attention()).count).toBe(1);
    }).pipe(Effect.provide(fixture(() => Effect.fail("Synthetic evaluation failure")))),
);

it.effect.each(["browser-session-cookie", "bearer-access-token"] as const)(
  "held launch rejects agent approval, then %s owner dispatches original once",
  (method) =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const sql = yield* SqlClient.SqlClient;
      yield* enable(intake);
      const received: unknown[] = [];
      intake.register(
        "t3_thread_launch",
        (params, scope) =>
          Effect.sync(() => {
            received.push({ params, scope });
            return { threadId: "child", launchKey: "ordinary-result" };
          }),
        target,
      );
      const pending = yield* intake
        .invoke("t3_thread_launch", input, invocation)
        .pipe(Effect.result);
      expect(pending._tag).toBe("Failure");
      if (pending._tag === "Failure") expect(pending.failure.code).toBe("remote_admission_pending");
      expect(received).toHaveLength(0);
      const record = (yield* intake.snapshot()).pending[0]!;
      expect(record.status).toBe("held");
      const decision = {
        id: record.id,
        bindingDigest: record.bindingDigest,
        decision: "approve" as const,
      };
      const forbidden = yield* intake
        .decide(decision, { ...owner, subject: "mcp-client", method: "bearer-access-token" })
        .pipe(Effect.result);
      expect(forbidden._tag).toBe("Failure");
      expect(received).toHaveLength(0);
      const committed = yield* intake.decide(decision, { ...owner, method });
      expect(committed.status).toBe("approved");
      const completed = yield* awaitDispatched(committed.id);
      expect(completed.status).toBe("dispatched");
      yield* rejectUnboundWithdrawal(intake, completed);
      const beforeWithdrawal = yield* bindings;
      expect(yield* intake.withdraw(completed, "remote")).toEqual(publicRemoteAdmission(completed));
      expect(yield* intake.withdraw(completed, "remote")).toEqual(publicRemoteAdmission(completed));
      expect(yield* bindings).toEqual(beforeWithdrawal);
      yield* intake.decide(decision, { ...owner, method });
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({ params: input, scope: { ...invocation, issuedAt: 0 } });
      expect(
        yield* intake.invoke("t3_thread_launch", input, { ...invocation, issuedAt: 999 }),
      ).toEqual({ threadId: "child", launchKey: "ordinary-result" });
      expect(received).toHaveLength(1);
      expect(yield* sql`SELECT admission_id FROM jones_remote_admission_results`).toHaveLength(1);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect(
  "default off goes directly to ordinary dispatch without evaluator; enabled pass preserves modes",
  () => {
    let evaluated = 0;
    return Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      let calls = 0;
      intake.register(
        "t3_thread_send",
        (params) =>
          Effect.sync(() => {
            calls++;
            return params;
          }),
        target,
      );
      expect(yield* intake.invoke("t3_thread_send", input, invocation)).toEqual(input);
      expect(evaluated).toBe(0);
      yield* enable(intake);
      const next = { ...input, clientRequestId: "second" };
      expect(yield* intake.invoke("t3_thread_send", next, invocation)).toEqual(next);
      expect(evaluated).toBe(1);
      expect(calls).toBe(2);
    }).pipe(
      Effect.provide(
        fixture(() =>
          Effect.sync(() => {
            evaluated++;
            return pass;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "changed bytes or policy cannot reuse approval; denial and sender cancellation never dispatch",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const config = yield* enable(intake);
      let calls = 0;
      intake.register(
        "t3_thread_launch",
        () =>
          Effect.sync(() => {
            calls++;
            return {};
          }),
        target,
      );
      yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
      const record = (yield* intake.snapshot()).pending[0]!;
      const changed = yield* intake
        .invoke("t3_thread_launch", { ...input, prompt: "Changed" }, invocation)
        .pipe(Effect.asVoid, Effect.flip);
      expect(changed.code).toBe("request_conflict");
      yield* intake.updatePolicy({
        expectedRevision: config.policy.revision,
        enabled: true,
        modelSelection: config.policy.modelSelection,
      });
      expect(
        (yield* intake
          .decide(
            { id: record.id, bindingDigest: record.bindingDigest, decision: "approve" },
            owner,
          )
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      const declined = yield* intake.decide(
        { id: record.id, bindingDigest: record.bindingDigest, decision: "deny" },
        owner,
      );
      yield* rejectUnboundWithdrawal(intake, declined);
      const beforeDenialWithdrawal = yield* bindings;
      expect(yield* intake.withdraw(declined, "remote")).toEqual(publicRemoteAdmission(declined));
      expect(yield* bindings).toEqual(beforeDenialWithdrawal);
      const denied = yield* intake
        .invoke("t3_thread_launch", input, invocation)
        .pipe(Effect.result);
      if (denied._tag === "Failure") expect(denied.failure.code).toBe("remote_admission_denied");
      else expect.fail("denial must not pass");
      yield* intake
        .invoke("t3_thread_launch", { ...input, clientRequestId: "cancel-me" }, invocation)
        .pipe(Effect.ignore);
      const cancel = (yield* intake.snapshot()).pending[0]!;
      yield* rejectUnboundWithdrawal(intake, cancel);
      const beforeCancellation = yield* bindings;
      expect((yield* intake.withdraw(cancel, "remote")).status).toBe("cancelled");
      expect((yield* intake.withdraw(cancel, "remote")).status).toBe("cancelled");
      expect(yield* bindings).toEqual(beforeCancellation);
      const cancelled = yield* intake
        .invoke("t3_thread_launch", { ...input, clientRequestId: "cancel-me" }, invocation)
        .pipe(Effect.asVoid, Effect.flip);
      expect(cancelled.code).toBe("remote_admission_denied");
      expect(cancelled.remoteAdmission?.status).toBe("cancelled");
      expect(calls).toBe(0);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect(
  "cancellation racing owner approval reports the claimed dispatch and recovers its result once",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const admissions = yield* Admission.RemoteAdmission;
      const sql = yield* SqlClient.SqlClient;
      yield* enable(intake);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const receipt = { threadId: "original-child", launchKey: "original-launch" };
      let calls = 0;
      intake.register(
        "t3_thread_launch",
        () =>
          Effect.gen(function* () {
            calls++;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return receipt;
          }),
        target,
      );
      yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
      const held = (yield* intake.snapshot()).pending[0]!;
      const before = yield* bindings;
      const [completed, withdrawal] = yield* Effect.all(
        [
          intake.decide({ ...held, decision: "approve" }, owner).pipe(
            Effect.tap((committed) => Effect.sync(() => expect(committed.status).toBe("approved"))),
            Effect.flatMap((committed) => awaitDispatched(committed.id)),
          ),
          Effect.gen(function* () {
            yield* Deferred.await(entered);
            const claimed = (yield* admissions.get(held.id))!;
            expect(claimed.status).toBe("dispatching");
            yield* rejectUnboundWithdrawal(intake, claimed);
            const status = yield* intake.withdraw(held, "remote");
            expect(status).toEqual(publicRemoteAdmission(claimed));
            expect(
              yield* sql`SELECT admission_id FROM jones_remote_admission_results`,
            ).toHaveLength(0);
            expect(yield* bindings).toEqual(before);
            return status;
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
        ],
        { concurrency: "unbounded" },
      );
      expect(withdrawal.status).toBe("dispatching");
      expect(completed.status).toBe("dispatched");
      expect(yield* intake.withdraw(held, "remote")).toEqual(publicRemoteAdmission(completed));
      expect(yield* intake.invoke("t3_thread_launch", input, invocation)).toEqual(receipt);
      yield* intake.resumeApproved();
      expect(calls).toBe(1);
      expect(yield* bindings).toEqual(before);
      expect(yield* sql`SELECT admission_id FROM jones_remote_admission_results`).toHaveLength(1);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("launch closure during intake prevents a late approval request", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    const sql = yield* SqlClient.SqlClient;
    yield* migrateLaunchFences;
    yield* enable(intake);
    const resolving = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    intake.register(
      "t3_thread_launch",
      () => Effect.die("closed launch cannot dispatch"),
      () =>
        Deferred.succeed(resolving, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.andThen(target()),
        ),
    );
    const scope = originInvocation();
    const origin = delegatedPeerOrigin(scope)!;
    const pending = yield* intake
      .invoke(
        "t3_thread_launch",
        {
          ...input,
          delegatedFrom: { environmentId: origin.environmentId, threadId: origin.threadId },
        },
        scope,
      )
      .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
    yield* Deferred.await(resolving);
    const fences = makeDelegatedLaunchFences(sql);
    const ids = Object.values(
      recoveryNamespaceIdentities(scope.requestNamespace, input.clientRequestId),
    );
    yield* sql.withTransaction(
      Effect.forEach(ids, (id) =>
        fences.close(CommandId.make(id), origin, ProjectId.make(input.projectId)),
      ),
    );
    yield* Deferred.succeed(resume, undefined);
    expect((yield* Fiber.join(pending)).code).toBe("request_conflict");
    expect((yield* intake.attention()).count).toBe(0);
    expect(yield* sql`SELECT id FROM jones_remote_admissions`).toHaveLength(0);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("withdrawal after approval but before dispatch cancels the original request", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    const admissions = yield* Admission.RemoteAdmission;
    yield* enable(intake);
    let calls = 0;
    intake.register("t3_thread_launch", () => Effect.sync(() => calls++), target);
    yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
    const held = (yield* intake.snapshot()).pending[0]!;
    const approved = yield* admissions.resolve({
      ...held,
      decision: "approve",
      principal: { kind: "human-owner", subject: "owner" },
    });
    expect(approved.status).toBe("approved");
    yield* rejectUnboundWithdrawal(intake, approved);
    const before = yield* bindings;
    expect((yield* intake.withdraw(held, "remote")).status).toBe("cancelled");
    yield* intake.resumeApproved();
    const failure = yield* intake
      .invoke("t3_thread_launch", input, invocation)
      .pipe(Effect.asVoid, Effect.flip);
    expect(failure.code).toBe("remote_admission_denied");
    expect(failure.remoteAdmission?.status).toBe("cancelled");
    expect(yield* bindings).toEqual(before);
    expect(calls).toBe(0);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("withdrawal preserves not-found and storage failures", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    const sql = yield* SqlClient.SqlClient;
    const bound = { id: "missing-admission", bindingDigest: "0".repeat(64) };
    const missing = yield* intake.withdraw(bound, "remote").pipe(Effect.flip);
    expect(missing.cause).toBeInstanceOf(Admission.RemoteAdmissionNotFound);
    yield* sql`DROP TABLE jones_remote_admissions`;
    const unavailable = yield* intake.withdraw(bound, "remote").pipe(Effect.flip);
    expect(unavailable.cause).toBeInstanceOf(Admission.RemoteAdmissionPersistenceError);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("restart resumes approved work with stored scope exactly once", () =>
  Effect.gen(function* () {
    const admissions = yield* Admission.RemoteAdmission;
    const firstLayer = Intake.layer.pipe(
      Layer.provide(sessions),
      Layer.provide(syntheticReceiverLayers),
      Layer.provide(providers),
    );
    const id = yield* Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      intake.register("t3_thread_launch", () => Effect.succeed({}), target);
      yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
      const record = (yield* intake.snapshot()).pending[0]!;
      yield* admissions.resolve({
        id: record.id,
        bindingDigest: record.bindingDigest,
        decision: "approve",
        principal: { kind: "human-owner", subject: "owner" },
      });
      return record.id;
    }).pipe(Effect.provide(firstLayer));
    let calls = 0;
    yield* Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      intake.register(
        "t3_thread_launch",
        () =>
          Effect.sync(() => {
            calls++;
            return { threadId: "child" };
          }),
        target,
      );
      yield* intake.resumeApproved();
      yield* intake.resumeApproved();
      yield* awaitDispatched(id);
      expect((yield* admissions.get(id))?.status).toBe("dispatched");
      expect(calls).toBe(1);
    }).pipe(
      Effect.provide(
        Intake.layer.pipe(
          Layer.provide(sessions),
          Layer.provide(syntheticReceiverLayers),
          Layer.provide(providers),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Admission.layerWithEvaluator(() => Effect.succeed(hold)).pipe(Layer.provideMerge(memory)),
    ),
  ),
);

it("owner classification accepts administrative browser pairing and desktop bearer while rejecting non-owners", () => {
  expect(isRemoteAdmissionOwner(owner)).toBe(true);
  expect(isRemoteAdmissionOwner({ ...owner, subject: "one-time-token" })).toBe(true);
  expect(isRemoteAdmissionOwner({ ...owner, subject: "reusable-dev-token-child" })).toBe(true);
  expect(isRemoteAdmissionOwner({ ...owner, subject: "mcp-client" })).toBe(false);
  expect(isRemoteAdmissionOwner({ ...owner, method: "bearer-access-token" })).toBe(true);
  expect(
    isRemoteAdmissionOwner({ ...owner, subject: "agent", method: "bearer-access-token" }),
  ).toBe(false);
  expect(isRemoteAdmissionOwner({ ...owner, method: "dpop-access-token" })).toBe(false);
  expect(isRemoteAdmissionOwner({ ...owner, scopes: new Set() })).toBe(false);
});

it("all remote task and queue mutation surfaces are screened while cancellation passes", () => {
  for (const [operation, params] of [
    ["t3_thread_launch", {}],
    ["t3_thread_send", {}],
    ["delegate_task", {}],
    ["create_threads", {}],
    ["t3_queue", { action: "edit" }],
    ["t3_queue", { action: "reorder" }],
    ["t3_queue", { action: "promote_to_steer" }],
    ["t3_pending_request", { action: "respond" }],
    ["run_scheduled_task_now", {}],
  ] as const)
    expect(
      screensRemoteOperation(operation, params),
      `${operation} ${JSON.stringify(params)}`,
    ).toBe(true);
  for (const [operation, params] of [
    ["task_cancel", {}],
    ["t3_queue", { action: "cancel" }],
    ["t3_thread_interrupt", {}],
    ["t3_remote_admission_cancel", {}],
  ] as const)
    expect(
      screensRemoteOperation(operation, params),
      `${operation} ${JSON.stringify(params)}`,
    ).toBe(false);
});

it("action tools screen each call by its action, so reads and the configuration read pass", () => {
  for (const [operation, params, screened] of [
    ["t3_queue", { action: "list" }, false],
    ["t3_queue", { action: "read" }, false],
    ["t3_pending_request", { action: "list" }, false],
    ["t3_pending_request", { action: "read" }, false],
    ["t3_thread_configure", {}, false],
    ["t3_thread_configure", { modelSelection: { instanceId: "codex", model: "gpt-5" } }, true],
    ["t3_thread_transfer", { action: "status" }, false],
    ["t3_thread_transfer", { action: "fork" }, true],
    ["t3_thread_transfer", { action: "merge_back" }, true],
  ] as const)
    expect(
      screensRemoteOperation(operation, params),
      `${operation} ${JSON.stringify(params)}`,
    ).toBe(screened);
});

it.effect(
  "unkeyed identical sends are separate requests and disabled receivers write no admission rows",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const sql = yield* SqlClient.SqlClient;
      let calls = 0;
      intake.register(
        "t3_thread_send",
        () =>
          Effect.sync(() => {
            calls++;
            return { sequence: calls };
          }),
        target,
      );
      const unkeyed = { threadId: "thread", message: "Continue" };
      yield* intake.invoke("t3_thread_send", unkeyed, invocation);
      yield* intake.invoke("t3_thread_send", unkeyed, invocation);
      expect(yield* sql`SELECT id FROM jones_remote_admissions`).toHaveLength(0);
      yield* enable(intake);
      yield* intake.invoke("t3_thread_send", unkeyed, invocation);
      yield* intake.invoke("t3_thread_send", unkeyed, invocation);
      expect(yield* sql`SELECT id FROM jones_remote_admissions`).toHaveLength(2);
      expect(calls).toBe(4);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(pass)))),
);

it.effect("an owner approval cannot dispatch a changed project, model, or queue snapshot", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    yield* enable(intake);
    let configuration = { workspace: "/synthetic/a", model: "first", queue: "reviewed bytes" };
    let calls = 0;
    intake.register(
      "t3_queue",
      () =>
        Effect.sync(() => {
          calls++;
          return {};
        }),
      () => Effect.succeed(configuration),
    );
    yield* intake.invoke("t3_queue", input, invocation).pipe(Effect.ignore);
    const record = (yield* intake.snapshot()).pending[0]!;
    configuration = { workspace: "/synthetic/b", model: "second", queue: "changed bytes" };
    expect(
      (yield* intake
        .decide({ id: record.id, bindingDigest: record.bindingDigest, decision: "approve" }, owner)
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(calls).toBe(0);
    yield* intake.resumeApproved();
    expect(calls).toBe(0);
    // It can never run as reviewed, so it leaves the owner's list and the sender is told why.
    expect((yield* intake.snapshot()).pending).toHaveLength(0);
    const refusal = yield* intake
      .invoke("t3_queue", input, invocation)
      .pipe(Effect.asVoid, Effect.flip);
    expect(refusal).toMatchObject({
      code: "remote_admission_denied",
      message: "The receiving target configuration changed. Submit a new request.",
      remoteAdmission: { id: record.id, status: "denied" },
    });
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect.each(["target configuration", "screening settings"] as const)(
  "a request refused because the %s changed during screening never runs later",
  (changed) => {
    const original = { project: "synthetic", model: "first" };
    let configuration = original;
    let duringScreening: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const admissions = yield* Admission.RemoteAdmission;
      const sql = yield* SqlClient.SqlClient;
      const { policy } = yield* enable(intake);
      let calls = 0;
      intake.register(
        "t3_thread_send",
        () =>
          Effect.sync(() => {
            calls++;
            return {};
          }),
        () => Effect.succeed(configuration),
      );
      duringScreening =
        changed === "target configuration"
          ? Effect.sync(() => {
              configuration = { ...original, model: "second" };
            })
          : intake
              .updatePolicy({
                expectedRevision: policy.revision,
                enabled: false,
                modelSelection: policy.modelSelection,
              })
              .pipe(Effect.orDie, Effect.asVoid);
      const params = { threadId: "destination", clientRequestId: "raced", message: "Synthetic" };
      const send = intake
        .invoke("t3_thread_send", params, invocation)
        .pipe(Effect.asVoid, Effect.flip);
      const refusal = yield* send;
      const [saved] = yield* sql<{ id: string }>`SELECT id FROM jones_remote_admissions`;

      // The sender asks again under a new key, so the first request must stay closed.
      configuration = original;
      yield* intake.resumeApproved();
      yield* TestClock.adjust("2 seconds");
      expect(calls).toBe(0);
      expect(refusal).toMatchObject({
        code: "remote_admission_denied",
        message: `The receiving ${changed} changed. Submit a new request.`,
      });
      expect(yield* send).toMatchObject({ message: refusal.message });
      expect(yield* admissions.get(saved!.id)).toMatchObject({
        status: "denied",
        category: "out_of_scope",
        reason: refusal.message,
      });
    }).pipe(Effect.provide(fixture(() => duringScreening.pipe(Effect.as(pass)))));
  },
);

it.effect.each([
  ["t3_thread_send", "disconnect"],
  ["t3_thread_send", "handler defect"],
  ["t3_thread_launch", "disconnect"],
  ["t3_thread_launch", "handler defect"],
] as const)(
  "a %s interrupted by a %s leaves a closed, unreplayed claim without a restart",
  ([operation, reason]) =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      const started = yield* Deferred.make<void>();
      const crash = yield* Deferred.make<void>();
      let calls = 0;
      intake.register(
        operation,
        () =>
          Effect.gen(function* () {
            calls++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(crash);
            return yield* Effect.die("synthetic dispatch defect");
          }),
        target,
      );
      const params = { threadId: "destination", clientRequestId: "lost", message: "Synthetic" };
      const send = intake.invoke(operation, params, invocation);
      const caller = yield* send.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const claim = (yield* intake.snapshot()).pending[0]!;
      expect(intake.isLiveClaim(claim.id)).toBe(true);
      if (reason === "disconnect") yield* Fiber.interrupt(caller);
      else yield* Deferred.succeed(crash, undefined);
      expect(Exit.isFailure(yield* Fiber.await(caller))).toBe(true);
      expect(intake.isLiveClaim(claim.id)).toBe(false);
      expect(yield* admissionState(claim.id)).toMatchObject({
        status: "dispatched",
        results: [{ ok: false, value: { code: "orchestration_error" } }],
      });
      expect((yield* send.pipe(Effect.asVoid, Effect.flip)).code).toBe("orchestration_error");
      expect(calls).toBe(1);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(pass)))),
);

it.effect("a live claim cannot be withdrawn or dispatched again", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    yield* enable(intake);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let calls = 0;
    intake.register(
      "t3_thread_launch",
      () =>
        Effect.sync(() => {
          calls++;
        }).pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(Effect.die("synthetic lost dispatch response")),
        ),
      target,
    );
    const caller = yield* intake
      .invoke("t3_thread_launch", input, invocation)
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const record = (yield* intake.snapshot()).pending[0]!;
    expect(record.status).toBe("dispatching");
    yield* rejectUnboundWithdrawal(intake, record);
    const before = yield* bindings;
    expect(yield* intake.withdraw(record, "remote")).toEqual(publicRemoteAdmission(record));
    expect(yield* intake.withdraw(record, "remote")).toEqual(publicRemoteAdmission(record));
    const unresolved = yield* intake
      .invoke("t3_thread_launch", input, invocation)
      .pipe(Effect.asVoid, Effect.flip);
    expect(unresolved.code).toBe("remote_admission_pending");
    expect(unresolved.remoteAdmission?.status).toBe("dispatching");
    yield* intake.resumeApproved();
    expect(yield* bindings).toEqual(before);
    expect((yield* intake.snapshot()).pending[0]).toEqual(record);
    yield* Deferred.succeed(finish, undefined);
    expect(Exit.isFailure(yield* Fiber.await(caller))).toBe(true);
    expect(calls).toBe(1);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(pass)))),
);

it.effect(
  "keyed completed retries reuse their receipt even after queue or target state advances",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      let configuration = "queued";
      let calls = 0;
      intake.register(
        "t3_queue",
        () =>
          Effect.sync(() => {
            calls++;
            configuration = "delivered";
            return { sequence: 7 };
          }),
        () => Effect.succeed({ configuration }),
      );
      expect(yield* intake.invoke("t3_queue", input, invocation)).toEqual({
        sequence: 7,
      });
      expect(yield* intake.invoke("t3_queue", input, invocation)).toEqual({
        sequence: 7,
      });
      expect(calls).toBe(1);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(pass)))),
);

const firstContext: LinkedRequestContext = {
  schemaVersion: "t3.linked-request-context/v1",
  sentAt: "2026-10-26T12:00:00.000Z",
  thread: { threadId: "sender-thread", title: "Draft" },
  project: { projectId: "sender-project", title: "Sender project" },
};
const originInvocation = (title: string | null = "Draft"): McpInvocationScope => ({
  ...invocation,
  client: {
    ...invocation.client!,
    remoteOrigin: {
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: "sender",
      linkSessionId: "remote",
      thread: { threadId: "sender-thread", ...(title === null ? {} : { title }) },
    },
  },
});
const withContext = (
  intake: Intake.RemoteAdmissionIntake["Service"],
  {
    scope = originInvocation(),
    context = firstContext,
    params = input,
    linkSessionId = "remote",
  }: {
    scope?: McpInvocationScope;
    context?: LinkedRequestContext | null;
    params?: Record<string, unknown>;
    linkSessionId?: string;
  } = {},
) =>
  intake
    .invoke("t3_thread_launch", params, scope)
    .pipe(
      Effect.provideService(
        IncomingLinkedRequestContext,
        context === null ? undefined : { context, linkSessionId },
      ),
    );
const bindings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    id: string;
    envelope_json: string;
    request_digest: string;
    binding_digest: string;
  }>`SELECT id, envelope_json, request_digest, binding_digest FROM jones_remote_admissions ORDER BY id`;
});
// Literal payload from the 907 intake shape: no advisory and no transient scope fields.
const legacyPayload = {
  invocation: {
    capabilities: ["orchestration"],
    client: {
      access: "full-access",
      label: "Synthetic peer",
      linked: true,
      remoteOrigin: {
        environmentId: "sender",
        linkSessionId: "remote",
        schemaVersion: "t3.linked-message-origin/v1",
        thread: { threadId: "sender-thread", title: "Draft" },
      },
      sessionId: "remote",
    },
    environmentId: "receiver",
    requestNamespace: "client:remote",
    thread: null,
  },
  params: {
    clientRequestId: "launch-key",
    projectId: "project",
    prompt: "Implement a synthetic change",
    runtimeMode: "full-access",
  },
  target: { model: "synthetic", project: "synthetic" },
};
const legacyKey = NodeCrypto.createHash("sha256")
  .update('{"key":"launch-key","namespace":"client:remote","operation":"t3_thread_launch"}')
  .digest("hex");
const legacyEnvelope = (
  policy: RemoteAdmissionEnvelope["receiverPolicy"],
  payload: RemoteAdmissionEnvelope["payload"] = legacyPayload,
): RemoteAdmissionEnvelope => ({
  identity: { clientId: "remote", linkId: "remote" },
  operation: "t3_thread_launch",
  payload,
  target: {
    projectId: "project",
    threadId: null,
    runtimeMode: "full-access",
    interactionMode: "default",
  },
  receiverPolicy: policy,
});
const decodeSnapshot = Schema.decodeUnknownSync(RemoteAdmissionSnapshot);

it.effect("B1-1: a 907 golden row keeps its bytes and both digests on a new-context retry", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    const admissions = yield* Admission.RemoteAdmission;
    const { policy } = yield* enable(intake);
    intake.register("t3_thread_launch", () => Effect.die("held"), target);
    const original = yield* admissions.request({
      idempotencyKey: legacyKey,
      envelope: legacyEnvelope(policy),
    });
    const before = yield* bindings;
    const retry = yield* withContext(intake, { scope: originInvocation("Final") }).pipe(
      Effect.asVoid,
      Effect.flip,
    );
    expect(retry.code).toBe("remote_admission_pending");
    expect(retry.remoteAdmission?.id).toBe(original.id);
    expect(yield* bindings).toEqual(before);
    const snapshot = decodeSnapshot(yield* intake.snapshot());
    expect(snapshot.pending[0]?.envelope.payload).toEqual(legacyPayload);
    expect(Object.hasOwn(snapshot.pending[0]!.envelope.payload as object, "advisory")).toBe(false);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect.each([null, "", "Draft"])(
  "B1-2/3: first title (%s), advisory and sender time survive held and approved retries",
  (title) => {
    let evaluations = 0;
    return Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      const scopes: McpInvocationScope[] = [];
      intake.register(
        "t3_thread_launch",
        (_params, scope) =>
          Effect.sync(() => {
            scopes.push(scope);
            return { threadId: "launched" };
          }),
        target,
      );
      const scope = originInvocation(title);
      const first = yield* withContext(intake, { scope }).pipe(Effect.asVoid, Effect.flip);
      expect(first.code).toBe("remote_admission_pending");
      const before = yield* bindings;
      const record = (yield* intake.snapshot()).pending[0]!;
      expect(record.envelope.payload).toMatchObject({
        advisory: {
          schemaVersion: "t3.remote-admission-advisory/v1",
          requestContext: firstContext,
        },
      });
      const retryOptions = {
        scope: originInvocation("Final"),
        context: {
          ...firstContext,
          sentAt: "2026-10-26T13:00:00.000Z",
          project: { projectId: "renamed" },
        },
      };
      const retry = yield* withContext(intake, retryOptions).pipe(Effect.asVoid, Effect.flip);
      expect(retry.code).toBe("remote_admission_pending");
      expect(retry.remoteAdmission?.id).toBe(record.id);
      const withoutContext = yield* withContext(intake, {
        scope: retryOptions.scope,
        context: null,
      }).pipe(Effect.asVoid, Effect.flip);
      expect(withoutContext.remoteAdmission?.id).toBe(record.id);
      expect(yield* bindings).toEqual(before);
      yield* intake.decide({ ...record, decision: "approve" }, owner);
      yield* awaitDispatched(record.id);
      expect(scopes).toEqual([{ ...scope, issuedAt: 0 }]);
      expect(yield* withContext(intake, retryOptions)).toEqual({ threadId: "launched" });
      expect(yield* bindings).toEqual(before);
      expect(scopes).toHaveLength(1);
      expect(evaluations).toBe(1);
    }).pipe(
      Effect.provide(
        fixture(() =>
          Effect.sync(() => {
            evaluations++;
            return hold;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "B1-4: changed body conflicts while display-only changes keep the original binding",
  () => {
    let evaluations = 0;
    let calls = 0;
    return Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      intake.register(
        "t3_thread_launch",
        () => Effect.sync(() => calls++).pipe(Effect.andThen(Effect.die("held"))),
        target,
      );
      yield* withContext(intake).pipe(Effect.asVoid, Effect.flip);
      const before = yield* bindings;
      expect(before).toHaveLength(1);
      const record = (yield* intake.snapshot()).pending[0]!;
      const changed = yield* withContext(intake, {
        params: { ...input, prompt: "Different requested work" },
      }).pipe(Effect.asVoid, Effect.flip);
      expect(changed.code).toBe("request_conflict");
      expect(changed.message).toBe(
        "The same request key was used with different content. The original request is unchanged; the changed request was not executed.",
      );
      const display = yield* withContext(intake, {
        context: { ...firstContext, sentAt: "2026-10-27T12:00:00.000Z" },
      }).pipe(Effect.asVoid, Effect.flip);
      expect(display.code).toBe("remote_admission_pending");
      expect(display.remoteAdmission?.id).toBe(before[0]!.id);
      expect(yield* bindings).toEqual(before);
      expect((yield* intake.snapshot()).pending).toEqual([record]);
      expect(evaluations).toBe(1);
      expect(calls).toBe(0);
    }).pipe(
      Effect.provide(
        fixture(() =>
          Effect.sync(() => {
            evaluations++;
            return hold;
          }),
        ),
      ),
    );
  },
);

const authorityChanges: ReadonlyArray<
  readonly [string, (scope: McpInvocationScope) => McpInvocationScope]
> = [
  [
    "origin environment",
    (scope) => ({
      ...scope,
      client: {
        ...scope.client!,
        remoteOrigin: { ...scope.client!.remoteOrigin!, environmentId: "other-sender" },
      },
    }),
  ],
  [
    "origin thread",
    (scope) => ({
      ...scope,
      client: {
        ...scope.client!,
        remoteOrigin: {
          ...scope.client!.remoteOrigin!,
          thread: { threadId: "other-thread", title: "Final" },
        },
      },
    }),
  ],
  [
    "origin link session",
    (scope) => ({
      ...scope,
      client: {
        ...scope.client!,
        remoteOrigin: { ...scope.client!.remoteOrigin!, linkSessionId: "other-link" },
      },
    }),
  ],
  ["capabilities", (scope) => ({ ...scope, capabilities: new Set(["orchestration", "worktree"]) })],
  ["access", (scope) => ({ ...scope, client: { ...scope.client!, access: "auto" } })],
  [
    "narrowedTo",
    (scope) => ({
      ...scope,
      client: {
        ...scope.client!,
        narrowedTo: { runtimeMode: "approval-required", interactionMode: "plan" },
      },
    }),
  ],
  ["label", (scope) => ({ ...scope, client: { ...scope.client!, label: "Another label" } })],
  ["linked", (scope) => ({ ...scope, client: { ...scope.client!, linked: false } })],
  [
    "receiver identity",
    (scope) => ({ ...scope, environmentId: EnvironmentId.make("other-receiver") }),
  ],
  [
    "local thread binding",
    (scope) => ({
      ...scope,
      thread: {
        threadId: ThreadId.make("local-thread"),
        providerSessionId: "provider-session",
        providerInstanceId: ProviderInstanceId.make("claude"),
      },
    }),
  ],
];
it.effect.each(authorityChanges)("B1-4b/c: changed %s still conflicts", ([, change]) => {
  let evaluations = 0;
  let calls = 0;
  return Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    yield* enable(intake);
    intake.register(
      "t3_thread_launch",
      () => Effect.sync(() => calls++).pipe(Effect.andThen(Effect.die("held"))),
      target,
    );
    yield* withContext(intake).pipe(Effect.asVoid, Effect.flip);
    const before = yield* bindings;
    expect(before).toHaveLength(1);
    const record = (yield* intake.snapshot()).pending[0]!;
    const error = yield* withContext(intake, { scope: change(originInvocation()) }).pipe(
      Effect.asVoid,
      Effect.flip,
    );
    expect(error.code).toBe("request_conflict");
    expect(yield* bindings).toEqual(before);
    expect((yield* intake.snapshot()).pending).toEqual([record]);
    expect(evaluations).toBe(1);
    expect(calls).toBe(0);
  }).pipe(
    Effect.provide(
      fixture(() =>
        Effect.sync(() => {
          evaluations++;
          return hold;
        }),
      ),
    ),
  );
});

it.effect.each([false, true])(
  "B1-5: simultaneous first writers pin display data once (body conflict: %s)",
  (bodyConflict) => {
    let evaluations = 0;
    let calls = 0;
    return Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      const release = yield* Deferred.make<void>();
      let arrivals = 0;
      intake.register(
        "t3_thread_launch",
        () => Effect.sync(() => calls++).pipe(Effect.andThen(Effect.die("held"))),
        () =>
          Effect.gen(function* () {
            arrivals++;
            if (arrivals === 2) yield* Deferred.succeed(release, undefined);
            yield* Deferred.await(release);
            return { project: "synthetic", model: "synthetic" };
          }),
      );
      const secondContext = { ...firstContext, sentAt: "2026-10-26T14:00:00.000Z" };
      const outcomes = yield* Effect.all(
        [
          withContext(intake).pipe(Effect.asVoid, Effect.flip),
          withContext(intake, {
            scope: originInvocation("Contender"),
            context: secondContext,
            params: bodyConflict ? { ...input, prompt: "Conflicting body" } : input,
          }).pipe(Effect.asVoid, Effect.flip),
        ],
        { concurrency: "unbounded" },
      );
      expect(arrivals).toBe(2); // Both completed the no-previous lookup before either insertion.
      expect(evaluations).toBe(1);
      expect(yield* bindings).toHaveLength(1);
      const record = (yield* intake.snapshot()).pending[0]!;
      if (bodyConflict) {
        expect(outcomes.map((outcome) => outcome.code).sort()).toEqual([
          "remote_admission_pending",
          "request_conflict",
        ]);
      } else {
        expect(outcomes.map((outcome) => outcome.code)).toEqual([
          "remote_admission_pending",
          "remote_admission_pending",
        ]);
        expect(outcomes.map((outcome) => outcome.remoteAdmission?.id)).toEqual([
          record.id,
          record.id,
        ]);
      }
      const payload = record.envelope.payload as {
        params: typeof input;
        advisory: { requestContext: LinkedRequestContext };
        invocation: { client: { remoteOrigin: { thread: { title: string } } } };
      };
      expect([firstContext.sentAt, secondContext.sentAt]).toContain(
        payload.advisory.requestContext.sentAt,
      );
      expect(payload.invocation.client.remoteOrigin.thread.title).toBe(
        payload.advisory.requestContext.sentAt === firstContext.sentAt ? "Draft" : "Contender",
      );
      const before = yield* bindings;
      const retry = yield* withContext(intake, {
        params: payload.params,
      }).pipe(Effect.asVoid, Effect.flip);
      expect(retry.code).toBe("remote_admission_pending");
      expect(yield* bindings).toEqual(before);
      expect((yield* intake.snapshot()).pending).toEqual([record]);
      expect(evaluations).toBe(1);
      expect(calls).toBe(0);
    }).pipe(
      Effect.provide(
        fixture(() =>
          Effect.sync(() => {
            evaluations++;
            return hold;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "B1-6: receiver project/thread renames leave the real target snapshot dispatchable",
  () => {
    let projectTitle = "Original receiver project";
    let threadTitle = "Original receiver thread";
    return Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      let calls = 0;
      intake.register(
        "t3_thread_send",
        () =>
          Effect.sync(() => {
            calls++;
            return { ok: true };
          }),
        (params, scope) =>
          resolveTarget(params, scope).pipe(
            Effect.mapError((cause) => new Intake.RemoteAdmissionIntakeError({ cause })),
          ),
      );
      // Renames concern an existing destination. A launch's access binding has
      // no destination yet, so passing threadId to a launch fails before intake.
      const held = yield* intake
        .invoke(
          "t3_thread_send",
          {
            clientRequestId: input.clientRequestId,
            projectId: input.projectId,
            threadId: "receiver-thread",
            message: input.prompt,
            runtimeMode: input.runtimeMode,
          },
          originInvocation(),
        )
        .pipe(
          Effect.provideService(IncomingLinkedRequestContext, {
            context: firstContext,
            linkSessionId: "remote",
          }),
          Effect.asVoid,
          Effect.flip,
        );
      expect(held.code).toBe("remote_admission_pending");
      expect(held.remoteAdmission?.status).toBe("held");
      const record = (yield* intake.snapshot()).pending.find(
        (candidate) => candidate.id === held.remoteAdmission?.id,
      )!;
      expect(record).toBeDefined();
      expect(record.envelope.operation).toBe("t3_thread_send");
      expect(record.envelope.target.threadId).toBe("receiver-thread");
      projectTitle = "Renamed receiver project";
      threadTitle = "Renamed receiver thread";
      const committed = yield* intake.decide({ ...record, decision: "approve" }, owner);
      expect(committed.status).toBe("approved");
      expect((yield* awaitDispatched(committed.id)).status).toBe("dispatched");
      expect(calls).toBe(1);
    }).pipe(
      Effect.provide(
        fixture(() => Effect.succeed(hold)).pipe(
          Layer.provideMerge(
            Layer.merge(
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.succeedSome({
                    title: projectTitle,
                    workspaceRoot: "/synthetic/project",
                    defaultModelSelection: null,
                    defaultThreadEnvMode: "local",
                    scripts: [],
                    deletedAt: null,
                  } as unknown as Project),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () =>
                  Effect.succeed({
                    id: "receiver-thread",
                    title: threadTitle,
                    projectId: "project",
                    modelSelection: { instanceId: "claude", model: "synthetic" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: "task",
                    worktreePath: "/synthetic/worktree",
                    deletedAt: null,
                  } as unknown as OrchestrationV2ThreadShell),
              }),
            ),
          ),
        ),
      ),
    );
  },
);

it.effect("B1-8: another session's context is ignored and dispatch scope stays identical", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    yield* enable(intake);
    const scopes: McpInvocationScope[] = [];
    intake.register(
      "t3_thread_launch",
      (_params, scope) =>
        Effect.sync(() => {
          scopes.push(scope);
          return { ok: true };
        }),
      target,
    );
    yield* withContext(intake, { linkSessionId: "other-session" }).pipe(Effect.asVoid, Effect.flip);
    const record = (yield* intake.snapshot()).pending[0]!;
    expect(Object.hasOwn(record.envelope.payload as object, "advisory")).toBe(false);
    const before = yield* bindings;
    const plain = yield* withContext(intake, { context: null }).pipe(Effect.asVoid, Effect.flip);
    expect(plain.remoteAdmission?.id).toBe(record.id);
    expect(yield* bindings).toEqual(before);
    yield* intake.decide({ ...record, decision: "approve" }, owner);
    yield* awaitDispatched(record.id);
    expect(scopes).toEqual([{ ...originInvocation(), issuedAt: 0 }]);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("B1-8: policy-off direct dispatch ignores advisory storage and preserves the scope", () =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    const scopes: McpInvocationScope[] = [];
    intake.register(
      "t3_thread_launch",
      (params, scope) =>
        Effect.sync(() => {
          scopes.push(scope);
          return params;
        }),
      () => Effect.die("Policy-off direct path must not resolve a target"),
    );
    expect(yield* withContext(intake)).toEqual(input);
    expect(scopes).toEqual([originInvocation()]);
    expect(yield* bindings).toHaveLength(0);
  }).pipe(Effect.provide(fixture(() => Effect.die("Policy off must not evaluate")))),
);

it.effect.each([null, { schemaVersion: "future/v2", futureKeys: { nested: [1, true, null] } }])(
  "B1-9: raw existing advisory JSON survives new retries (%s)",
  (advisory) =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      const admissions = yield* Admission.RemoteAdmission;
      const { policy } = yield* enable(intake);
      intake.register("t3_thread_launch", () => Effect.die("held"), target);
      const record = yield* admissions.request({
        idempotencyKey: legacyKey,
        envelope: legacyEnvelope(policy, { ...legacyPayload, advisory }),
      });
      const before = yield* bindings;
      const retry = yield* withContext(intake).pipe(Effect.asVoid, Effect.flip);
      expect(retry.remoteAdmission?.id).toBe(record.id);
      expect(yield* bindings).toEqual(before);
      expect((yield* intake.snapshot()).pending[0]?.envelope.payload).toEqual({
        ...legacyPayload,
        advisory,
      });
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("B1-10: operation, session and namespace still select independent admission keys", () => {
  let evaluations = 0;
  return Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO auth_sessions VALUES('another-session','mcp-client','bearer-access-token','["orchestration:operate"]',NULL,'2099-01-01T00:00:00.000Z')`;
    yield* enable(intake);
    intake.register("t3_thread_launch", () => Effect.die("held"), target);
    intake.register("t3_thread_send", () => Effect.die("held"), target);
    const scopes = [
      invocation,
      { ...invocation, requestNamespace: "another-namespace" },
      { ...invocation, client: { ...invocation.client!, sessionId: "another-session" } },
    ];
    const outcomes = [];
    // oxlint-disable-next-line effecttsgo/for-loop-push-to-for-each -- legacy Jones loop keeps its explicit accumulator
    for (const scope of scopes) {
      outcomes.push(
        yield* intake.invoke("t3_thread_launch", input, scope).pipe(Effect.asVoid, Effect.flip),
      );
    }
    outcomes.push(
      yield* intake.invoke("t3_thread_send", input, invocation).pipe(Effect.asVoid, Effect.flip),
    );
    expect(outcomes.map((outcome) => outcome.code)).toEqual(
      Array(4).fill("remote_admission_pending"),
    );
    expect(new Set(outcomes.map((outcome) => outcome.remoteAdmission?.id)).size).toBe(4);
    expect(yield* bindings).toHaveLength(4);
    expect(evaluations).toBe(4);
  }).pipe(
    Effect.provide(
      fixture(() =>
        Effect.sync(() => {
          evaluations++;
          return hold;
        }),
      ),
    ),
  );
});

// A claim an earlier process made and never closed: `dispatching`, with no live handler here.
const leaveDispatching = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE jones_remote_admissions SET status = 'dispatching', command_id = ${`admission:${id}`} WHERE id = ${id}`;
  });
const admissionState = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      status: string;
    }>`SELECT status FROM jones_remote_admissions WHERE id = ${id}`;
    const results = yield* sql<{
      result_json: string;
    }>`SELECT result_json FROM jones_remote_admission_results WHERE admission_id = ${id}`;
    return {
      status: row?.status,
      results: results.map((result) => JSON.parse(result.result_json)),
    };
  });
const heldLaunch = (calls: { count: number }) =>
  Effect.gen(function* () {
    const intake = yield* Intake.RemoteAdmissionIntake;
    yield* enable(intake);
    intake.register(
      "t3_thread_launch",
      () =>
        Effect.sync(() => {
          calls.count++;
        }),
      target,
    );
    yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
    const record = (yield* intake.snapshot()).pending[0]!;
    yield* leaveDispatching(record.id);
    return { intake, record };
  });

it.effect(
  "startup closes a claim an earlier process left dispatching without running its handler",
  () =>
    Effect.gen(function* () {
      const calls = { count: 0 };
      const { intake, record } = yield* heldLaunch(calls);
      expect((yield* admissionState(record.id)).status).toBe("dispatching");
      yield* intake.resumeApproved();
      const closed = yield* admissionState(record.id);
      expect(closed.status).toBe("dispatched");
      expect(closed.results).toHaveLength(1);
      expect(closed.results[0].ok).toBe(false);
      expect(closed.results[0].value.code).toBe("orchestration_error");
      expect(closed.results[0].launchResult).toMatchObject({
        outcome: "unknown",
        threadId: null,
        stages: { creation: "unknown", availability: "unknown" },
      });
      // The sender now gets a terminal answer, not a pending claim, and the work is not rerun.
      const retried = yield* intake
        .invoke("t3_thread_launch", input, invocation)
        .pipe(Effect.asVoid, Effect.flip);
      expect(retried.code).toBe("orchestration_error");
      expect(retried.message).toContain("may or may not have taken effect");
      expect(retried.remoteAdmission).toBeUndefined();
      expect(calls.count).toBe(0);
      // Recovery is idempotent.
      yield* intake.resumeApproved();
      expect(yield* admissionState(record.id)).toEqual(closed);
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("a sender retry closes a claim left dispatching by an earlier process", () =>
  Effect.gen(function* () {
    const calls = { count: 0 };
    const { intake, record } = yield* heldLaunch(calls);
    const first = yield* intake
      .invoke("t3_thread_launch", input, invocation)
      .pipe(Effect.asVoid, Effect.flip);
    expect(first.code).toBe("orchestration_error");
    expect((yield* admissionState(record.id)).status).toBe("dispatched");
    // The recorded failure is the answer to every later retry of the same key.
    const second = yield* intake
      .invoke("t3_thread_launch", input, invocation)
      .pipe(Effect.asVoid, Effect.flip);
    expect(second).toEqual(first);
    expect((yield* admissionState(record.id)).results).toHaveLength(1);
    expect(calls.count).toBe(0);
    // A withdrawal now reports the closed request rather than a claim in progress.
    expect((yield* intake.withdraw(record, "remote")).status).toBe("dispatched");
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("startup keeps a result that was recorded before the claim was closed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const calls = { count: 0 };
    const { intake, record } = yield* heldLaunch(calls);
    const receipt = { threadId: "original-child", launchKey: "original-launch" };
    yield* sql`INSERT INTO jones_remote_admission_results (admission_id, result_json) VALUES (${record.id}, ${JSON.stringify({ ok: true, value: receipt })})`;
    yield* intake.resumeApproved();
    const closed = yield* admissionState(record.id);
    expect(closed.status).toBe("dispatched");
    expect(closed.results).toEqual([{ ok: true, value: receipt }]);
    expect(yield* intake.invoke("t3_thread_launch", input, invocation)).toEqual(receipt);
    expect(calls.count).toBe(0);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("a stored result that does not match its schema fails the retry instead of casting", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const calls = { count: 0 };
    const { intake, record } = yield* heldLaunch(calls);
    yield* sql`INSERT INTO jones_remote_admission_results (admission_id, result_json) VALUES (${record.id}, '{"ok":"yes"}')`;
    const retried = yield* intake
      .invoke("t3_thread_launch", input, invocation)
      .pipe(Effect.asVoid, Effect.flip);
    expect(retried.code).toBe("orchestration_error");
    expect(calls.count).toBe(0);
    expect((yield* admissionState(record.id)).status).toBe("dispatching");
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect(
  "startup reconciles every page of abandoned claims and preserves live and unreadable rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const claims = yield* ReceiverClaimTracker;
      const calls = { count: 0 };
      const { intake, record } = yield* heldLaunch(calls);
      // All 203 claims share a timestamp. The two claims that remain dispatching sort first.
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 202),
      ids(id) AS (SELECT CASE i WHEN 1 THEN '0-live' WHEN 2 THEN '1-unreadable'
        ELSE printf('page-%03d', i) END FROM n)
      INSERT INTO jones_remote_admissions
        (id, client_id, idempotency_key, request_digest, binding_digest, envelope_json,
          status, command_id, created_at, updated_at)
      SELECT ids.id, original.client_id, ids.id, original.request_digest, original.binding_digest,
        original.envelope_json, 'dispatching', 'admission:' || ids.id, original.created_at,
        original.updated_at
      FROM ids CROSS JOIN jones_remote_admissions original WHERE original.id = ${record.id}`;
      claims.add("0-live");
      yield* sql`INSERT INTO jones_remote_admission_results (admission_id, result_json)
      VALUES ('1-unreadable', '{"ok":"yes"}')`;

      yield* intake.resumeApproved();

      expect(
        yield* sql`SELECT id FROM jones_remote_admissions WHERE status = 'dispatching' ORDER BY id`,
      ).toEqual([{ id: "0-live" }, { id: "1-unreadable" }]);
      expect(
        yield* sql`SELECT COUNT(*) AS count FROM jones_remote_admissions
      WHERE status = 'dispatched'`,
      ).toEqual([{ count: 201 }]);
      expect(yield* admissionState("0-live")).toEqual({ status: "dispatching", results: [] });
      expect(yield* admissionState("1-unreadable")).toEqual({
        status: "dispatching",
        results: [{ ok: "yes" }],
      });
      expect(yield* admissionState("page-202")).toMatchObject({
        status: "dispatched",
        results: [{ ok: false, value: { code: "orchestration_error" } }],
      });
      expect(calls.count).toBe(0);
    }).pipe(
      Effect.provide(
        fixture(() => Effect.succeed(hold)).pipe(Layer.provideMerge(claimTrackingLayer)),
      ),
    ),
);

const insertAdmission = (
  id: string,
  status: string,
  updatedAt: string,
  extra: { readonly originEnvironmentId?: string; readonly operationId?: string } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const commandId =
      status === "dispatching" || status === "dispatched" ? `admission:${id}` : null;
    yield* sql`INSERT INTO jones_remote_admissions
      (id, client_id, idempotency_key, request_digest, binding_digest, envelope_json, status, command_id, created_at, updated_at)
      VALUES (${id}, 'remote', ${id}, 'request', 'binding', '{}', ${status}, ${commandId}, ${updatedAt}, ${updatedAt})`;
    if (extra.operationId !== undefined)
      yield* sql`UPDATE jones_remote_admissions SET origin_environment_id = ${extra.originEnvironmentId ?? "sender"}, operation_id = ${extra.operationId} WHERE id = ${id}`;
    if (status === "dispatched")
      yield* sql`INSERT INTO jones_remote_admission_results (admission_id, result_json) VALUES (${id}, '{"ok":true,"value":{}}')`;
  });
const admissionIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ id: string }>`SELECT id FROM jones_remote_admissions ORDER BY id`).map(
    (row) => row.id,
  );
});
const resultIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{
    admission_id: string;
  }>`SELECT admission_id FROM jones_remote_admission_results ORDER BY admission_id`).map(
    (row) => row.admission_id,
  );
});
const prunedNow = Date.parse("2026-11-10T12:00:00.000Z");
const cutoff = "2026-10-11T12:00:00.000Z";
const ago = "2026-09-01T00:00:00.000Z";

it.effect("startup prunes only terminal admissions last changed before the retention cutoff", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(prunedNow);
    const intake = yield* Intake.RemoteAdmissionIntake;
    for (const status of ["denied", "cancelled", "dispatched"])
      yield* insertAdmission(`old-${status}`, status, ago);
    for (const status of ["evaluating", "passed", "held"])
      yield* insertAdmission(`old-${status}`, status, ago);
    yield* insertAdmission("edge-denied", "denied", cutoff);
    yield* insertAdmission("recent-dispatched", "dispatched", "2026-11-01T00:00:00.000Z");
    yield* intake.resumeApproved();
    // Terminal and past the window: gone, with their results. Unfinished work is never
    // pruned however old, and a terminal row inside the window is kept.
    expect(yield* admissionIds).toEqual([
      "edge-denied",
      "old-evaluating",
      "old-held",
      "old-passed",
      "recent-dispatched",
    ]);
    expect(yield* resultIds).toEqual(["recent-dispatched"]);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("startup prunes a terminal backlog larger than one batch", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(prunedNow);
    const intake = yield* Intake.RemoteAdmissionIntake;
    yield* Effect.forEach(
      Array.from({ length: 450 }, (_, index) => String(index).padStart(3, "0")),
      (id) => insertAdmission(`old-${id}`, id < "300" ? "dispatched" : "denied", ago),
    );
    yield* insertAdmission("old-held", "held", ago);
    yield* intake.resumeApproved();
    expect(yield* admissionIds).toEqual(["old-held"]);
    expect(yield* resultIds).toEqual([]);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect("startup keeps a terminal admission while its thread-result request is pending", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(prunedNow);
    const intake = yield* Intake.RemoteAdmissionIntake;
    const sql = yield* SqlClient.SqlClient;
    const request = (id: string, operationId: string, state: string) =>
      sql`INSERT INTO jones_thread_result_requests
        (request_id, target_thread_id, message_id, command_id, origin_kind, origin_environment_id, origin_thread_id, origin_label, operation_id, state, changed_sequence, created_at, updated_at)
        VALUES (${id}, 'target', ${`message-${id}`}, ${`command-${id}`}, 'linked', 'sender', 'origin', 'Origin', ${operationId}, ${state}, 1, ${ago}, ${ago})`;
    yield* insertAdmission("awaited", "dispatched", ago, { operationId: "operation-1" });
    yield* insertAdmission("fulfilled", "dispatched", ago, { operationId: "operation-2" });
    yield* insertAdmission("unrelated", "denied", ago, { operationId: "operation-3" });
    yield* insertAdmission("ordinary", "dispatched", ago);
    yield* request("request-1", "operation-1", "pending");
    yield* request("request-2", "operation-2", "fulfilled");
    yield* intake.resumeApproved();
    expect(yield* admissionIds).toEqual(["awaited"]);
    expect(yield* resultIds).toEqual(["awaited"]);
    // Once the request is answered the admission follows at the next startup.
    yield* sql`UPDATE jones_thread_result_requests SET state = 'fulfilled' WHERE request_id = 'request-1'`;
    yield* intake.resumeApproved();
    expect(yield* admissionIds).toEqual([]);
  }).pipe(Effect.provide(fixture(() => Effect.succeed(hold), memoryWithResultRequests))),
);

it.effect(
  "owner decision commits outside request lifetime and unrelated denial does not await a slow launch",
  () =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      yield* enable(intake);
      const entered = yield* Deferred.make<void>(),
        release = yield* Deferred.make<void>();
      intake.register(
        "t3_thread_launch",
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return { threadId: "created" };
          }),
        target,
      );
      yield* intake
        .invoke("t3_thread_launch", { ...input, clientRequestId: "slow" }, invocation)
        .pipe(Effect.ignore);
      yield* intake
        .invoke("t3_thread_launch", { ...input, clientRequestId: "independent" }, invocation)
        .pipe(Effect.ignore);
      const held = (yield* intake.snapshot()).pending;
      const slow = held.find(
        (record) =>
          (record.envelope.payload as { params: { clientRequestId: string } }).params
            .clientRequestId === "slow",
      )!;
      const independent = held.find((record) => record.id !== slow.id)!;
      try {
        const committed = yield* Effect.scoped(
          intake.decide({ ...slow, decision: "approve" }, owner),
        );
        expect(committed.status).toBe("approved");
        yield* Deferred.await(entered);
        // This denial must finish while release is still blocked.
        expect((yield* intake.decide({ ...independent, decision: "deny" }, owner)).status).toBe(
          "denied",
        );
        expect((yield* (yield* Admission.RemoteAdmission).get(slow.id))?.status).toBe(
          "dispatching",
        );
      } finally {
        yield* Deferred.succeed(release, undefined);
      }
      expect((yield* awaitDispatched(slow.id)).status).toBe("dispatched");
    }).pipe(Effect.provide(fixture(() => Effect.succeed(hold)))),
);

it.effect.each([false, true])(
  "linked question retries preserve the original admission and answer when screening enabled=%s",
  (screening) =>
    Effect.gen(function* () {
      const intake = yield* Intake.RemoteAdmissionIntake;
      if (screening) yield* enable(intake);
      let dispatches = 0;
      intake.register(
        "t3_pending_request",
        () => Effect.sync(() => ({ sequence: ++dispatches })),
        target,
      );
      const answer = {
        action: "respond",
        threadId: "destination",
        requestId: "question",
        answers: { one: ["answer"] },
      };
      expect(yield* intake.invoke("t3_pending_request", answer, invocation)).toEqual({
        sequence: 1,
      });
      expect(yield* intake.invoke("t3_pending_request", answer, invocation)).toEqual({
        sequence: 1,
      });
      const conflict = yield* intake
        .invoke(
          "t3_pending_request",
          {
            ...answer,
            answers: { one: ["changed"] },
          },
          invocation,
        )
        .pipe(Effect.asVoid, Effect.flip);
      expect(conflict.code).toBe("request_conflict");
      expect(dispatches).toBe(1);
      expect(
        yield* intake.invoke("t3_pending_request", { ...answer, threadId: "another" }, invocation),
      ).toEqual({ sequence: 2 });
    }).pipe(Effect.provide(fixture(() => Effect.succeed(pass)))),
);

const questionReceiptRecovery = (
  ["linked", "linked with run", "independent", "unproven reserved identity"] as const
).flatMap(
  (answeredBy) =>
    [
      [answeredBy, "on disconnect"],
      [answeredBy, "on restart"],
    ] as const,
);

it.effect.each(questionReceiptRecovery)(
  "the receiver checks the exact %s question receipt %s",
  ([answeredBy, recovery]) =>
    Effect.gen(function* () {
      yield* migrateCommandReceipts;
      yield* migrateQuestionAnswers;
      yield* migrateAnswerRecovery;
      const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE orchestration_command_receipts
        ADD COLUMN command_type TEXT NOT NULL DEFAULT 'legacy'`;
      const threadId = ThreadId.make("thread:question-destination");
      const answer = {
        action: "respond",
        threadId,
        requestId: RuntimeRequestId.make("question"),
        answers: { one: ["answer"] },
      };
      const sequence = 37;
      const started =
        answeredBy === "linked with run"
          ? {
              runId: RunId.make("run:answer"),
              status: "queued" as const,
              message: "Which?\nanswer",
            }
          : undefined;
      let sends = 0;
      const buildReceiver = () =>
        Layer.build(receiverLayer(() => Effect.succeed(pass))).pipe(
          Effect.map((services) => Context.get(services, Intake.RemoteAdmissionIntake)),
        );
      const recordResponse = (commandId: CommandId) =>
        receipts.insertIfAbsent({
          commandId,
          threadId,
          commandType: "runtime-request.respond",
          acceptedAt: DateTime.makeUnsafe(0),
          resultSequence: sequence,
          status: "accepted",
          error: null,
        });

      const restartRequired = recovery === "on restart";
      if (restartRequired)
        yield* sql`CREATE TRIGGER refuse_interrupted_result BEFORE INSERT ON jones_remote_admission_results
          BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END`;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const original = yield* buildReceiver();
          original.register(
            "t3_pending_request",
            () =>
              Effect.gen(function* () {
                sends++;
                const binding = (yield* LinkedQuestionAnswerCommand)!;
                expect(binding).toMatchObject({ threadId, requestId: answer.requestId });
                const reservedId = questionAnswerCommandId(binding);
                const committed =
                  answeredBy === "independent"
                    ? CommandId.make("command:independent-answer")
                    : reservedId;
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      expect(yield* recordResponse(committed)).toBe(true);
                      if (answeredBy === "linked" || started !== undefined)
                        yield* makeQuestionAnswerStore(sql).record(binding, sequence, started);
                    }),
                  )
                  .pipe(Effect.orDie);
                return yield* Effect.interrupt;
              }),
            target,
          );
          const dispatch = yield* original
            .invoke("t3_pending_request", answer, invocation)
            .pipe(Effect.forkChild);
          const exited = yield* Fiber.await(dispatch);
          expect(Exit.hasInterrupts(exited), JSON.stringify(exited)).toBe(true);
          expect(
            yield* sql`SELECT status FROM jones_remote_admissions`,
            JSON.stringify(exited),
          ).toEqual([{ status: restartRequired ? "dispatching" : "dispatched" }]);
          expect(yield* sql`SELECT result_sequence FROM orchestration_command_receipts`).toEqual([
            { result_sequence: sequence },
          ]);
          expect(yield* sql`SELECT admission_id FROM jones_remote_admission_results`).toHaveLength(
            restartRequired ? 0 : 1,
          );
        }),
      );

      if (restartRequired) yield* sql`DROP TRIGGER refuse_interrupted_result`;
      const restarted = yield* buildReceiver();
      let replayed = 0;
      restarted.register(
        "t3_pending_request",
        () => Effect.sync(() => ({ sequence: ++replayed })),
        target,
      );
      yield* restarted.resumeApproved();
      const retry = restarted.invoke("t3_pending_request", answer, invocation);
      expect(sends).toBe(1);
      if (answeredBy === "linked" || started !== undefined) {
        expect(yield* retry).toEqual(started ? { sequence, started } : { sequence });
      } else {
        expect((yield* retry.pipe(Effect.asVoid, Effect.flip)).message).toContain(
          "may or may not have taken effect",
        );
      }
      const changed = { ...answer, answers: { one: ["changed"] } };
      expect(
        (yield* restarted
          .invoke("t3_pending_request", changed, invocation)
          .pipe(Effect.asVoid, Effect.flip)).code,
      ).toBe("request_conflict");
      expect(
        yield* sql`SELECT result_sequence FROM orchestration_command_receipts
        WHERE command_type = 'runtime-request.respond'`,
      ).toEqual([{ result_sequence: sequence }]);
      expect(replayed).toBe(0);
    }).pipe(Effect.provide(CommandReceipts.layer.pipe(Layer.provideMerge(memory)))),
);

it.effect.each([
  ["the approved scan", "WHERE status IN ('passed','approved') ORDER BY created_at"],
  ["startup recovery", "WHERE status = 'dispatching'"],
] as const)(
  "dispatches approved requests after %s inherits an interrupt, until shutdown",
  ([, query]) =>
    Effect.gen(function* () {
      const scans = { interrupts: 0, statements: 0 };
      const interrupted = Layer.effect(
        SqlClient.SqlClient,
        Effect.map(SqlClient.SqlClient, (sql) => {
          const faulty = interruptedSql(sql, (statement) => statement.includes(query));
          faulty.state.interrupts = 1;
          const counted = interruptedSql(faulty.client, (statement) =>
            statement.includes("WHERE status IN ('passed','approved') ORDER BY created_at"),
          );
          Object.defineProperty(scans, "interrupts", { get: () => faulty.state.interrupts });
          Object.defineProperty(scans, "statements", { get: () => counted.state.statements });
          return counted.client;
        }),
      ).pipe(Layer.provideMerge(memory));
      yield* Effect.gen(function* () {
        const intake = yield* Intake.RemoteAdmissionIntake;
        const admissions = yield* Admission.RemoteAdmission;
        yield* enable(intake);
        let calls = 0;
        intake.register("t3_thread_launch", () => Effect.sync(() => ++calls), target);
        yield* intake.invoke("t3_thread_launch", input, invocation).pipe(Effect.ignore);
        const held = (yield* intake.snapshot()).pending[0]!;
        yield* admissions.resolve({
          ...held,
          decision: "approve",
          principal: { kind: "human-owner", subject: "owner" },
        });
        yield* intake.resumeApproved();
        yield* TestClock.adjust("2 seconds");
        expect(scans.interrupts).toBe(0);
        expect((yield* awaitDispatched(held.id)).status).toBe("dispatched");
        expect(calls).toBe(1);
      }).pipe(Effect.provide(fixture(() => Effect.succeed(hold), interrupted)));
      const stopped = scans.statements;
      yield* TestClock.adjust("1 minute");
      expect(scans.statements).toBe(stopped);
    }),
);

it.effect(
  "wrapped tools pass declared failures through admission and keep hiding undeclared errors",
  () => {
    const DeclaredSettingsError = Schema.TaggedStruct("AgentSettingsError", {
      code: Schema.Literals(["invalid_value", "read_only"]),
      key: Schema.optionalKey(Schema.String),
      message: Schema.String,
    });
    const toolkit = Toolkit.make(
      Tool.make("t3_settings_update", {
        parameters: Schema.Struct({
          clientRequestId: Schema.optionalKey(Schema.String),
          mode: Schema.Literals(["declared_struct", "declared_class", "undeclared_error"]),
        }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: Schema.Union([
          McpCapabilityUnavailableError,
          OrchestratorMcpFailure,
          DeclaredSettingsError,
        ]),
        failureMode: "return",
        dependencies: [McpInvocationContext, ThreadManagement.ThreadManagementService],
      }).annotate(Tool.Readonly, false),
    );
    const settingsRefusal = {
      _tag: "AgentSettingsError" as const,
      code: "invalid_value" as const,
      key: "sidebarButtons",
      message: "Setting sidebarButtons has an invalid value.",
    };
    const capabilityRefusal = new McpCapabilityUnavailableError({
      capability: "orchestration",
      environmentId: EnvironmentId.make("receiver"),
    });
    let calls = 0;
    const makeToolLayer = <E>(
      intakeLayer: Layer.Layer<
        Intake.RemoteAdmissionIntake | Admission.RemoteAdmission,
        E,
        SqlClient.SqlClient
      >,
    ) =>
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(toolkit, {
          t3_settings_update: McpToolAccess.writesEnvironment((params) =>
            Effect.gen(function* () {
              calls++;
              if (params.mode === "declared_struct") return yield* Effect.fail(settingsRefusal);
              if (params.mode === "declared_class") return yield* capabilityRefusal;
              return yield* Effect.fail(
                new Error("SQLITE_BUSY: secret /private/path") as unknown as typeof settingsRefusal,
              );
            }),
          ),
        }),
      ).pipe(
        Layer.provideMerge(intakeLayer),
        Layer.provideMerge(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () => Effect.succeed(null),
          }),
        ),
      );
    const cliScope: McpInvocationScope = {
      ...invocation,
      client: { sessionId: "remote", label: "t3 settings cli", access: "full-access" },
    };
    const callTool = <R>(
      services: Context.Context<R>,
      tools: Toolkit.WithHandler<typeof toolkit.tools>,
      params: {
        readonly clientRequestId?: string;
        readonly mode: "declared_struct" | "declared_class" | "undeclared_error";
      },
    ) =>
      tools
        .handle("t3_settings_update", params)
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext, cliScope),
          Effect.provideContext(
            services as Context.Context<ThreadManagement.ThreadManagementService>,
          ),
        );

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // Path A: Screening disabled -> declared failures pass through; undeclared errors stay hidden.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(
            makeToolLayer(receiverLayer(() => Effect.succeed(pass))),
          );
          const tools = yield* toolkit.pipe(Effect.provideContext(services));

          const structRes = yield* callTool(services, tools, { mode: "declared_struct" });
          expect(structRes.isFailure).toBe(true);
          expect(structRes.result).toEqual(settingsRefusal);

          const classRes = yield* callTool(services, tools, { mode: "declared_class" });
          expect(classRes.isFailure).toBe(true);
          expect(classRes.result).toBeInstanceOf(McpCapabilityUnavailableError);
          expect(classRes.result).toEqual(capabilityRefusal);

          const internalRes = yield* callTool(services, tools, { mode: "undeclared_error" });
          expect(internalRes.isFailure).toBe(true);
          expect(internalRes.result).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "orchestration_error",
            message: "Remote request admission could not be completed.",
          });
          expect(JSON.stringify(internalRes.encodedResult)).not.toContain("SQLITE_BUSY");
          expect(JSON.stringify(internalRes.encodedResult)).not.toContain("secret");

          // Parameter decode failures inside the registered handler remain hidden as generic admission errors.
          const intake = Context.get(services, Intake.RemoteAdmissionIntake);
          const badParams = yield* intake
            .invoke("t3_settings_update", { mode: "invalid_mode" }, cliScope, {
              allowDeclaredFailure: true,
            })
            .pipe(Effect.asVoid, Effect.flip);
          expect(badParams).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "orchestration_error",
            message: "Remote request admission could not be completed.",
          });
        }),
      );

      // Path B1: Screening enabled + auto-passed -> declared failures returned, persisted, and replayed once.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(
            makeToolLayer(receiverLayer(() => Effect.succeed(pass))),
          );
          const intake = Context.get(services, Intake.RemoteAdmissionIntake);
          const tools = yield* toolkit.pipe(Effect.provideContext(services));
          yield* enable(intake);

          calls = 0;
          const first = yield* callTool(services, tools, {
            clientRequestId: "pass-struct",
            mode: "declared_struct",
          });
          expect(first.isFailure).toBe(true);
          expect(first.result).toEqual(settingsRefusal);
          expect(calls).toBe(1);

          const replay = yield* callTool(services, tools, {
            clientRequestId: "pass-struct",
            mode: "declared_struct",
          });
          expect(replay.isFailure).toBe(true);
          expect(replay.result).toEqual(settingsRefusal);
          expect(calls).toBe(1);

          const firstClass = yield* callTool(services, tools, {
            clientRequestId: "pass-class",
            mode: "declared_class",
          });
          expect(firstClass.isFailure).toBe(true);
          expect(firstClass.result).toBeInstanceOf(McpCapabilityUnavailableError);
          expect(firstClass.result).toEqual(capabilityRefusal);

          const internalPass = yield* callTool(services, tools, {
            clientRequestId: "pass-undeclared",
            mode: "undeclared_error",
          });
          expect(internalPass.isFailure).toBe(true);
          expect(internalPass.result).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "orchestration_error",
            message: "Remote request admission could not be completed.",
          });
          expect(JSON.stringify(internalPass.encodedResult)).not.toContain("SQLITE_BUSY");
        }),
      );

      // Path B2: Screening enabled + held -> owner approves -> dispatched once -> replayed across restart.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(
            makeToolLayer(receiverLayer(() => Effect.succeed(hold))),
          );
          const intake = Context.get(services, Intake.RemoteAdmissionIntake);
          const tools = yield* toolkit.pipe(Effect.provideContext(services));

          calls = 0;
          const held = yield* callTool(services, tools, {
            clientRequestId: "held-struct",
            mode: "declared_struct",
          });
          expect(held.isFailure).toBe(true);
          expect(held.result).toMatchObject({ code: "remote_admission_pending" });
          expect(calls).toBe(0);

          const pendingRecord = (yield* intake.snapshot()).pending[0]!;
          yield* intake.decide(
            {
              id: pendingRecord.id,
              bindingDigest: pendingRecord.bindingDigest,
              decision: "approve",
            },
            owner,
          );
          const dispatched = yield* awaitDispatched(pendingRecord.id).pipe(
            Effect.provideContext(services),
          );
          expect(dispatched.status).toBe("dispatched");
          expect(calls).toBe(1);

          const storedRows = yield* sql<{
            result_json: string;
          }>`SELECT result_json FROM jones_remote_admission_results WHERE admission_id = ${pendingRecord.id}`;
          expect(storedRows).toHaveLength(1);
          expect(storedRows[0]!.result_json).not.toContain("may or may not have taken effect");
        }),
      );

      // Fresh intake instance over the same DB replays the stored declared failure without re-running the handler.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(
            makeToolLayer(receiverLayer(() => Effect.succeed(hold))),
          );
          const tools = yield* toolkit.pipe(Effect.provideContext(services));
          const replayedAfterRestart = yield* callTool(services, tools, {
            clientRequestId: "held-struct",
            mode: "declared_struct",
          });
          expect(replayedAfterRestart.isFailure).toBe(true);
          expect(replayedAfterRestart.result).toEqual(settingsRefusal);
          expect(calls).toBe(1);
        }),
      );
    }).pipe(Effect.provide(memory));
  },
);
