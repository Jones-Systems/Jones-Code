/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it, assert } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ThreadId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadGoalInput } from "@t3tools/contracts/jones/threadGoal";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderGoal,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderGoalControlInput } from "@t3tools/provider-core/server/jones/runtimeTypes";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as GoalControl from "./GoalControl.ts";
import * as GoalStart from "./GoalStartDispatch.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { nativeConversationMustBePreserved } from "./preserveGoalConversation.ts";
import type * as CodexClient from "effect-codex-app-server/client";
import { controlCodexGoal } from "./CodexGoalControl.ts";
import { hasRetainedGoalStopTarget } from "./stopTarget.ts";

const threadId = ThreadId.make("goal-thread");
const instanceId = ProviderInstanceId.make("codex");
const sessionId = ProviderSessionId.make("goal-session");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("test"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test-client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
};
function fixture(
  options: {
    active?: boolean;
    driver?: string;
    unknown?: boolean;
    failedCapture?: boolean;
    caller?: "self" | "other";
    unknownStart?: boolean;
  } = {},
) {
  let goal: OrchestrationV2ProviderGoal | null = {
    objective: "Finish everything",
    status: "active",
    tokensUsed: 42,
  };
  let provider = {
    id: ProviderThreadId.make("provider"),
    driver: ProviderDriverKind.make(options.driver ?? "codex"),
    providerInstanceId: instanceId,
    providerSessionId: sessionId,
    nativeThreadRef: { driver: options.driver ?? "codex", nativeId: "native", strength: "strong" },
    appThreadId: threadId,
    runtimeIdentity: {
      runtimeGeneration: "generation",
      evidenceRevision: 1,
      requested: {
        providerInstanceId: instanceId,
        providerDriver: ProviderDriverKind.make("codex"),
        model: "test",
        serviceTier: null,
      },
      observed: {
        backend: { status: "unknown" },
        model: { status: "unknown" },
        serviceTier: { status: "unknown" },
        account: { status: "observed", value: "account", sourceEvent: "test" },
      },
    },
    goal,
  } as OrchestrationV2ProviderThread;
  const callerId = options.caller === "other" ? ThreadId.make("caller-thread") : threadId;
  const callerSessionId =
    options.caller === "other" ? ProviderSessionId.make("caller-runtime") : sessionId;
  const credentialId = "mcp-credential";
  const invocation: McpInvocationScope =
    options.caller === undefined
      ? scope
      : {
          ...scope,
          capabilities: new Set(scope.capabilities),
          client: undefined,
          thread: {
            threadId: callerId,
            providerInstanceId: instanceId,
            providerSessionId: credentialId,
          },
        };
  let callerProvider: OrchestrationV2ProviderThread = {
    ...provider,
    providerSessionId: callerSessionId,
  };
  let attached = true;
  let callerLive = true;
  let callerLink: string | undefined;
  let targetLink: string | undefined;
  const origin = (sessionId: string | undefined) =>
    sessionId === undefined ? undefined : { sessionId, label: "Peer", access: "auto" };
  const callerMode = "full-access";
  let runtimeMode = "full-access";
  let mutationCalls = 0;
  let unknown = options.unknown ?? false;
  let starts = 0;
  let active = options.active ?? false;
  let startVisible = !options.unknownStart;
  let sessionStopped = false;
  let controlCalls = 0;
  let hold: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;
  const startResult = () =>
    startVisible
      ? {
          outcome: "accepted" as const,
          reason: "durable_start_accepted_native_state_pending",
          runId: RunId.make("owned-run"),
        }
      : { outcome: "unknown" as const, reason: "dispatch_readback_unresolved" };
  let runtime = {
    instanceId,
    providerSessionId: sessionId,
    controlGoal: (input: ProviderGoalControlInput) =>
      Effect.gen(function* () {
        controlCalls++;
        const held = hold;
        hold = undefined;
        if (held !== undefined) {
          yield* Deferred.succeed(held.entered, undefined);
          yield* Deferred.await(held.release);
        }
        if (!(yield* input.revalidate))
          return { outcome: "stale" as const, goal: null, reason: "stale" };
        if (input.action !== "read") {
          mutationCalls++;
          if (unknown) return { outcome: "unknown" as const, goal, reason: "readback_failed" };
          goal =
            input.action === "clear"
              ? null
              : {
                  ...goal!,
                  ...(input.action === "pause"
                    ? { status: "paused" as const }
                    : { objective: input.objective! }),
                };
        }
        return {
          outcome: input.action === "read" ? ("observed" as const) : ("applied" as const),
          goal,
          reason: "readback",
        };
      }),
  } as ProviderAdapterSessionRuntime;
  // Ids prefixed "other-" stand for a second thread bound to its own copy of this session.
  const thread = (id: string = threadId) => ({
    id,
    projectId: "project",
    linkOrigin: origin(targetLink),
    activeProviderThreadId: provider.id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test" },
    runtimeMode,
    interactionMode: "default",
    activeRunId: null,
    pendingBackgroundTasks: callerLive
      ? [{ kind: "subagent", providerInstanceId: instanceId }]
      : [],
    archivedAt: null,
    deletedAt: null,
  });
  const records = () => ({
    thread: thread(),
    providerThreads: [provider],
    runs: active ? [{ status: "running" }] : [],
  });
  const dependencies = Layer.mergeAll(
    Sqlite.layerMemory,
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.sync(
          () =>
            (id === threadId || id.startsWith("other-")
              ? thread(id)
              : {
                  ...thread(),
                  id: callerId,
                  linkOrigin: origin(callerLink),
                  runtimeMode: callerMode,
                }) as never,
        ),
      getThreadRecords: () =>
        Effect.sync(
          () =>
            ({
              thread: thread(),
              providerThreads: [options.caller === "self" ? provider : callerProvider],
            }) as never,
        ),
      getProjectThreadRecords: (input) =>
        Effect.sync(() => ({ ...records(), thread: thread(input.threadId) }) as never),
    }),
    Layer.mock(Sessions.ProviderSessionManagerV2)({
      get: () => Effect.sync(() => (sessionStopped ? Option.none() : Option.some(runtime))),
      isMcpCallerAttached: (input) =>
        Effect.sync(
          () =>
            attached &&
            input.threadId === callerId &&
            input.providerSessionId === callerSessionId &&
            input.providerInstanceId === instanceId &&
            input.mcpCredentialId === credentialId,
        ),
    }),
    Layer.mock(GoalStart.GoalStartDispatch)({
      observe: () => Effect.sync(startResult),
      capture: () =>
        options.failedCapture
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Synthetic read failure",
              }),
            )
          : Effect.succeed({ requireIdle: true } as never),
      start: () =>
        Effect.sync(() => {
          starts++;
          return startResult();
        }),
    }),
  );
  return {
    layer: GoalControl.layer.pipe(Layer.provide(dependencies)),
    invocation,
    setLinks: (caller: string | undefined, target: string | undefined) => {
      callerLink = caller;
      targetLink = target;
    },
    invalidateCaller: (change: string) => {
      if (change === "detached") attached = false;
      else if (change === "inactive") callerLive = false;
      else if (change === "permission") (invocation.capabilities as Set<string>).clear();
      else {
        const current = options.caller === "self" ? provider : callerProvider;
        const changed =
          change === "session"
            ? { ...current, providerSessionId: ProviderSessionId.make("changed") }
            : change === "missing-session"
              ? { ...current, providerSessionId: null }
              : change === "missing-provider"
                ? { ...current, id: ProviderThreadId.make("inactive-provider") }
                : { ...current, providerInstanceId: ProviderInstanceId.make("changed") };
        if (options.caller === "self") provider = changed;
        else callerProvider = changed;
      }
    },
    counts: () => ({ mutations: mutationCalls, starts }),
    controlCalls: () => controlCalls,
    stopSession: (stopped: boolean) => {
      sessionStopped = stopped;
    },
    holdNextControl: Effect.gen(function* () {
      const next = {
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      hold = next;
      return next;
    }),
    resumeState: (running: boolean, visible = true) => {
      active = running;
      startVisible = visible;
    },
    rebind: (change = "revision") => {
      const identity = provider.runtimeIdentity!;
      provider = { ...provider, runtimeIdentity: { ...identity, evidenceRevision: 2 } };
      if (change === "account")
        provider = {
          ...provider,
          runtimeIdentity: {
            ...identity,
            observed: {
              ...identity.observed,
              account: { status: "observed", value: "other", sourceEvent: "test" },
            },
          },
        };
      if (change === "generation")
        provider = { ...provider, runtimeIdentity: { ...identity, runtimeGeneration: "other" } };
      if (change === "missing-generation")
        provider = { ...provider, runtimeIdentity: { ...identity, runtimeGeneration: undefined } };
      if (change === "owner")
        provider = { ...provider, id: ProviderThreadId.make("other-provider") };
      if (change === "app-thread")
        provider = { ...provider, appThreadId: ThreadId.make("other-thread") };
      if (change === "session")
        provider = { ...provider, providerSessionId: ProviderSessionId.make("other-session") };
      if (change === "weak-native")
        provider = {
          ...provider,
          nativeThreadRef: { ...provider.nativeThreadRef!, strength: "weak" },
        };
      if (change === "runtime") runtime = { ...runtime };
    },
    reconcile: () => {
      goal = null;
      unknown = false;
    },
    restart: () => {
      runtime = { ...runtime };
    },
    changeBinding: () => {
      provider = {
        ...provider,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "other",
          strength: "strong",
        },
      };
    },
    mode: (mode: string) => {
      runtimeMode = mode;
    },
  };
}
const read = (service: GoalControl.GoalControl["Service"]) =>
  service.execute(scope, { threadId, action: "read" });
