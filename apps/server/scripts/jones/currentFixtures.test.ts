/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Native custody fixtures allocate UUIDs before runtime acquisition and report retained scratch synchronously after teardown.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeConsole from "node:console";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Custody checks require native device/inode observations and raw SQLite header reads.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind canonical fixture paths synchronously before runtime acquisition.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import { describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { produceCurrentFixture } from "./currentFixtures.ts";
import type { CurrentFixtureOptions, CurrentProductionResult } from "./currentFixtures.ts";
import {
  disposeOwnedRoot,
  validateSyntheticFixture,
  syntheticFixtureReceiptSha256,
} from "../../../../scripts/jones/performance/guard.mjs";
import {
  fixtureCustodyReceipt,
  withClosedSyntheticFixture,
} from "../../../../scripts/jones/performance/fixtures.mjs";
import { currentDatabaseSource } from "../../../../scripts/jones/performance/sources.mjs";

type WorkerExit = { readonly writer: boolean; exitCode?: number };
const observedWorkers = vi.hoisted(() => new Map<string, WorkerExit[]>());

// The production connection lives in workers, whose native closes run in separate isolates.
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class ObservedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      const data: { filename?: unknown; readOnly?: unknown } | undefined = args[1]?.workerData;
      const workers =
        typeof data?.filename === "string" ? observedWorkers.get(data.filename) : undefined;
      if (workers === undefined) return;
      const observation: WorkerExit = { writer: data?.readOnly === false };
      workers.push(observation);
      this.once("exit", (code) => {
        observation.exitCode = code;
      });
    }
  }
  return { ...actual, Worker: ObservedWorker };
});

const worktree = NodeFS.realpathSync(NodePath.resolve(import.meta.dirname, "../../../.."));
async function invocation<A>(
  use: (
    options: CurrentFixtureOptions,
    observe: (result: CurrentProductionResult<unknown>) => void,
  ) => Promise<A>,
) {
  const source = currentDatabaseSource(worktree);
  const parent = NodeFS.mkdtempSync(
    NodePath.join(NodePath.dirname(worktree), ".current-fixture-test-"),
  );
  const identity = NodeFS.lstatSync(parent);
  let unknown = false;
  const results: CurrentProductionResult<unknown>[] = [];
  const options: CurrentFixtureOptions = {
    parentPath: parent,
    childName: "fixture",
    producer: "current-v2",
    databaseSource: source,
    binding: {
      repository: source.repository,
      sourceRevision: source.sourceRevision,
      taskRef: "jones-salvage-fixtures",
      runId: NodeCrypto.randomUUID(),
    },
    policy: {
      homePath: parent,
      worktreePaths: [worktree],
      protectedPaths: [],
      maxFiles: 32,
      maxFileBytes: 32 * 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
      maxReceiptBytes: 24 * 1024,
    },
  };
  try {
    return await use(options, (result) => results.push(result));
  } catch (error) {
    const evidence = (
      error as {
        evidence?: {
          cleanup?: { outcome?: string };
          childReceipt?: { closed: boolean; reaped: boolean; outcome: string };
          receipt?: { closure?: { completed: boolean } };
        };
      }
    ).evidence;
    if (
      evidence?.cleanup?.outcome === "retained" &&
      (!evidence.childReceipt?.closed ||
        !evidence.childReceipt.reaped ||
        evidence.childReceipt.outcome === "unknown" ||
        !evidence.receipt?.closure?.completed)
    )
      unknown = true;
    throw error;
  } finally {
    for (const result of results) {
      if (!result.closeKnown || disposeOwnedRoot(result.owner).outcome !== "complete")
        unknown = true;
    }
    const current = NodeFS.lstatSync(parent);
    if (
      !unknown &&
      current.dev === identity.dev &&
      current.ino === identity.ino &&
      !current.isSymbolicLink()
    )
      NodeFS.rmSync(parent, { recursive: true });
    // oxlint-disable-next-line effecttsgo/global-console -- Preserve retained-root evidence without a manual test runtime.
    else NodeConsole.error(`fixture test scratch retained: ${parent}`);
  }
}

