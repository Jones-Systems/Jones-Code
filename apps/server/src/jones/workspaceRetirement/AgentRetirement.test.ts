// @effect-diagnostics nodeBuiltinImport:off -- Only the synthetic fixture's owned directories are moved to simulate native removal and lost replies.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeScopes,
  AuthSessionId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, it } from "@effect/vitest";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as Config from "../../config.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Settings from "../../serverSettings.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import type { UserInputRequestRecordCommand } from "../orchestration/userInputRequestRecord.ts";
import * as Agent from "./AgentProposal.ts";
import { make } from "./AgentRetirement.ts";
import { command, completeConsumers, ownedFixture } from "./Conformance.testkit.ts";
import { NativeObservations } from "./NativeObservations.ts";
import { attest } from "./OutputAttestation.ts";
import { participantGuard } from "./ParticipantGuard.ts";
import { fixtureSql } from "./Retirement.testkit.ts";

const caller = ThreadId.make("caller");
const threadId = ThreadId.make("candidate");
const projectId = ProjectId.make("project");
const providerInstanceId = ProviderInstanceId.make("synthetic");
const scope: McpThreadInvocationScope = {
  registryIssued: true,
  requestNamespace: "credential",
  issuedAt: 0,
  client: undefined,
  environmentId: EnvironmentId.make("local"),
  thread: { threadId: caller, providerSessionId: "credential", providerInstanceId },
  capabilities: new Set(["worktree", "orchestration"]),
};
const owner: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner"),
  subject: "desktop-bootstrap",
  method: "bearer-access-token",
  scopes: AuthAdministrativeScopes,
};

const unexpectedPort = () => {
  throw new Error("unexpected remote operation");
};