const mutate = (
  service: GoalControl.GoalControl["Service"],
  token: string,
  action: ThreadGoalInput["action"],
  key = "request",
  objective?: string,
) =>
  service.execute(scope, {
    threadId,
    action,
    controlToken: token,
    clientRequestId: key,
    ...(objective === undefined ? {} : { objective }),
  });

describe("agent goal controls", () => {
  it.effect.each([false, true])(
    "same-conversation rebind reconciles and replays resume with unknown=%s",
    (unknownStart) => {
      const f = fixture({ unknownStart });
      return Effect.gen(function* () {
        const service = yield* GoalControl.GoalControl;
        const before = yield* read(service);
        const first = yield* mutate(service, before.controlToken!, "resume");
        expect(first.outcome).toBe(unknownStart ? "unknown" : "accepted");
        f.rebind();
        f.resumeState(true);
        expect(yield* mutate(service, before.controlToken!, "resume")).toMatchObject({
          outcome: "stale",
        });
        const fresh = yield* read(service);
        expect(fresh.controlToken).not.toBe(before.controlToken);
        expect(fresh.reason).not.toBe("native_read_prior_mutation_unresolved");
        const replay = yield* mutate(service, fresh.controlToken!, "resume");
        expect(replay).toMatchObject({
          outcome: "accepted",
          runId: "owned-run",
          replayed: true,
          controlToken: fresh.controlToken,
        });
        expect(yield* mutate(service, before.controlToken!, "resume")).toMatchObject({
          outcome: "stale",
        });
        f.resumeState(false);
        yield* read(service);
        expect(yield* mutate(service, fresh.controlToken!, "resume")).toEqual(replay);
        expect(f.counts()).toEqual({ mutations: 0, starts: 1 });
      }).pipe(Effect.provide(f.layer));
    },
  );
  it.effect("same-conversation rebind preserves an unresolved resume fence", () => {
    const f = fixture({ unknownStart: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const before = yield* read(service);
      yield* mutate(service, before.controlToken!, "resume");
      f.rebind();
      const fresh = yield* read(service);
      expect(fresh.reason).toBe("native_read_prior_mutation_unresolved");
      expect(yield* mutate(service, fresh.controlToken!, "resume")).toMatchObject({
        outcome: "unknown",
        replayed: true,
      });
      expect(yield* mutate(service, fresh.controlToken!, "resume", "other")).toMatchObject({
        outcome: "unknown",
        reason: "prior_mutation_unresolved",
      });
      expect(f.counts().starts).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect.each([
    "account",
    "generation",
    "missing-generation",
    "owner",
    "app-thread",
    "session",
    "weak-native",
    "runtime",
    "native",
  ])("changed %s rejects the old resume key after a fresh read", (change) => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const before = yield* read(service);
      yield* mutate(service, before.controlToken!, "resume");
      if (change === "native") f.changeBinding();
      else f.rebind(change);
      const fresh = yield* read(service);
      expect(fresh.controlToken).not.toBe(before.controlToken);
      expect(yield* mutate(service, before.controlToken!, "resume")).toMatchObject({
        outcome: "stale",
      });
      expect(yield* mutate(service, fresh.controlToken!, "resume")).toMatchObject({
        outcome: "stale",
      });
      expect(f.counts().starts).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  for (const caller of ["self", "other"] as const) {
    it.effect.each(["pause", "replace", "clear", "resume"] as const)(
      `${caller} thread caller controls %s with a distinct MCP credential and replays once`,
      (action) => {
        const f = fixture({ caller, active: action !== "resume" });
        return Effect.gen(function* () {
          const service = yield* GoalControl.GoalControl;
          const state = yield* service.execute(f.invocation, { threadId, action: "read" });
          expect(state.outcome).toBe("observed");
          const input = {
            threadId,
            action,
            controlToken: state.controlToken!,
            clientRequestId: "thread-request",
            ...(action === "replace" ? { objective: "Updated objective" } : {}),
          };
          const first = yield* service.execute(f.invocation, input);
          expect(first.outcome).toBe(action === "resume" ? "accepted" : "applied");
          if (action === "pause") expect(first.goal?.status).toBe("paused");
          if (action === "replace") expect(first.goal?.objective).toBe("Updated objective");
          if (action === "clear") expect(first.goal).toBeNull();
          expect(yield* service.execute(f.invocation, input)).toEqual({ ...first, replayed: true });
          expect(f.counts()).toEqual({
            mutations: action === "resume" ? 0 : 1,
            starts: action === "resume" ? 1 : 0,
          });
        }).pipe(Effect.provide(f.layer));
      },
    );
    it.effect.each([
      "credential",
      "detached",
      "session",
      "missing-session",
      "missing-provider",
      "instance",
      "inactive",
      "permission",
      "native",
    ])(`${caller} thread caller refuses changed %s before side effects`, (change) => {
      const f = fixture({ caller });
      return Effect.gen(function* () {
        const service = yield* GoalControl.GoalControl;
        const state = yield* service.execute(f.invocation, { threadId, action: "read" });
        if (change === "native") f.changeBinding();
        else if (change !== "credential") f.invalidateCaller(change);
        const invocation =
          change === "credential"
            ? {
                ...f.invocation,
                thread: { ...f.invocation.thread!, providerSessionId: "wrong-credential" },
              }
            : f.invocation;
        for (const action of ["pause", "resume"] as const) {
          const result = yield* service
            .execute(invocation, {
              threadId,
              action,
              controlToken: state.controlToken!,
              clientRequestId: action,
            })
            .pipe(Effect.result);
          if (change === "inactive" || change === "permission") {
            expect(result._tag).toBe("Failure");
            if (result._tag === "Failure")
              expect(result.failure.code).toBe(
                change === "inactive" ? "parent_not_active" : "capability_denied",
              );
          } else {
            expect(result._tag).toBe("Success");
            if (result._tag === "Success")
              expect(["stale", "unavailable", "unsupported"]).toContain(result.success.outcome);
          }
        }
        expect(f.counts()).toEqual({ mutations: 0, starts: 0 });
      }).pipe(Effect.provide(f.layer));
    });
  }

  it.effect("pauses an active goal directly and replays the same receipt", () => {
    const f = fixture({ active: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      const first = yield* mutate(service, state.controlToken!, "pause");
      expect(first).toMatchObject({ outcome: "applied", goal: { status: "paused" } });
      expect(yield* mutate(service, state.controlToken!, "pause")).toEqual({
        ...first,
        replayed: true,
      });
      expect(f.counts()).toEqual({ mutations: 1, starts: 0 });
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("idle resume records exactly one start across retries", () => {
    const action = "resume";
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      const objective = undefined;
      expect(
        yield* mutate(service, state.controlToken!, action, "request", objective),
      ).toMatchObject({ outcome: "accepted" });
      expect(
        yield* mutate(service, state.controlToken!, action, "request", objective),
      ).toMatchObject({ outcome: "accepted", replayed: true });
      expect(f.counts()).toEqual({ mutations: 0, starts: 1 });
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("failed pre-dispatch observation does not poison later controls", () => {
    const f = fixture({ failedCapture: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      expect(yield* mutate(service, state.controlToken!, "resume")).toMatchObject({
        outcome: "unavailable",
        reason: "start_guard_unavailable",
      });
      expect(yield* mutate(service, state.controlToken!, "pause", "pause-request")).toMatchObject({
        outcome: "applied",
      });
      expect(f.counts()).toEqual({ mutations: 1, starts: 0 });
    }).pipe(Effect.provide(f.layer));
  });
  it.effect.each([false, true])(
    "replace preserves status and usage with active=%s and starts no run",
    (active) => {
      const f = fixture({ active });
      return Effect.gen(function* () {
        const service = yield* GoalControl.GoalControl;
        const state = yield* read(service);
        expect(
          yield* mutate(service, state.controlToken!, "replace", "request", "Full objective"),
        ).toMatchObject({
          outcome: "applied",
          goal: { objective: "Full objective", status: "active", tokensUsed: 42 },
        });
        expect(f.counts()).toEqual({ mutations: 1, starts: 0 });
      }).pipe(Effect.provide(f.layer));
    },
  );
  it.effect("unknown acknowledgement blocks both repeated and new mutation IDs", () => {
    const f = fixture({ active: true, unknown: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      expect(yield* mutate(service, state.controlToken!, "clear")).toMatchObject({
        outcome: "unknown",
      });
      expect(yield* mutate(service, state.controlToken!, "clear")).toMatchObject({
        outcome: "unknown",
        replayed: true,
      });
      expect(yield* mutate(service, state.controlToken!, "clear", "new-id")).toMatchObject({
        outcome: "unknown",
        reason: "prior_mutation_unresolved",
      });
      expect(f.counts().mutations).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("another authorized caller cannot bypass an unresolved native mutation", () => {
    const f = fixture({ active: true, unknown: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      yield* mutate(service, state.controlToken!, "pause");
      const other = { ...scope, requestNamespace: "another-client" };
      const observed = yield* service.execute(other, { threadId, action: "read" });
      expect(
        yield* service.execute(other, {
          threadId,
          action: "clear",
          controlToken: observed.controlToken!,
          clientRequestId: "new",
        }),
      ).toMatchObject({ outcome: "unknown", reason: "prior_mutation_unresolved" });
      expect(f.counts().mutations).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("fresh read reconciles an uncertain clear without repeating it", () => {
    const f = fixture({ active: true, unknown: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      yield* mutate(service, state.controlToken!, "clear");
      f.reconcile();
      expect(yield* read(service)).toMatchObject({ outcome: "observed", goal: null });
      expect(yield* mutate(service, state.controlToken!, "clear")).toMatchObject({
        outcome: "applied",
        reason: "reconciled_by_native_read",
        replayed: true,
      });
      expect(f.counts().mutations).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("reusing a key for a different mutation is rejected", () => {
    const f = fixture({ active: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const state = yield* read(service);
      yield* mutate(service, state.controlToken!, "pause");
      expect((yield* mutate(service, state.controlToken!, "clear").pipe(Effect.flip)).code).toBe(
        "invalid_request",
      );
      expect(f.counts().mutations).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("a target permission increase is refused before native mutation", () => {
    const f = fixture({ active: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      f.mode("approval-required");
      const limited = {
        ...scope,
        client: { ...scope.client!, access: "approval-required" as const },
      };
      const state = yield* service.execute(limited, { threadId, action: "read" });
      f.mode("full-access");
      const refused = yield* service
        .execute(limited, {
          threadId,
          action: "pause",
          controlToken: state.controlToken!,
          clientRequestId: "key",
        })
        .pipe(Effect.flip);
      expect(refused.code).toBe("runtime_mode_escalation_denied");
      expect(f.counts().mutations).toBe(0);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect.each(["restart", "changeBinding"] as const)(
    "%s invalidates old tokens without a native mutation",
    (change) => {
      const f = fixture({ active: true });
      return Effect.gen(function* () {
        const service = yield* GoalControl.GoalControl;
        const state = yield* read(service);
        f[change]();
        expect(yield* mutate(service, state.controlToken!, "pause")).toMatchObject({
          outcome: "stale",
        });
        expect(f.counts().mutations).toBe(0);
      }).pipe(Effect.provide(f.layer));
    },
  );
  it.effect.each(["client", "thread"] as const)(
    "checks the %s link before goal mutations and during revalidation",
    (kind) => {
      const f = fixture(kind === "thread" ? { caller: "other" } : {});
      f.mode("auto");
      const caller =
        kind === "thread"
          ? f.invocation
          : {
              ...scope,
              client: { sessionId: "link", label: "Peer", access: "auto" as const, linked: true },
            };
      return Effect.gen(function* () {
        const service = yield* GoalControl.GoalControl;
        f.setLinks("link", undefined);
        const state = yield* service.execute(caller, { threadId, action: "read" });
        expect(state.outcome).toBe("observed");
        const pause = (clientRequestId: string) =>
          service.execute(caller, {
            threadId,
            action: "pause",
            controlToken: state.controlToken!,
            clientRequestId,
          });
        expect((yield* pause("owner").pipe(Effect.flip)).code).toBe("capability_denied");
        f.setLinks("link", "other");
        expect((yield* pause("other").pipe(Effect.flip)).code).toBe("capability_denied");
        f.setLinks("link", "link");
        const hold = yield* f.holdNextControl;
        const pending = yield* Effect.forkChild(pause("changed"));
        yield* Deferred.await(hold.entered);
        f.setLinks("link", undefined);
        yield* Deferred.succeed(hold.release, undefined);
        expect((yield* Fiber.join(pending)).outcome).toBe("stale");
        expect(f.counts().mutations).toBe(0);
        f.setLinks("link", "link");
        expect((yield* pause("allowed")).outcome).toBe("applied");
        expect(f.counts().mutations).toBe(1);
      }).pipe(Effect.provide(f.layer));
    },
  );
  it.effect("read-only access can read but cannot mutate", () => {
    const f = fixture({ active: true });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const clientScope = { ...scope, client: { ...scope.client!, access: "read-only" as const } };
      const state = yield* service.execute(clientScope, { threadId, action: "read" });
      const refused = yield* service
        .execute(clientScope, {
          threadId,
          action: "clear",
          controlToken: state.controlToken!,
          clientRequestId: "key",
        })
        .pipe(Effect.flip);
      expect(refused.code).toBe("capability_denied");
      expect(f.counts().mutations).toBe(0);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("locks per thread: same-thread calls queue, other threads do not", () => {
    const f = fixture();
    const other = ThreadId.make("other-thread");
    const settled = (fiber: Fiber.Fiber<unknown, unknown>) =>
      Effect.gen(function* () {
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        return fiber.pollUnsafe() !== undefined;
      });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const held = yield* f.holdNextControl;
      const slow = yield* Effect.forkChild(read(service));
      yield* Deferred.await(held.entered);
      const entered = f.controlCalls();
      const sameThread = yield* Effect.forkChild(read(service));
      const otherThread = yield* Effect.forkChild(
        service.execute(scope, { threadId: other, action: "read" }),
      );
      expect(yield* settled(otherThread)).toBe(true);
      expect(yield* settled(sameThread)).toBe(false);
      expect(f.controlCalls()).toBe(entered + 1);
      yield* Deferred.succeed(held.release, undefined);
      yield* Fiber.join(slow);
      yield* Fiber.join(sameThread);
      expect(f.controlCalls()).toBe(entered + 2);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("a stopped session releases its binding when the thread is next called", () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const before = yield* read(service);
      f.stopSession(true);
      expect(yield* read(service)).toMatchObject({ reason: "session_stopped" });
      f.stopSession(false);
      // Same runtime object returns, yet the old control token no longer applies.
      expect(yield* mutate(service, before.controlToken!, "pause")).toMatchObject({
        outcome: "stale",
        reason: "read_current_goal_before_mutation",
      });
      expect(f.counts().mutations).toBe(0);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("another thread's call releases a stopped session's binding", () => {
    const f = fixture();
    const other = ThreadId.make("other-thread");
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const before = yield* read(service);
      f.stopSession(true);
      yield* service.execute(scope, { threadId: other, action: "read" });
      f.stopSession(false);
      expect(yield* mutate(service, before.controlToken!, "pause")).toMatchObject({
        outcome: "stale",
        reason: "read_current_goal_before_mutation",
      });
      expect(f.counts().mutations).toBe(0);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("keeps a released binding's request keys from becoming new mutations", () => {
    const f = fixture();
    const other = ThreadId.make("other-thread");
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      const before = yield* read(service);
      expect(yield* mutate(service, before.controlToken!, "pause", "kept")).toMatchObject({
        outcome: "applied",
      });
      f.stopSession(true);
      yield* service.execute(scope, { threadId: other, action: "read" });
      f.stopSession(false);
      const fresh = yield* read(service);
      expect(yield* mutate(service, fresh.controlToken!, "pause", "kept")).toMatchObject({
        outcome: "stale",
        reason: "goal_binding_changed",
      });
      expect(f.counts().mutations).toBe(1);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect.each(["claudeAgent", "opencode"])("%s never simulates native controls", (driver) => {
    const f = fixture({ driver });
    return Effect.gen(function* () {
      const service = yield* GoalControl.GoalControl;
      expect(yield* read(service)).toMatchObject(
        driver === "claudeAgent"
          ? { outcome: "observed", source: "claude_transcript" }
          : { outcome: "unsupported", source: "none" },
      );
      expect(yield* mutate(service, "token", "clear")).toMatchObject({ outcome: "unsupported" });
      expect(f.counts()).toEqual({ mutations: 0, starts: 0 });
    }).pipe(Effect.provide(f.layer));
  });
});

describe("goal conversation preservation", () => {
  const codex = { driver: "codex", nativeThreadRef: null };
  const message = (text: string, attachments: ReadonlyArray<unknown> = []) => ({
    text,
    attachments,
  });

  it.each(
    [undefined, null].flatMap((goal) => ["existing", null].map((nativeId) => ({ goal, nativeId }))),
  )("preserves native conversation evidence with an unproved goal: %o", ({ goal, nativeId }) => {
    expect(
      nativeConversationMustBePreserved(
        { ...codex, nativeThreadRef: { nativeId }, goal },
        message("Continue", [{}]),
      ),
    ).toBe(true);
  });

  it.each(["active", "paused", "complete", "blocked", "usage_limited", "budget_limited"])(
    "retained %s goal requires its native conversation even with attachments",
    (status) => {
      expect(
        nativeConversationMustBePreserved(
          { ...codex, goal: { status } },
          message("Continue", [{}]),
        ),
      ).toBe(true);
    },
  );

  it.each(["/compact", " /COMPACT ", "/goal resume", "  /goal   RESUME  "])(
    "requires existing native identity for maintenance: %s",
    (text) => expect(nativeConversationMustBePreserved(codex, message(text))).toBe(true),
  );

  it.each(["Continue", "/goal", "/goal pause", "/compact extra", "/goal resume extra"])(
    "permits initial native creation for a new conversation: %s",
    (text) => expect(nativeConversationMustBePreserved(codex, message(text))).toBe(false),
  );

  it("treats an attachment-bearing command as ordinary initial input", () => {
    expect(nativeConversationMustBePreserved(codex, message("/compact", [{}]))).toBe(false);
    expect(nativeConversationMustBePreserved(codex, message("/goal resume", [{}]))).toBe(false);
  });

  it("leaves other providers' continuation policy unchanged", () => {
    expect(
      nativeConversationMustBePreserved(
        {
          driver: "claudeAgent",
          nativeThreadRef: { nativeId: "existing" },
          goal: { status: "active" },
        },
        message("/compact"),
      ),
    ).toBe(false);
  });
});

describe("codex goal control", () => {
  const providerThread = {
    nativeThreadRef: { nativeId: "native", driver: "codex" },
  } as OrchestrationV2ProviderThread;
  const nativeGoal = (status = "active", objective = "Original") => ({
    threadId: "native",
    status,
    objective,
    tokensUsed: 42,
    tokenBudget: 1000,
    timeUsedSeconds: 17,
    createdAt: 10,
    updatedAt: 20,
  });
  function fixture(
    options: {
      status?: string;
      lostAck?: boolean;
      failedReadback?: boolean;
      stale?: boolean;
      mismatch?: boolean;
    } = {},
  ) {
    let goal: ReturnType<typeof nativeGoal> | null = nativeGoal(options.status);
    let mutated = false;
    let observed: OrchestrationV2ProviderGoal | null = null;
    const requests: Array<{ method: string; params: unknown }> = [];
    const request = (method: string, params: { status?: string; objective?: string }) =>
      Effect.suspend(() => {
        requests.push({ method, params });
        if (method === "thread/goal/get") {
          if (mutated && options.failedReadback) return Effect.fail("unavailable");
          return Effect.succeed({
            goal: options.mismatch && goal ? { ...goal, threadId: "foreign" } : goal,
          });
        }
        mutated = true;
        if (method === "thread/goal/clear") goal = null;
        else goal = { ...goal!, ...params };
        return options.lostAck ? Effect.fail("ack lost") : Effect.succeed({ goal });
      });
    return {
      run: (action: "read" | "pause" | "clear" | "replace", objective?: string) =>
        controlCodexGoal(
          {
            providerThread,
            action,
            ...(objective === undefined ? {} : { objective }),
            revalidate: Effect.sync(() => !(options.stale && mutated)),
          },
          {
            client: { request } as unknown as Pick<
              CodexClient.CodexAppServerClient["Service"],
              "request"
            >,
            current: Effect.succeed(true),
            beforeMutation: () => Effect.void,
            observe: (value) =>
              Effect.sync(() => {
                observed = value;
              }),
          },
        ),
      requests,
      observed: () => observed,
    };
  }

  describe("native goal control", () => {
    it.effect.each(["active", "paused", "complete", "blocked", "budgetLimited", "usageLimited"])(
      "replaces a %s objective in place without resetting usage or starting a turn",
      (status) =>
        Effect.gen(function* () {
          const f = fixture({ status });
          expect(yield* f.run("replace", "Full accepted objective")).toMatchObject({
            outcome: "applied",
            goal: {
              objective: "Full accepted objective",
              status:
                status === "budgetLimited"
                  ? "budget_limited"
                  : status === "usageLimited"
                    ? "usage_limited"
                    : status,
              tokensUsed: 42,
              timeUsedSeconds: 17,
            },
          });
          expect(f.requests.map((r) => r.method)).toEqual([
            "thread/goal/get",
            "thread/goal/set",
            "thread/goal/get",
          ]);
          expect(f.requests[1]?.params).toEqual({
            threadId: "native",
            objective: "Full accepted objective",
          });
        }),
    );
    it.effect("clear reads back null without interrupting", () =>
      Effect.gen(function* () {
        const f = fixture();
        expect(yield* f.run("clear")).toMatchObject({ outcome: "applied", goal: null });
        expect(f.requests.map((r) => r.method)).toEqual([
          "thread/goal/get",
          "thread/goal/clear",
          "thread/goal/get",
        ]);
      }),
    );
    it.effect("reconciles a lost mutation acknowledgement through readback", () =>
      Effect.gen(function* () {
        const f = fixture({ lostAck: true });
        expect(yield* f.run("pause")).toMatchObject({
          outcome: "applied",
          reason: "reconciled_after_lost_acknowledgement",
          goal: { status: "paused" },
        });
        expect(f.requests.filter((r) => r.method === "thread/goal/set")).toHaveLength(1);
      }),
    );
    it.effect("failed readback remains unknown", () =>
      Effect.gen(function* () {
        const f = fixture({ failedReadback: true });
        expect(yield* f.run("pause")).toMatchObject({
          outcome: "unknown",
          reason: "readback_failed",
        });
      }),
    );
    it.effect("a binding changed during mutation never reports applied", () =>
      Effect.gen(function* () {
        const f = fixture({ stale: true });
        expect(yield* f.run("pause")).toMatchObject({
          outcome: "unknown",
          reason: "binding_changed_after_mutation",
        });
      }),
    );
    it.effect("a foreign native goal is refused before mutation", () =>
      Effect.gen(function* () {
        const f = fixture({ mismatch: true });
        expect(yield* f.run("clear")).toMatchObject({ outcome: "stale" });
        expect(f.requests).toHaveLength(1);
      }),
    );
  });
});

describe("goal stop target", () => {
  const id = ProviderThreadId.make("goal-owner");
  const run = { providerThreadId: id, status: "completed" } as OrchestrationV2Run;
  const owner = {
    id,
    driver: ProviderDriverKind.make("codex"),
    providerSessionId: ProviderSessionId.make("goal-session"),
    nativeThreadRef: { nativeId: "native-goal", driver: ProviderDriverKind.make("codex") },
  } as OrchestrationV2ProviderThread;

  it("retains Stop delivery to the current native goal owner after turn completion", () => {
    assert.isTrue(hasRetainedGoalStopTarget(run, [owner], id));
  });
  it("does not infer a goal owner from a sibling, unloaded binding, or another provider", () => {
    assert.isFalse(hasRetainedGoalStopTarget(undefined, [owner], id));
    assert.isFalse(hasRetainedGoalStopTarget(run, [owner], ProviderThreadId.make("sibling")));
    assert.isFalse(hasRetainedGoalStopTarget(run, [{ ...owner, providerSessionId: null }], id));
    assert.isFalse(hasRetainedGoalStopTarget(run, [{ ...owner, nativeThreadRef: null }], id));
    assert.isFalse(
      hasRetainedGoalStopTarget(run, [{ ...owner, driver: ProviderDriverKind.make("claude") }], id),
    );
  });

  it.each(["queued", "preparing", "starting"] as const)(
    "does not revive a historical provider turn for a %s run",
    (status) => {
      assert.isFalse(hasRetainedGoalStopTarget({ ...run, status }, [owner], id));
    },
  );
});