describe("receiving V2 synthetic fixtures", () => {
  it.each(["health-offline-delete", "benchmark-wal"] as const)(
    "seeds coherent V2 history and closes %s with observed durability",
    async (profile) => {
      await invocation(async (options, observe) => {
        const lifetime: string[] = [];
        const databasePath = NodePath.join(options.parentPath, options.childName, "statev2.sqlite");
        const workers: WorkerExit[] = [];
        observedWorkers.set(databasePath, workers);
        let recordLifetime = false;
        let workersExitedBeforeMaintenance = true;
        const nativeClose = NodeSqlite.DatabaseSync.prototype.close;
        const nativePrepare = NodeSqlite.DatabaseSync.prototype.prepare;
        const close = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "close")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync) {
            nativeClose.call(this);
            if (recordLifetime) lifetime.push("closed");
          });
        const prepare = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (
              recordLifetime &&
              (sql === "PRAGMA wal_checkpoint(TRUNCATE)" || sql === "PRAGMA journal_mode=DELETE")
            ) {
              workersExitedBeforeMaintenance &&=
                workers.length > 0 && workers.every(({ exitCode }) => exitCode !== undefined);
              lifetime.push(sql);
            }
            return nativePrepare.call(this, sql);
          });
        let result: CurrentProductionResult<void>;
        try {
          result = await produceCurrentFixture({ ...options, profile }, () => {
            recordLifetime = true;
          });
          observe(result);
        } finally {
          observedWorkers.delete(databasePath);
          prepare.mockRestore();
          close.mockRestore();
        }
        NodeAssert.equal(result.error, undefined);
        NodeAssert.deepEqual(
          workers.filter(({ writer }) => writer).map(({ exitCode }) => exitCode),
          [0],
        );
        NodeAssert.ok(workers.every(({ exitCode }) => exitCode !== undefined));
        NodeAssert.ok(workersExitedBeforeMaintenance);
        NodeAssert.deepEqual(
          lifetime,
          profile === "health-offline-delete"
            ? ["PRAGMA wal_checkpoint(TRUNCATE)", "PRAGMA journal_mode=DELETE", "closed"]
            : [],
        );
        NodeAssert.equal(result.closeKnown, true);
        NodeAssert.equal(result.receipt?.schema, "jones-performance-fixture/v2");
        NodeAssert.equal(result.receipt?.producer, "current-v2");
        NodeAssert.deepEqual(result.receipt?.databaseSource, options.databaseSource);
        NodeAssert.equal(result.capture?.tables.orchestration_v2_projection_threads?.count, 2);
        NodeAssert.equal(result.capture?.tables.orchestration_v2_projection_runs?.count, 6);
        NodeAssert.equal(result.capture?.tables.orchestration_v2_projection_messages?.count, 12);
        // Receiving V2 commands use the shared application receipt table.
        NodeAssert.equal(result.capture?.tables.orchestration_v2_command_receipts?.count, 0);
        NodeAssert.equal(result.capture?.tables.orchestration_command_receipts?.count, 9);
        NodeAssert.deepEqual(result.capture?.commandReceipts, {
          total: 9,
          project: 1,
          thread: 8,
          replayed: 9,
          invalidEventLinks: 0,
        });
        NodeAssert.equal(result.capture?.tables.orchestration_events?.count, 21);
        NodeAssert.deepEqual(result.capture?.ledgers.jones_sql_migrations, [
          { id: 1, name: "WorktreeOwnershipLeases" },
          { id: 2, name: "ProjectionThreadRuntimeIdentity" },
          { id: 3, name: "NativeCreationIntents" },
          { id: 4, name: "NativeCreationCommandIdentities" },
          { id: 5, name: "WorkstreamsNativeAttempts" },
          { id: 6, name: "WorkstreamsProviderEnrollments" },
          { id: 100, name: "NativeCreationExecution" },
          { id: 101, name: "NativeWorkspacePreparation" },
          { id: 102, name: "ImportedHistoryChoices" },
          { id: 103, name: "RuntimeStop" },
          { id: 104, name: "DeletionAdmission" },
          { id: 105, name: "UpstreamReferenceIsolation" },
          { id: 106, name: "PlannedUpdateContinuity" },
          { id: 107, name: "WorkstreamsSettlementProofs" },
          { id: 108, name: "PhysicalProcessEvidence" },
          { id: 109, name: "OrdinaryCheckoutLifecycle" },
          { id: 110, name: "ThreadLookupIndexes" },
          { id: 111, name: "ClientSettlementCommands" },
          { id: 112, name: "ClientLaunchRequests" },
          { id: 114, name: "SelfSettlementProjectItems" },
          { id: 115, name: "ScheduledWebhookPendingRuns" },
          { id: 116, name: "RemoteAdmission" },
          { id: 117, name: "RemoteDelegationIntents" },
          { id: 118, name: "RemoteAdmissionIntegration" },
          { id: 119, name: "PeerEnvironmentLinks" },
          { id: 120, name: "SettlementRestores" },
          { id: 121, name: "RemoteTaskObservations" },
          { id: 122, name: "ThreadLinks" },
          { id: 123, name: "WorkspaceLifecycle" },
          { id: 124, name: "TaskContinuations" },
          { id: 129, name: "CodexFailover" },
          { id: 130, name: "ThreadTitleRefinement" },
          { id: 132, name: "OwnerSelections" },
          { id: 133, name: "ThreadResultDependencies" },
          { id: 134, name: "GoalContinuity" },
          { id: 135, name: "IdleWorktreeAdmission" },
          { id: 136, name: "WorkspaceProvenance" },
          { id: 137, name: "NativeCreationLeaseRenewal" },
          { id: 138, name: "WorkspaceRetirement" },
          { id: 139, name: "ConversationWorkspace" },
          { id: 140, name: "WorkstreamsNative" },
          { id: 141, name: "WorkstreamsSourceEnrollments" },
          { id: 142, name: "WorkstreamsRollupAttempts" },
          { id: 143, name: "WorkstreamsPeerSessionPins" },
          { id: 144, name: "WorkstreamsMemberBindings" },
          { id: 145, name: "WorkstreamsForwardReceipts" },
          { id: 146, name: "SettlementOriginRetention" },
          { id: 147, name: "QueueHolds" },
          { id: 148, name: "NativeExecutionProcessCustody" },
          { id: 149, name: "OrdinaryCheckoutProcessCustody" },
          { id: 150, name: "AuthSessionClientMetadata" },
          { id: 151, name: "WorkspaceRuntimeUses" },
          { id: 152, name: "PeerLinksAdoption" },
          { id: 153, name: "PersonalWorkstreams" },
          { id: 154, name: "StartRefusals" },
          { id: 155, name: "PeerWakeObligations" },
          { id: 156, name: "WorkspaceDutyLifetimes" },
          { id: 157, name: "RemoteAdmissionReview" },
          { id: 158, name: "WorkstreamAutoRoute" },
          { id: 159, name: "WorkstreamLifecycleRevision" },
          { id: 160, name: "WorkstreamSnooze" },
          { id: 161, name: "WorkstreamNameIcons" },
          { id: 162, name: "OrdinaryPreparation" },
          { id: 163, name: "RemoteSendReceipts" },
          { id: 164, name: "LegacyBootstrap" },
          { id: 165, name: "RequestManagement" },
          { id: 166, name: "TaskFolderTeardown" },
          { id: 167, name: "WorkflowAgentJournal" },
          { id: 168, name: "PersonalWorkstreamFleet" },
          { id: 169, name: "PreparedStartCheckouts" },
          { id: 170, name: "DiscardedSteerBatches" },
          { id: 171, name: "WakeSteerOutcomes" },
          { id: 172, name: "DelegatedLaunchFences" },
          { id: 173, name: "TaskOwnedStops" },
          { id: 174, name: "TaskStopAttempts" },
          { id: 175, name: "ProjectRootRecovery" },
          { id: 176, name: "AutoAccountBindings" },
          { id: 177, name: "DirectRemoteChildSends" },
          { id: 178, name: "RemoteAdmissionQuestionAnswers" },
          { id: 179, name: "ThreadLinkMirrorRevision" },
          { id: 180, name: "PeerLinkSourceReadGrants" },
          { id: 181, name: "SlotPools" },
          { id: 182, name: "WorkstreamRoutedUnseen" },
          { id: 183, name: "UserResponseRequestCancellations" },
          { id: 184, name: "WorktreePublish" },
          { id: 185, name: "DispatcherSlots" },
          { id: 186, name: "IngressProvenanceGuardHolds" },
          { id: 187, name: "AccountRoutingPolicies" },
          { id: 188, name: "AccountRoutingProvenance" },
          { id: 189, name: "DispatcherFailover" },
          { id: 190, name: "UsageLimitRecovery" },
          { id: 191, name: "HistoryMirrorControlPlane" },
          { id: 192, name: "UnreleasedWorkspaceClaims" },
          { id: 193, name: "LinkedSendOrigins" },
          { id: 194, name: "LinkedSendRejections" },
          { id: 195, name: "WorkstreamAlwaysShow" },
          { id: 196, name: "ThreadChecklists" },
          { id: 197, name: "IngressProvenanceThreadIndex" },
          { id: 198, name: "RemoteDelegationTaskIndex" },
          { id: 199, name: "ThreadChecklistsMulti" },
          { id: 200, name: "WorkstreamDescriptions" },
          { id: 201, name: "ReactiveAccountLimits" },
          { id: 202, name: "SidebarProfiles" },
          { id: 205, name: "RemoteDelegationKeyIndexes" },
          { id: 206, name: "DispatcherRecoveries" },
          { id: 207, name: "DispatcherRuns" },
          { id: 208, name: "ScheduledTaskMainStatus" },
          { id: 212, name: "ClaudeBillingReadings" },
          { id: 213, name: "ClaudeAccountLinks" },
          { id: 216, name: "SelfSettlementAnswers" },
          { id: 217, name: "ThreadChecklistDetails" },
          { id: 218, name: "UnofferedClaudePrompts" },
          { id: 219, name: "BulletproofTimers" },
          { id: 221, name: "SidebarProfileIcons" },
          { id: 222, name: "AnswerRecovery" },
          { id: 223, name: "RefusedStarts" },
          { id: 224, name: "ThreadChecklistSubtasks" },
          { id: 225, name: "ErrorDesk" },
          { id: 226, name: "ErrorDeskFixes" },
          { id: 227, name: "ErrorDeskFixers" },
          { id: 228, name: "CodexGoalRestarts" },
          { id: 229, name: "MessageAccountChoices" },
        ]);
        NodeAssert.equal(result.capture?.integrity.ok, true);
        NodeAssert.equal(result.capture?.foreignKeys.violations, 0);
        NodeAssert.equal(result.capture?.profile.productionObservations.length, 5);
        NodeAssert.ok(
          result.capture?.profile.productionObservations.every(
            (observation) => observation.pragmas.journal_mode === "wal",
          ),
        );
        NodeAssert.equal(result.capture?.runtime.pragmas.journal_mode, "wal");
        NodeAssert.equal(result.capture?.runtime.pragmas.foreign_keys, 1);
        NodeAssert.equal(result.capture?.runtime.pragmas.busy_timeout, 5000);
        // The server WAL limit follows upstream at 128 MiB.
        NodeAssert.equal(result.capture?.runtime.pragmas.journal_size_limit, 128 * 1024 * 1024);
        NodeAssert.ok(result.receipt);
        const custody = fixtureCustodyReceipt(result.receipt);
        const validated = await validateSyntheticFixture({
          receipt: custody,
          expectedReceiptSha256: syntheticFixtureReceiptSha256(custody),
          expectedBinding: options.binding,
          policy: options.policy,
        });
        const header = NodeFS.readFileSync(validated.canonicalPath).subarray(0, 100);
        NodeAssert.equal(header[18], profile === "health-offline-delete" ? 1 : 2);
        NodeAssert.equal(header[19], profile === "health-offline-delete" ? 1 : 2);
        if (profile === "health-offline-delete") {
          NodeAssert.deepEqual(result.capture?.profile.maintenance?.sidecars, {
            wal: false,
            shm: false,
            journal: false,
          });
          for (const suffix of ["-wal", "-shm", "-journal"]) {
            NodeAssert.equal(NodeFS.existsSync(`${validated.canonicalPath}${suffix}`), false);
          }
          const db = new NodeSqlite.DatabaseSync(validated.canonicalPath, { readOnly: true });
          try {
            NodeAssert.deepEqual(
              db
                .prepare("PRAGMA integrity_check")
                .all()
                .map((row) => Object.values(row)[0]),
              ["ok"],
            );
          } finally {
            db.close();
          }
        } else {
          NodeAssert.equal(result.capture?.profile.maintenance, undefined);
        }
      });
    },
  );
  it("oversized recipes refuse before allocating a fixture root", async () => {
    await invocation(async (options) => {
      for (const recipe of [
        { historyTurns: 257 },
        { threads: 17 },
        { threads: 16, historyTurns: 256, payloadBytes: 65536 },
      ]) {
        await NodeAssert.rejects(
          produceCurrentFixture({ ...options, recipe }, () => undefined),
          { code: "invalid_recipe" },
        );
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.join(options.parentPath, options.childName)),
          false,
        );
      }
    });
  });
  it("callback failure closes the database and preserves the original error", async () => {
    await invocation(async (options, observe) => {
      const original = new Error("deliberate synthetic callback failure");
      const result = await produceCurrentFixture(options, () => {
        throw original;
      });
      observe(result);
      NodeAssert.equal(result.error, original);
      NodeAssert.equal(result.closeKnown, true);
      NodeAssert.equal(result.receipt, undefined);
    });
  });
  it("cancellation closes acquired resources before cleanup", async () => {
    await invocation(async (options, observe) => {
      const cancellation = new AbortController();
      const result = await produceCurrentFixture(
        { ...options, signal: cancellation.signal },
        async (context) => {
          cancellation.abort();
          await context.run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql`SELECT 1`;
            }),
          );
        },
      );
      observe(result);
      NodeAssert.ok(result.error);
      NodeAssert.equal(result.closeKnown, true);
    });
  });
  it("abort interrupts an active effect and waits for its finalizer before closing", async () => {
    await invocation(async (options, observe) => {
      const cancellation = new AbortController();
      let effectStarted = false;
      let effectFinalized = false;
      let admittedAfterAbort = false;
      const result = await produceCurrentFixture(
        { ...options, signal: cancellation.signal },
        async (context) => {
          let acknowledgeStarted: () => void = () => {};
          const started = new Promise<void>((resolve) => {
            acknowledgeStarted = resolve;
          });
          const pending = context.run(
            Effect.sync(() => {
              effectStarted = true;
              acknowledgeStarted();
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  effectFinalized = true;
                }),
              ),
            ),
          );
          void pending.catch(() => {});
          await started;
          const reason = new Error("synthetic fixture cancellation");
          cancellation.abort(reason);
          await NodeAssert.rejects(
            context.run(
              Effect.sync(() => {
                admittedAfterAbort = true;
              }),
            ),
            reason,
          );
          await pending;
        },
      );
      observe(result);
      NodeAssert.ok(result.error);
      NodeAssert.equal(effectStarted, true);
      NodeAssert.equal(effectFinalized, true);
      NodeAssert.equal(admittedAfterAbort, false);
      NodeAssert.equal(result.closeKnown, true);
      NodeAssert.equal(result.receipt, undefined);
    });
  });
  it("raw consumer report retains its known closed fixture", async () => {
    await invocation(async (options) => {
      const rawReport = { schema: "jones.sqlite-health/v1", outcome: "passed" } as const;
      await NodeAssert.rejects(
        // @ts-expect-error A raw diagnostic report cannot acknowledge fixture release.
        withClosedSyntheticFixture(options, () => rawReport),
        (error: unknown) => {
          const failure = error as {
            code?: string;
            evidence?: {
              cleanup?: { outcome?: string; reason?: string };
              childReceipt?: { closed: boolean; reaped: boolean };
            };
          };
          NodeAssert.equal(failure.code, "invalid_consumer_outcome");
          NodeAssert.equal(failure.evidence?.cleanup?.outcome, "retained");
          NodeAssert.equal(failure.evidence?.cleanup?.reason, "invalid_consumer_outcome");
          NodeAssert.equal(failure.evidence?.childReceipt?.closed, true);
          NodeAssert.equal(failure.evidence?.childReceipt?.reaped, true);
          return true;
        },
      );
    });
  });
  it("closed current fixture releases only through matching typed consumer acknowledgment", async () => {
    await invocation(async (options) => {
      const result = await withClosedSyntheticFixture(options, (context) => {
        NodeAssert.equal(context.childReceipt.closed, true);
        NodeAssert.equal(context.childReceipt.reaped, true);
        NodeAssert.equal(context.receipt.schema, "jones-performance-fixture/v2");
        return {
          schema: "jones-performance-fixture-consumer/v1",
          fixtureReceiptSha256: context.receiptSha256,
          disposition: "release",
          value: context.capture.integrity.ok,
        };
      });
      NodeAssert.equal(result.value, true);
      NodeAssert.equal(result.cleanup.outcome, "complete");
      NodeAssert.equal(result.cleanup.absent, true);
    });
  });
});
