/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { expect, it } from "@effect/vitest";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderRuntimeObservation } from "./ProviderThreadRuntimeObservation.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { unusedCorePorts } from "../../testing/UnusedCorePorts.testkit.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";

it.effect.each(["starting", "running"] as const)(
  "does not restore working for a nonresident %s runtime at the service seam",
  (status) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("synthetic:fleet-activity");
      let pendingRuntimeRequest: OrchestrationV2ThreadShell["pendingRuntimeRequest"] = null;
      let native: ProviderRuntimeObservation = {
        status: "unknown",
        reason: "runtime_not_resident",
      };
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              activeProviderThreadId: ProviderThreadId.make("synthetic:provider"),
              activityRunStatus: status,
              archivedAt: null,
              deletedAt: null,
              interactionMode: "default",
              pendingRuntimeRequest,
              hasActionableProposedPlan: false,
              latestRunCompletedAt: null,
            } as OrchestrationV2ThreadShell),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          observeThreadActivity: () => Effect.succeed(native),
        }),
        ServerSettings.layerTest(),
        CommandReceiptStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        const observe = service.observeThreadActivity;
        if (observe === undefined) return yield* Effect.die("Missing activity read method");
        expect(yield* observe(threadId)).toEqual({
          foreground: null,
          background: null,
          backgroundStatus: "known",
          reason: "runtime_not_resident",
        });
        for (const [kind, foreground] of [
          ["command", "waiting_approval"],
          ["user_input", "waiting_input"],
        ] as const) {
          pendingRuntimeRequest = { kind } as NonNullable<
            OrchestrationV2ThreadShell["pendingRuntimeRequest"]
          >;
          expect((yield* observe(threadId)).foreground).toBe(foreground);
        }
        pendingRuntimeRequest = null;
        native = { status: "unknown", reason: "native_activity_unsupported" };
        expect((yield* observe(threadId)).foreground).toBe("working");
        native = {
          status: "working",
          backgroundCoverage: "complete",
          observedAt: DateTime.formatIso(yield* DateTime.now),
          binding: {
            threadId,
            providerThreadId: ProviderThreadId.make("synthetic:provider"),
            providerSessionId: ProviderSessionId.make("synthetic:session"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            nativeThreadId: "synthetic-native",
            runtimeGeneration: "synthetic-generation",
          },
        };
        expect((yield* observe(threadId)).foreground).toBe("working");
      }).pipe(Effect.provide(ThreadManagementService.layer.pipe(Layer.provide(dependencies))));
    }),
);

it.effect(
  "preloadedShell skips shell reads without a live native probe and re-reads after a live probe for binding and staleness guards",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("synthetic:preloaded-activity");
      let shellReads = 0;
      let sessionProbes = 0;
      let activeProviderThreadId = ProviderThreadId.make("synthetic:provider-a");
      let native: ProviderRuntimeObservation = {
        status: "unknown",
        reason: "runtime_not_resident",
      };
      const baseShell = (
        overrides: Partial<OrchestrationV2ThreadShell> = {},
      ): OrchestrationV2ThreadShell =>
        ({
          id: threadId,
          activeProviderThreadId,
          activityRunStatus: "running",
          archivedAt: null,
          deletedAt: null,
          interactionMode: "default",
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          latestRunCompletedAt: null,
          ...overrides,
        }) as OrchestrationV2ThreadShell;
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          getThreadShell: () =>
            Effect.sync(() => {
              shellReads++;
              return baseShell();
            }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          observeThreadActivity: () =>
            Effect.sync(() => {
              sessionProbes++;
              return native;
            }),
        }),
        ServerSettings.layerTest(),
        CommandReceiptStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        const observe = service.observeThreadActivity!;

        // Nonresident / unknown native probe with preloadedShell performs 0 getThreadShell reads.
        expect(yield* observe(threadId, { preloadedShell: baseShell() })).toEqual({
          foreground: null,
          background: null,
          backgroundStatus: "known",
          reason: "runtime_not_resident",
        });
        expect(shellReads).toBe(0);
        expect(sessionProbes).toBe(1);

        // Unsupported native probe preserves recorded foreground with 0 getThreadShell reads.
        native = { status: "unknown", reason: "native_activity_unsupported" };
        expect((yield* observe(threadId, { preloadedShell: baseShell() })).foreground).toBe(
          "working",
        );
        expect(shellReads).toBe(0);

        // Archived preloadedShell returns immediately without shell reads or session probes.
        const probesBeforeArchive = sessionProbes;
        expect(
          yield* observe(threadId, {
            preloadedShell: baseShell({ archivedAt: yield* DateTime.now }),
          }),
        ).toEqual({
          foreground: null,
          background: null,
          backgroundStatus: "known",
        });
        expect(shellReads).toBe(0);
        expect(sessionProbes).toBe(probesBeforeArchive);

        // Live native probe MUST re-read current shell so runtime_binding_changed stays exact.
        const preloaded = baseShell();
        activeProviderThreadId = ProviderThreadId.make("synthetic:provider-b");
        native = {
          status: "working",
          backgroundCoverage: "complete",
          observedAt: DateTime.formatIso(yield* DateTime.now),
          binding: {
            threadId,
            providerThreadId: ProviderThreadId.make("synthetic:provider-a"),
            providerSessionId: ProviderSessionId.make("synthetic:session"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            nativeThreadId: "synthetic-native",
            runtimeGeneration: "synthetic-generation",
          },
        };
        expect(yield* observe(threadId, { preloadedShell: preloaded })).toMatchObject({
          foreground: null,
          background: null,
          backgroundStatus: "unknown",
          reason: "runtime_binding_changed",
        });
        expect(shellReads).toBe(1);

        // Live native probe whose observedAt predates sampledAt still flags native_activity_stale.
        native = {
          ...native,
          observedAt: "1969-12-31T23:59:59.000Z",
          binding: { ...native.binding, providerThreadId: activeProviderThreadId },
        };
        expect(yield* observe(threadId, { preloadedShell: baseShell() })).toMatchObject({
          foreground: null,
          background: null,
          backgroundStatus: "unknown",
          reason: "native_activity_stale",
        });
        expect(shellReads).toBe(2);
      }).pipe(Effect.provide(ThreadManagementService.layer.pipe(Layer.provide(dependencies))));
    }),
);