const setup = Effect.gen(function* () {
  const { repo, base, worktree, input } = yield* Effect.acquireRelease(
    Effect.promise(ownedFixture),
    (f) => Effect.promise(f.release),
  );
  const db = yield* Effect.acquireRelease(
    Effect.promise(() => fixtureSql(":memory:")),
    (fixture) => Effect.sync(() => fixture.close()),
  );
  db.db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,payload_json TEXT,deleted_at TEXT);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id TEXT,effect_type TEXT,status TEXT);
    CREATE TABLE projection_projects(workspace_root TEXT,deleted_at TEXT);
    CREATE TABLE native_creation_intents(worktree_path TEXT);
    CREATE TABLE jones_native_workspace_admissions(worktree_path TEXT);
  `);
  db.db.prepare("INSERT INTO projection_projects VALUES (?,NULL)").run(repo);
  db.db
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,NULL)")
    .run(threadId, JSON.stringify({ worktreePath: worktree, latestRunId: null }));
  const now = DateTime.nowUnsafe();
  const thread = {
    id: threadId,
    projectId,
    branch: "task",
    worktreePath: worktree,
    createdAt: now,
    updatedAt: now,
    latestRunId: null,
    status: "idle",
    activeRunId: null,
    archivedAt: null,
    settledAt: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    deletedAt: null,
  };
  const state = {
    callerPath: repo,
    attached: true,
    active: false,
    unknown: false,
    lost: false,
    partial: false,
    calls: [] as (readonly string[])[],
    thread,
    requests: new Map<string, UserInputRequestRecordCommand>(),
    answers: new Map<string, Record<string, unknown>>(),
  };
  const services = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(SqlClient.SqlClient, db.sql),
    Layer.succeed(Config.ServerConfig, {
      worktreesDir: NodePath.dirname(base),
    } as Config.ServerConfig["Service"]),
    Layer.succeed(NativeObservations, {
      temporaryRoots: [],
      services: async () => ({
        ...completeConsumers().services,
        status: state.unknown ? ("unavailable" as const) : ("complete" as const),
        paths: state.active ? [worktree] : [],
      }),
      processes: async () => completeConsumers().process,
      workloads: () => Effect.succeed(completeConsumers().workloads),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    }),
    Layer.mock(Projects.ProjectStoreV2)({
      get: () => Effect.succeedSome({ workspaceRoot: repo } as never),
    }),
    Layer.mock(Sessions.ProviderSessionManagerV2)({
      isMcpCallerAttached: () => Effect.succeed(state.attached),
    }),
    Layer.mock(Projections.ProjectionStoreV2)({
      getThread: () => Effect.succeed(thread as never),
      getThreadShell: () => Effect.succeed(thread as never),
      getCheckpointContext: () => Effect.succeed({ runs: [], checkpoints: [] } as never),
      getThreadWorktreePaths: () => Effect.succeed([{ threadId, worktreePath: worktree }]),
      getThreadRecords: () =>
        Effect.succeed({
          thread: { ...thread, id: caller, projectId, worktreePath: state.callerPath },
          runs: [
            {
              id: "run",
              status: "running",
              rootNodeId: "root",
              providerInstanceId,
              providerThreadId: "provider",
            },
          ],
          providerThreads: [{ id: "provider", providerSessionId: "session", providerInstanceId }],
        } as never),
      getRuntimeResponseContext: (_, id) => {
        const issued = state.requests.get(id);
        const answers = state.answers.get(id);
        return Effect.succeed(
          (issued
            ? {
                item: {
                  type: "user_input_request",
                  requestId: id,
                  id,
                  responseMode: "message",
                  questions: [issued.question],
                },
                request: {
                  id,
                  nodeId: id,
                  kind: "user_input",
                  responseCapability: { type: "message" },
                  status: answers ? "resolved" : "pending",
                  answers,
                },
              }
            : {}) as never,
        );
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      remoteSendReceipts: {
        available: Effect.succeed(false),
        lookup: unexpectedPort,
        withSendCommit: unexpectedPort,
        pruneBefore: unexpectedPort,
        guardPreparation: unexpectedPort,
      },
      followUpCommandOwner: {
        inParentTransaction: unexpectedPort,
        assertParentCaller: unexpectedPort,
        dispatch: unexpectedPort,
      },
      dispatch: (cmd) =>
        Effect.sync(() => {
          if (cmd.type !== "user_input_request.record") throw new Error("unexpected command");
          if (state.requests.has(cmd.requestId)) return { replayed: true } as never;
          state.requests.set(cmd.requestId, cmd);
          return {} as never;
        }),
    }),
    Layer.mock(Git.GitVcsDriver)({
      execute: ({ args }) =>
        Effect.gen(function* () {
          state.calls.push(args);
          if (args.join("|") !== ["worktree", "remove", "--", worktree].join("|"))
            throw new Error("unexpected git action");
          // Move the fixture and its registration out of view. No cleanup command is run.
          yield* Effect.promise(() => NodeFSP.rename(worktree, NodePath.join(base, "saved")));
          if (!state.partial)
            yield* Effect.promise(() =>
              NodeFSP.rename(input.expected.git_dir, NodePath.join(base, "admin")),
            );
          if (state.lost || state.partial)
            return yield* Effect.fail({ message: "lost reply" } as never);
          return { exitCode: 0, stderr: "" } as never;
        }),
    }),
  );
  const start = make.pipe(Effect.provide(services));
  const service = yield* start;
  const target = { threadId, worktreePath: worktree, clientRequestId: "id" };
  const propose = () => service.request(scope, { ...target, action: "propose" });
  const receipt = (instance = service) => instance.request(scope, { ...target, action: "receipt" });
  const retire = (proposal: Agent.Output, instance = service) =>
    instance.request(scope, {
      ...target,
      action: "retire",
      proposalId: proposal.proposalId!,
      expectedFingerprint: proposal.fingerprint!,
    });
  const answer = (p: Agent.Output, answer: string, session = owner, replayed = false) => {
    const question = state.requests.get(p.requestId)!.question;
    const answers = { [question.id]: answer };
    state.answers.set(p.requestId, answers);
    return service.answered(
      session,
      {
        type: "runtime-request.respond",
        threadId: caller,
        requestId: p.requestId,
        commandId: CommandId.make("answer"),
        answers,
      },
      replayed,
    );
  };
  return {
    ...state,
    state,
    target,
    db,
    propose,
    receipt,
    retire,
    answer,
    service,
    start,
    repo,
    worktree,
    base,
  };
});

it.effect(
  "binds one card and one unforced execution, and recovers a lost reply by native readback",
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const proposed = yield* f.propose();
      expect(proposed).toMatchObject({
        state: "proposed",
        risk: expect.stringContaining(f.worktree),
      });
      expect(yield* f.propose()).toEqual(proposed);
      expect(f.requests.size).toBe(1);
      expect(
        yield* f.service.request(scope, { ...f.target, action: "propose", worktreePath: f.repo }),
      ).toMatchObject({ state: "refused", reasons: ["request_mismatch"] });
      expect(yield* f.retire(proposed)).toMatchObject({
        state: "refused",
        reasons: ["owner_confirmation_required"],
      });
      const forged = {
        ...f.target,
        action: "retire" as const,
        proposalId: proposed.proposalId!,
        expectedFingerprint: proposed.fingerprint!,
        confirmed: true,
      };
      expect(yield* f.service.request(scope, forged)).toMatchObject({
        state: "refused",
        reasons: ["owner_confirmation_required"],
      });
      yield* f.answer(proposed, "Approve");
      expect(yield* f.receipt()).toMatchObject({ state: "approved" });
      expect(yield* f.retire({ ...proposed, fingerprint: "f".repeat(64) })).toMatchObject({
        state: "refused",
      });
      expect(yield* f.retire({ ...proposed, proposalId: "0".repeat(64) })).toMatchObject({
        state: "refused",
      });
      f.state.lost = true;
      const results = yield* Effect.all([f.retire(proposed), f.retire(proposed)], {
        concurrency: 2,
      });
      expect(results.filter((r) => r.state === "retired")).toHaveLength(1);
      expect(f.calls).toEqual([["worktree", "remove", "--", f.worktree]]);
      const receipt = yield* f.receipt(yield* f.start);
      expect(receipt).toMatchObject({
        state: "retired",
        fingerprint: proposed.fingerprint,
        postconditions: {
          checkoutAbsent: true,
          gitRegistrationAbsent: true,
          retainedBranch: "refs/heads/task",
          head: yield* Effect.promise(() => command(f.repo, ["rev-parse", "task"])),
        },
      });
      expect(yield* f.retire(proposed)).toMatchObject({ state: "refused" });
      expect(f.calls).toHaveLength(1);
    }),
);

it.effect.each([
  "Deny",
  "Approve with changes",
  "unprivileged",
  "replayed",
  "agent",
  "restart",
] as const)("does not grant or reuse %s consent", (mode) =>
  Effect.gen(function* () {
    const f = yield* setup;
    const p = yield* f.propose();
    expect(p.state).toBe("proposed");
    if (mode === "agent")
      f.answers.set(p.requestId, { [f.requests.get(p.requestId)!.question.id]: "Approve" });
    else
      yield* f.answer(
        p,
        mode === "Deny" || mode === "Approve with changes" ? mode : "Approve",
        mode === "unprivileged" ? { ...owner, subject: "mcp-client" } : owner,
        mode === "replayed",
      );
    const service = mode === "restart" ? yield* f.start : f.service;
    expect((yield* f.retire(p, service)).state).toBe(mode === "restart" ? "unknown" : "refused");
    yield* f.answer(p, "Approve", owner, mode === "agent" || mode === "replayed");
    expect((yield* f.retire(p, service)).state).toBe(mode === "restart" ? "unknown" : "refused");
    expect(f.calls).toEqual([]);
  }),
);

it.effect.each([
  "unknown",
  "active",
  "claim",
  "ignored",
  "untracked",
  "tracked",
  "branch",
  "head",
  "binding",
  "project root",
  "current",
  "foreign",
  "stale caller",
  "incarnation",
  "locked",
] as const)("rechecks %s after consent and consumes the proposal on refusal", (mode) =>
  Effect.gen(function* () {
    const f = yield* setup;
    const p = yield* f.propose();
    expect(p.state).toBe("proposed");
    yield* f.answer(p, "Approve");
    switch (mode) {
      case "unknown":
        f.state.unknown = true;
        break;
      case "incarnation": {
        const previous = NodePath.join(f.base, "original");
        yield* Effect.promise(() => NodeFSP.rename(f.worktree, previous));
        yield* Effect.promise(() => NodeFSP.cp(previous, f.worktree, { recursive: true }));
        break;
      }
      case "locked":
        yield* Effect.promise(() => command(f.repo, ["worktree", "lock", f.worktree]));
        break;
      case "active":
        f.state.active = true;
        break;
      case "claim":
        f.db.db
          .prepare(
            "INSERT INTO jones_workspace_duty_claims VALUES ('claim',?,NULL,'terminal','owner','{}','now',NULL)",
          )
          .run(f.worktree);
        break;
      case "ignored":
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(f.worktree, "build")));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(f.worktree, "build", "novel"), "private"),
        );
        break;
      case "tracked":
      case "untracked":
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(f.worktree, mode), "new"));
        break;
      case "branch":
        yield* Effect.promise(() => command(f.worktree, ["switch", "-c", "other"]));
        break;
      case "head":
        yield* Effect.promise(() =>
          command(f.worktree, ["commit", "--allow-empty", "-m", "different"]),
        );
        break;
      case "binding":
        f.thread.updatedAt = DateTime.addDuration(f.thread.updatedAt, "1 second");
        break;
      case "project root":
        f.db.db.prepare("INSERT INTO projection_projects VALUES (?,NULL)").run(f.worktree);
        break;
      case "current":
        f.state.callerPath = f.worktree;
        break;
      case "foreign":
        f.thread.projectId = ProjectId.make("another");
        break;
      case "stale caller":
        f.state.attached = false;
        break;
    }
    expect((yield* f.retire(p)).state).toBe("refused");
    f.state.active = false;
    f.state.unknown = false;
    f.state.attached = true;
    f.state.callerPath = f.repo;
    f.thread.projectId = projectId;
    expect(yield* f.retire(p)).toMatchObject({
      state: "refused",
      reasons: ["request_already_used"],
    });
    expect(f.calls).toEqual([]);
  }),
);

it.effect("keeps an uncertain effect excluded for the original and a different request key", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const p = yield* f.propose();
    yield* f.answer(p, "Approve");
    f.state.partial = true;
    expect(yield* f.retire(p)).toMatchObject({ state: "unknown" });
    expect(yield* f.receipt(yield* f.start)).toMatchObject({ state: "unknown" });
    expect(yield* f.retire(p)).toMatchObject({ state: "unknown" });
    f.target.clientRequestId = "new";
    expect(yield* f.propose()).toMatchObject({
      state: "unknown",
      reasons: ["earlier_retirement_unresolved"],
    });
    expect(f.calls).toHaveLength(1);
  }),
);

it.effect("expires one approval and cannot recreate its durable question under the same key", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const p = yield* f.propose();
    yield* f.answer(p, "Approve");
    yield* TestClock.adjust("10 minutes");
    const result = yield* f.retire(p);
    expect(result.state).toBe("unknown");
    expect((yield* f.propose()).state).toBe("unknown");
    expect(f.requests.size).toBe(1);
    expect(f.calls).toEqual([]);
  }),
);

it.effect("rejects a foreign capability, a current thread and a changed confirmation card", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const unregistered = { ...scope };
    delete unregistered.registryIssued;
    for (const callerScope of [
      unregistered,
      { ...scope, thread: { ...scope.thread, subagent: true } },
      { ...scope, capabilities: new Set<"worktree">(["worktree"]) },
    ])
      expect(
        yield* f.service.request(callerScope, { ...f.target, action: "propose" }),
      ).toMatchObject({ state: "refused" });
    expect(
      yield* f.service.request(scope, { ...f.target, action: "propose", threadId: caller }),
    ).toMatchObject({ state: "refused", reasons: ["caller_checkout"] });
    expect(f.requests.size).toBe(0);
    const p = yield* f.propose();
    yield* f.answer(p, "Approve");
    const card = f.requests.get(p.requestId)!;
    f.requests.set(p.requestId, {
      ...card,
      question: { ...card.question, question: "Approve something else" },
    });
    expect(yield* f.retire(p)).toMatchObject({ state: "refused", reasons: ["proposal_changed"] });
    expect(f.calls).toEqual([]);
  }),
);

it.effect("checks a previous retirement even when it starts after confirmation", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const p = yield* f.propose();
    yield* f.answer(p, "Approve");
    f.target.clientRequestId = "other";
    const other = yield* f.propose();
    yield* f.answer(other, "Approve");
    f.state.partial = true;
    expect((yield* f.retire(other)).state).toBe("unknown");
    f.target.clientRequestId = "id";
    expect(yield* f.retire(p)).toMatchObject({
      state: "unknown",
      reasons: ["earlier_retirement_unresolved"],
    });
    expect(f.calls).toHaveLength(1);
  }),
);

it.effect("keeps the exact branch and reads back the recovery ref for an orphaned commit", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const git = (...args: string[]) => Effect.promise(() => command(f.worktree, args));
    const head = yield* git("rev-parse", "HEAD");
    const tree = yield* git("rev-parse", "HEAD^{tree}");
    const tip = yield* git("commit-tree", tree, "-p", head, "-m", "orphan");
    yield* git("update-ref", "HEAD", tip);
    yield* git("update-ref", "HEAD", head);
    const p = yield* f.propose();
    expect(p.risk).toContain("Create 1 recovery");
    yield* f.answer(p, "Approve");
    const result = yield* f.retire(p);
    expect(result.state).toBe("retired");
    const ref = result.postconditions!.recoveryRefs[0]!;
    expect(ref.head).toBe(tip);
    expect(yield* Effect.promise(() => command(f.repo, ["rev-parse", ref.ref]))).toBe(tip);
    expect(yield* Effect.promise(() => command(f.repo, ["rev-parse", "task"]))).toBe(head);
  }),
);

it.effect.each([false, true])(
  "binds the ignored output manifest and rechecks it before removal (changed=%s)",
  (changed) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const root = NodePath.join(f.worktree, "build");
      const output = NodePath.join(root, "bundle.js");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(root);
        await NodeFSP.writeFile(output, "generated");
        await attest({
          worktree: f.worktree,
          root,
          producer: "fixture",
          status: "succeeded",
          participantGuard,
        });
      });
      const p = yield* f.propose();
      expect(p.state).toBe("proposed");
      expect(p.risk).toContain(root);
      yield* f.answer(p, "Approve");
      if (changed) yield* Effect.promise(() => NodeFSP.writeFile(output, "changed"));
      const result = yield* f.retire(p);
      expect(result.state).toBe(changed ? "refused" : "retired");
      if (!changed)
        expect(result.postconditions).toMatchObject({
          threadId,
          worktreePath: f.worktree,
          removedIgnoredRoots: [root],
          incarnation: expect.stringMatching(/^[0-9a-f]{64}$/u),
        });
      expect(f.calls).toHaveLength(changed ? 0 : 1);
    }),
);

it("requires one unambiguous approval for the exact question", () => {
  expect(Agent.isApproval({ q: ["Approve"] }, "q")).toBe(true);
  expect(Agent.isApproval({ q: { answers: ["Approve"] } }, "q")).toBe(true);
  expect(Agent.isApproval({ q: ["Approve", "Deny"] }, "q")).toBe(false);
  expect(Agent.isApproval({ q: "Approve", other: "Approve" }, "q")).toBe(false);
  expect(Agent.isApproval({ other: "Approve" }, "q")).toBe(false);
});
