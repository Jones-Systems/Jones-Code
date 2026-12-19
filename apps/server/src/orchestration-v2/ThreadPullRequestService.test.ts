import {
  CheckpointId,
  GitManagerError,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderError,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { SourceControlRateLimitPausedError } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import {
  asBackgroundGitWork,
  dependencies as gitDependencies,
  makeFixture as makeGitFixture,
} from "../jones/git/backgroundGitAdmission.fixture.ts";
import * as ThreadMetadataReads from "../jones/orchestration/threadMetadataReads.ts";
import { unusedCorePorts } from "../jones/testing/UnusedCorePorts.testkit.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { EventId } from "@t3tools/contracts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadPullRequestService from "./ThreadPullRequestService.ts";

describe("ThreadPullRequestServiceV2 reads", () => {
  const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
  const threadShell = (id: string): OrchestrationV2ThreadShell => {
    const threadId = ThreadId.make(id);
    return {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      activeRunId: null,
      latestRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
  };

  it.effect("does not sweep branch pull requests while no client is connected", () =>
    Effect.gen(function* () {
      // Polling active branches without a connected client wastes GitHub requests.
      const thread = { ...threadShell("idle-branch-thread"), branch: "feature/idle" };
      const project: OrchestrationProjectShell = {
        id: thread.projectId,
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const activation = yield* Deferred.make<void>();
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const turnLookup = yield* Deferred.make<void>();
      const lookups: Array<{ readonly refresh: boolean }> = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          streamDomainEvents: Stream.fromQueue(domainEvents),
          getThreadEventSequence: () => Effect.succeed(1),
        }),
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: () => Effect.succeed({ snapshotSequence: 1, threads: [thread] }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: (_input, options) =>
            Effect.gen(function* () {
              const refresh = options?.refresh ?? false;
              lookups.push({ refresh });
              if (refresh) yield* Deferred.succeed(turnLookup, undefined);
              return null;
            }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Effect.void,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/project",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/project.git",
              },
              provider: SourceControlProviderKind.make("github"),
              owner: "acme",
              name: "project",
            }),
        }),
        // No client holds an activity lease.
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
          shouldRunOpportunisticWork: Effect.succeed(false),
        }),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);

        // A finished turn still discovers the pull request for its branch.
        yield* Queue.offer(domainEvents, {
          type: "checkpoint.captured",
          threadId: thread.id,
        } as OrchestrationV2DomainEvent);
        yield* Deferred.await(turnLookup);
        yield* service.drain;
        const lookupsBeforeIdle = lookups.length;

        yield* TestClock.adjust("10 minutes");
        yield* service.drain;

        expect(lookups.slice(lookupsBeforeIdle)).toEqual([]);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect("refreshes linked-thread readers at most every 10s while activity reorders them", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "acme/web",
        number: 7,
        url: "https://github.com/acme/web/pull/7",
        source: "agent",
      };
      const linked = (id: string) =>
        ({
          type: "thread.pull-request-synced",
          threadId: ThreadId.make(id),
          payload: { ...threadShell(id), pullRequests: [link] },
        }) as unknown as OrchestrationV2DomainEvent;
      const activity = (id: string, second: number) =>
        ({
          type: "message.updated",
          threadId: ThreadId.make(id),
          occurredAt: DateTime.makeUnsafe(`2026-09-20T00:00:${String(second).padStart(2, "0")}Z`),
        }) as unknown as OrchestrationV2DomainEvent;
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const notified = yield* Queue.unbounded<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          streamDomainEvents: Stream.fromQueue(domainEvents),
        }),
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
        Layer.mock(GitManager.GitManager)({}),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Queue.offer(notified, undefined).pipe(Effect.asVoid),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunOpportunisticWork: Effect.succeed(false),
        }),
        Layer.succeed(ServerActivation.ServerActivation, undefined),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();

        yield* Queue.offerAll(domainEvents, [linked("a"), linked("b"), activity("a", 1)]);
        yield* Queue.takeN(notified, 3);
        // Two turns on threads linked to one pull request swap its top thread on every event.
        yield* Queue.offerAll(
          domainEvents,
          Array.from({ length: 20 }, (_, index) => activity(index % 2 ? "a" : "b", index + 2)),
        );
        // A link change still refreshes at once, and marks the burst as processed.
        yield* Queue.offer(domainEvents, linked("c"));
        yield* Queue.take(notified);
        expect(yield* Queue.size(notified)).toBe(0);

        yield* TestClock.adjust("10 seconds");
        yield* Queue.take(notified);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(notified)).toBe(0);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect("looks up a finished turn's branch once for all its turn-end events", () =>
    Effect.gen(function* () {
      const thread = { ...threadShell("turn-end-thread"), branch: "t3/turn-end" };
      const otherThread = {
        ...threadShell("other-turn-end-thread"),
        branch: "t3/other-turn-end",
      };
      const project: OrchestrationProjectShell = {
        id: thread.projectId,
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      // A turn end commits its checkpoints and the run's end together. The queued
      // non-refresh request ahead of them must still become a refresh when they join it.
      const turnEnd = [
        { type: "thread.metadata-updated", threadId: thread.id, payload: thread },
        { type: "checkpoint.captured", threadId: thread.id },
        { type: "checkpoint.captured", threadId: thread.id },
        { type: "run.updated", threadId: thread.id, payload: { status: "completed" } },
        { type: "checkpoint.captured", threadId: otherThread.id },
        { type: "run.updated", threadId: otherThread.id, payload: { status: "completed" } },
      ] as Array<OrchestrationV2DomainEvent>;
      // Arrives during the thread's own lookup, which may already have read the old host state.
      const duringLookup = [
        { type: "checkpoint.captured", threadId: thread.id },
        { type: "thread.metadata-updated", threadId: thread.id, payload: thread },
      ] as unknown as Array<OrchestrationV2DomainEvent>;
      const activation = yield* Deferred.make<void>();
      const sweepStarted = yield* Deferred.make<void>();
      const turnEndQueued = yield* Deferred.make<void>();
      const lookupStarted = yield* Deferred.make<void>();
      const followUpQueued = yield* Deferred.make<void>();
      const lookups: Array<{ readonly branch: string; readonly refresh: boolean }> = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          // The batch arrives while the worker is busy with the startup sweep.
          streamDomainEvents: Stream.fromEffect(Deferred.await(sweepStarted)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromIterable(turnEnd)),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(turnEndQueued, undefined)).pipe(Stream.drain),
            ),
            Stream.concat(Stream.fromEffect(Deferred.await(lookupStarted)).pipe(Stream.drain)),
            Stream.concat(Stream.fromIterable(duringLookup)),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(followUpQueued, undefined)).pipe(Stream.drain),
            ),
            Stream.concat(Stream.never),
          ),
          getThreadEventSequence: () => Effect.succeed(1),
        }),
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: (query) =>
            Effect.succeed({
              snapshotSequence: 1,
              threads: [thread, otherThread].filter(
                (candidate) =>
                  query?.threadIds === undefined || query.threadIds.includes(candidate.id),
              ),
            }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: (input, options) =>
            Effect.gen(function* () {
              lookups.push({ branch: input.branch, refresh: options?.refresh ?? false });
              if (!(yield* Deferred.isDone(turnEndQueued))) {
                yield* Deferred.succeed(sweepStarted, undefined);
                yield* Deferred.await(turnEndQueued);
              } else if (
                input.branch === thread.branch &&
                !(yield* Deferred.isDone(followUpQueued))
              ) {
                yield* Deferred.succeed(lookupStarted, undefined);
                yield* Deferred.await(followUpQueued);
              }
              return null;
            }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Effect.void,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/project",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/project.git",
              },
              provider: SourceControlProviderKind.make("github"),
              owner: "acme",
              name: "project",
            }),
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
          shouldRunOpportunisticWork: Effect.succeed(false),
        }),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Deferred.await(followUpQueued);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      // The startup sweep, one refresh lookup per thread for its turn-end batch, then one
      // follow-up refresh for the events that arrived during the thread's lookup.
      expect(lookups).toEqual([
        { branch: thread.branch, refresh: false },
        { branch: otherThread.branch, refresh: false },
        { branch: thread.branch, refresh: true },
        { branch: otherThread.branch, refresh: true },
        { branch: thread.branch, refresh: true },
      ]);
    }),
  );

  it.effect.each([
    {
      worktree: "a linked worktree",
      existingPaths: ["/workspace/worktree", "/workspace/worktree/.git"],
      unreadablePaths: [],
      cwd: "/workspace/worktree",
    },
    {
      worktree: "a missing folder",
      existingPaths: [],
      unreadablePaths: [],
      cwd: "/workspace/project",
    },
  ] as const)(
    "looks up a branch whose worktree is $worktree in $cwd",
    ({ existingPaths, unreadablePaths, cwd }) =>
      Effect.gen(function* () {
        const thread = {
          ...threadShell("worktree-thread"),
          settledOverride: "settled" as const,
          settledAt: NOW,
          branch: "feature/worktree",
          worktreePath: "/workspace/worktree",
        };
        const project: OrchestrationProjectShell = {
          id: thread.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const lookupCwds: Array<string> = [];
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            streamDomainEvents: Stream.never,
          }),
          Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
            list: () =>
              Deferred.succeed(sweepStarted, undefined).pipe(
                Effect.as({ snapshotSequence: 1, threads: [thread] }),
              ),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
            getShell: () => Effect.succeedSome(project),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: (input) =>
              Effect.sync(() => {
                lookupCwds.push(input.cwd);
                return null;
              }),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            notifyLinkedThreadsChanged: Effect.void,
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/project",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/project.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "acme",
                name: "project",
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({
            exists: (path) =>
              unreadablePaths.some((entry) => entry === path)
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "exists",
                      pathOrDescriptor: path,
                    }),
                  )
                : Effect.succeed(existingPaths.some((entry) => entry === path)),
          }),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(lookupCwds).toEqual([cwd]);
      }),
  );

  it.effect.each([
    // The repositories are the project's own checkouts, each on whatever branch it is on.
    { name: "in the project folder", checkouts: "/workspace/wrapper", branch: null },
    // The repositories are the thread's worktrees; `web` stands for a checkout off its branch.
    { name: "in a task folder", checkouts: "/worktrees/wrapper/task", branch: "feature/api" },
  ])(
    "links the open pull request of each tracked repository a thread $name changed",
    ({ checkouts, branch }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let thread: OrchestrationV2ThreadShell = {
            ...threadShell("repositories-thread"),
            branch,
            worktreePath: branch === null ? null : checkouts,
          };
          const project: OrchestrationProjectShell = {
            id: thread.projectId,
            title: "Wrapper",
            workspaceRoot: "/workspace/wrapper",
            trackedFolders: ["api", "web", "docs"].map((name) => ({
              name,
              path: `/workspace/wrapper/${name}`,
            })),
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          };
          const activation = yield* Deferred.make<void>();
          const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const lookedUp = yield* Queue.unbounded<void>();
          const lookups: Array<{ readonly cwd: string; readonly branch: string }> = [];
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const dependencies = Layer.mergeAll(
            Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
              list: () => Effect.sync(() => ({ snapshotSequence: 1, threads: [thread] })),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              ...unusedCorePorts(),
              streamDomainEvents: Stream.fromQueue(domainEvents),
              getThreadEventSequence: () => Effect.succeed(1),
              // The thread changed api and web, and a folder the project no longer tracks.
              getThreadRecords: () =>
                Effect.succeed({
                  checkpointScopes: ["api", "web", "removed"].map((name) => ({
                    id: `scope-${name}`,
                    runId: null,
                    kind: "manual",
                    cwd: `${checkouts}/${name}`,
                    repositoryPath: `/workspace/wrapper/${name}`,
                  })),
                } as never),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2ServerCommand);
                  return {} as never;
                }),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () => Effect.succeed([project]),
              getShell: () => Effect.succeedSome(project),
            }),
            Layer.mock(GitManager.GitManager)({
              localStatus: ({ cwd }) =>
                Effect.succeed({
                  isRepo: true,
                  refName: cwd.endsWith("/api")
                    ? "feature/api"
                    : branch === null
                      ? "main"
                      : "other",
                  isDefaultRef: !cwd.endsWith("/api") && branch === null,
                } as never),
              branchPullRequest: (input) =>
                Queue.offer(lookedUp, undefined).pipe(
                  Effect.map(() => {
                    lookups.push(input);
                    return {
                      number: 7,
                      title: "API change",
                      url: "https://github.com/Acme/API/pull/7",
                      baseRef: "main",
                      headRef: input.branch,
                      state: "open" as const,
                      repositoryKey: "github.com/acme/api",
                      updatedAt: null,
                    };
                  }),
                ),
            }),
            Layer.mock(PullRequestService.PullRequestService)({
              notifyLinkedThreadsChanged: Effect.void,
            }),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: () => Effect.succeed(null),
            }),
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunScopeWork: () => Effect.succeed(false),
              shouldRunOpportunisticWork: Effect.succeed(false),
            }),
            Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(1)),
            ),
            FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
            Path.layer,
          );
          yield* Effect.gen(function* () {
            const service = yield* ThreadPullRequestService.make;
            yield* service.start();
            yield* Deferred.succeed(activation, undefined);
            // The startup sweep asks no repository.
            yield* service.drain;
            expect(lookups).toEqual([]);

            const turnEnd = {
              type: "checkpoint.captured",
              threadId: thread.id,
            } as OrchestrationV2DomainEvent;
            yield* Queue.offer(domainEvents, turnEnd);
            yield* Queue.take(lookedUp);
            yield* service.drain;

            // Only the repository on a branch of its own is asked, and nothing touches the
            // thread's own branch.
            expect(lookups).toEqual([{ cwd: `${checkouts}/api`, branch: "feature/api" }]);
            expect(dispatched).toMatchObject([
              {
                type: "thread.pull-request.link",
                threadId: thread.id,
                host: "github.com",
                repository: "acme/api",
                number: 7,
                source: "created",
              },
            ]);

            thread = {
              ...thread,
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/api",
                  number: 7,
                  url: "https://github.com/acme/api/pull/7",
                  source: "created",
                  linkedAt: "2026-09-20T00:00:00.000Z",
                  snapshot: null,
                  stack: null,
                },
              ],
            };
            yield* Queue.offer(domainEvents, turnEnd);
            yield* Queue.take(lookedUp);
            yield* service.drain;
            expect(dispatched).toHaveLength(1);
          }).pipe(Effect.provide(dependencies));
        }),
      ),
  );

  it.effect("leaves delegated child threads to their own refresh instead of the sweep", () =>
    Effect.gen(function* () {
      const parent = {
        ...threadShell("parent-thread"),
        branch: "feature/parent",
        worktreePath: "/workspace/parent",
      };
      const child: OrchestrationV2ThreadShell = {
        ...threadShell("child-thread"),
        branch: "t3/reply-ok",
        worktreePath: "/workspace/child",
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent",
        },
      };
      const project: OrchestrationProjectShell = {
        id: parent.projectId,
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const activation = yield* Deferred.make<void>();
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const sweeps = yield* Queue.unbounded<void>();
      const childLookup = yield* Deferred.make<void>();
      const lookups: Array<{ readonly branch: string; readonly refresh: boolean }> = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          streamDomainEvents: Stream.fromQueue(domainEvents),
          getThreadEventSequence: () => Effect.succeed(1),
        }),
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: (query) =>
            query?.threadIds !== undefined
              ? Effect.succeed({ snapshotSequence: 1, threads: [child] })
              : Queue.offer(sweeps, undefined).pipe(
                  Effect.as({ snapshotSequence: 1, threads: [parent, child] }),
                ),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: (input, options) =>
            Effect.gen(function* () {
              const refresh = options?.refresh ?? false;
              lookups.push({ branch: input.branch, refresh });
              if (input.branch === child.branch && refresh) {
                yield* Deferred.succeed(childLookup, undefined);
              }
              return null;
            }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Effect.void,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/project",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/project.git",
              },
              provider: SourceControlProviderKind.make("github"),
              owner: "acme",
              name: "project",
            }),
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(true),
          shouldRunOpportunisticWork: Effect.succeed(true),
        }),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);

        // Startup backfill sweep, then periodic sweeps: a branch without a pull request
        // is reread after half an hour, not on every sweep.
        yield* Queue.take(sweeps);
        yield* service.drain;
        for (let minute = 1; minute <= 29; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
        }
        expect(lookups.map((lookup) => lookup.branch)).toEqual([parent.branch]);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(sweeps);
        yield* service.drain;
        const sweepLookups = lookups.map((lookup) => lookup.branch).toSorted();

        // The child's own turn still discovers its pull request.
        yield* Queue.offer(domainEvents, {
          type: "checkpoint.captured",
          threadId: child.id,
        } as OrchestrationV2DomainEvent);
        yield* Deferred.await(childLookup);
        yield* service.drain;

        expect(sweepLookups).toEqual([parent.branch, parent.branch]);
        expect(lookups.slice(sweepLookups.length)).toEqual([
          { branch: child.branch, refresh: true },
        ]);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect("startup backfill looks up a branch once for threads whose worktrees are gone", () =>
    Effect.gen(function* () {
      // Removed worktree folders all fall back to the project root, so they share one lookup.
      const shared = ["a", "b", "c", "d"].map((suffix) => ({
        ...threadShell(`gone-worktree-${suffix}`),
        branch: "feature/shared",
        worktreePath: `/workspace/worktrees/gone-${suffix}`,
        settledAt: NOW,
      }));
      // Every start repeats the backfill, so it reads only the most recently updated threads.
      const older = Array.from({ length: 100 }, (_, index) => ({
        ...threadShell(`old-${index}`),
        branch: `t3/old-${index}`,
        worktreePath: `/workspace/worktrees/old-${index}`,
        settledAt: NOW,
        updatedAt: DateTime.subtract(NOW, { minutes: index + 1 }),
      }));
      const threads = [...older.toReversed(), ...shared];
      const project: OrchestrationProjectShell = {
        id: threads[0]!.projectId,
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const activation = yield* Deferred.make<void>();
      const sweeps = yield* Queue.unbounded<void>();
      const lookups: Array<{ readonly cwd: string; readonly branch: string }> = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: () =>
            Queue.offer(sweeps, undefined).pipe(Effect.as({ snapshotSequence: 1, threads })),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          streamDomainEvents: Stream.never,
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: (input) =>
            Effect.sync(() => {
              lookups.push({ cwd: input.cwd, branch: input.branch });
              return null;
            }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Effect.void,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/project",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/project.git",
              },
              provider: SourceControlProviderKind.make("github"),
              owner: "acme",
              name: "project",
            }),
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(true),
          shouldRunOpportunisticWork: Effect.succeed(true),
        }),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);

        yield* Queue.take(sweeps);
        yield* service.drain;

        expect(lookups.map((lookup) => lookup.branch).toSorted()).toEqual(
          ["feature/shared", ...older.slice(0, 60).map((thread) => thread.branch)].toSorted(),
        );
        expect(lookups.every((lookup) => lookup.cwd === project.workspaceRoot)).toBe(true);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect.each([
    { state: "open", checkedOut: false },
    { state: "merged", checkedOut: false },
    { state: "closed", checkedOut: false },
    { state: "merged", checkedOut: true },
  ] as const)(
    "associates a $state branch PR (checkedOut=$checkedOut) only with threads that predate its completion or saved it",
    ({ state, checkedOut }) =>
      Effect.gen(function* () {
        const reference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const terminalAt = "2026-09-19T00:00:00.000Z";
        const detected = {
          number: 42,
          url: reference.url,
          title: "Previous staging work",
          baseRef: "main",
          headRef: "staging",
          state,
          updatedAt: terminalAt,
          closedAt: state === "closed" ? terminalAt : null,
          mergedAt: state === "merged" ? terminalAt : null,
          repositoryKey: "github.com/acme/project",
        };
        const threads = [
          { ...threadShell("older"), createdAt: DateTime.makeUnsafe("2026-09-18T00:00:00Z") },
          { ...threadShell("same-time"), createdAt: DateTime.makeUnsafe(terminalAt) },
          threadShell("new"),
          { ...threadShell("saved"), branchPullRequest: reference },
          { ...threadShell("explicit"), linkedPullRequest: reference },
        ].map((thread) => ({ ...thread, branch: "staging" }));
        const project: OrchestrationProjectShell = {
          id: reference.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = Layer.mergeAll(
          Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
            list: () =>
              Deferred.succeed(sweepStarted, undefined).pipe(
                Effect.as({ snapshotSequence: 1, threads }),
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            streamDomainEvents: Stream.never,
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 2, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
            getShell: () => Effect.succeedSome(project),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: () => Effect.succeed(detected),
            checkedOutPullRequest: () => Effect.succeed(checkedOut),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            summary: () =>
              Effect.succeed({
                ...detected,
                ...reference,
                provider: SourceControlProviderKind.make("github"),
                baseBranch: detected.baseRef,
                headBranch: detected.headRef,
              }),
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/project",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/project.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "acme",
                name: "project",
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({}),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(
          commands.map((command) => {
            if (command.type !== "thread.pull-request.sync") throw new Error(command.type);
            expect(command).not.toHaveProperty("linkedPullRequest");
            return [command.threadId, command.branchPullRequest];
          }),
        ).toEqual(
          (state === "open" || checkedOut
            ? ["older", "same-time", "new", "explicit"]
            : ["older", "same-time"]
          ).map((id) => [id, reference]),
        );
      }),
  );

  it.effect.each([
    { state: "merged", sameBranch: false },
    { state: "merged", sameBranch: true },
  ] as const)(
    "restores a $state automatic PR only for its own branch (sameBranch=$sameBranch)",
    ({ state, sameBranch }) =>
      Effect.gen(function* () {
        const savedReference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const thread = {
          ...threadShell("branch-pr-thread"),
          branch: "main",
          branchPullRequest: savedReference,
          linkedPullRequest: savedReference,
        };
        const project: OrchestrationProjectShell = {
          id: thread.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let snapshotThread: unknown;
        const dependencies = Layer.mergeAll(
          Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
            list: (query) =>
              Effect.gen(function* () {
                const store = yield* ProjectionStore.ProjectionStoreV2;
                yield* store.apply({
                  id: EventId.make(`event:${thread.id}:created`),
                  type: "thread.created",
                  threadId: thread.id,
                  occurredAt: NOW,
                  payload: { ...thread, lastVisitedAt: thread.lastVisitedAt ?? null },
                });
                const sql = yield* SqlClient.SqlClient;
                yield* sql`INSERT INTO orchestration_events (
                    sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                    occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                  ) VALUES (7, 'pr-discovery', 'thread', ${thread.id}, 1, 'thread.created',
                    '2026-09-20T00:00:00.000Z', 'system', '{}', '{}', 2)`;
                for (const table of [
                  "orchestration_v2_projection_turn_items",
                  "orchestration_v2_projection_messages",
                  "orchestration_v2_projection_provider_threads",
                  "orchestration_v2_projection_runs",
                ])
                  yield* sql.unsafe(`DROP TABLE ${table}`);
                // The production bounded read, on the same database as the projection rows.
                const metadata = yield* ThreadMetadataReads.ThreadMetadataReads;
                const snapshot = yield* metadata.list(query);
                snapshotThread = snapshot.threads[0];
                yield* Deferred.succeed(sweepStarted, undefined);
                return snapshot;
              }).pipe(
                Effect.provide(
                  Layer.mergeAll(ProjectionStore.layer, ThreadMetadataReads.layer).pipe(
                    Layer.provideMerge(SqlitePersistence.layerMemory),
                  ),
                ),
                Effect.orDie,
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            streamDomainEvents: Stream.never,
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 2, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
            getShell: () => Effect.succeedSome(project),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: () => Effect.succeed(null),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            summary: () =>
              Effect.succeed({
                ...savedReference,
                provider: SourceControlProviderKind.make("github"),
                title: "Previous branch work",
                state,
                headBranch: sameBranch ? thread.branch : "feature/previous-work",
                baseBranch: "release",
                updatedAt: "2026-09-19T00:00:00.000Z",
              }),
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/project",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/project.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "acme",
                name: "project",
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({}),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(snapshotThread).toHaveProperty("createdAt", NOW);
        if (sameBranch) {
          expect(commands).toEqual([]);
        } else {
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            type: "thread.pull-request.sync",
            threadId: thread.id,
            snapshotSequence: 7,
            expected: {
              workspaceRoot: project.workspaceRoot,
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              linkedPullRequest: savedReference,
              branchPullRequest: savedReference,
            },
            branchPullRequest: null,
          });
          expect(commands[0]).not.toHaveProperty("linkedPullRequest");
        }
      }),
  );

  it.effect("a saved merged branch PR rereads no git state on each sweep", () =>
    Effect.gen(function* () {
      const savedReference = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/project",
        number: 42,
        url: "https://github.com/acme/project/pull/42",
      };
      const thread = {
        ...threadShell("merged-branch-thread"),
        branch: "feature/merged",
        branchPullRequest: savedReference,
      };
      const project: OrchestrationProjectShell = {
        id: thread.projectId,
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const activation = yield* Deferred.make<void>();
      const sweeps = yield* Queue.unbounded<void>();
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const lookups: Array<Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1]> =
        [];
      const dependencies = Layer.mergeAll(
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: () =>
            Queue.offer(sweeps, undefined).pipe(
              Effect.as({ snapshotSequence: 1, threads: [thread] }),
            ),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          streamDomainEvents: Stream.never,
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: 2, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: (_input, options) =>
            Effect.sync(() => {
              lookups.push(options);
              return {
                number: 42,
                title: "Merged work",
                url: savedReference.url,
                baseRef: "main",
                headRef: thread.branch,
                state: "merged" as const,
                repositoryKey: "github.com/acme/project",
                updatedAt: "2026-09-19T00:00:00.000Z",
                closedAt: null,
                mergedAt: "2026-09-19T00:00:00.000Z",
              };
            }),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Effect.void,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/project",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/project.git",
              },
              provider: SourceControlProviderKind.make("github"),
              owner: "acme",
              name: "project",
            }),
        }),
        // A connected client keeps the periodic sweep running.
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunOpportunisticWork: Effect.succeed(true),
        }),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Queue.take(sweeps);
        yield* service.drain;
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(sweeps);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(commands).toEqual([]);
      expect(lookups).toHaveLength(2);
      // GitManager rereads git state on request, and by default whenever its
      // remembered answer is merged or closed.
      expect(
        lookups.filter(
          (options) =>
            options?.refresh === true ||
            options?.freshGitState === true ||
            options?.confirmTerminal !== false,
        ),
      ).toEqual([]);
    }),
  );

  const mergedPullRequest43 = {
    number: 43,
    title: "Replacement work",
    url: "https://github.com/acme/project/pull/43",
    baseRef: "main",
    headRef: "feature/replaced",
    state: "merged" as const,
    repositoryKey: "github.com/acme/project",
    updatedAt: "2026-09-19T00:00:00.000Z",
    closedAt: null,
    mergedAt: "2026-09-19T00:00:00.000Z",
  };

  it.effect.each([
    { name: "reopened", fresh: { ...mergedPullRequest43, state: "open" as const }, writes: false },
    { name: "the same merged PR", fresh: mergedPullRequest43, writes: true },
  ])("saves a remembered merged PR only when fresh git state finds $name", ({ fresh, writes }) =>
    Effect.gen(function* () {
      const savedReference = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/project",
        number: 42,
        url: "https://github.com/acme/project/pull/42",
      };
      const thread = {
        ...threadShell("replaced-branch-thread"),
        createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
        branch: mergedPullRequest43.headRef,
        branchPullRequest: savedReference,
      };
      const project: OrchestrationProjectShell = {
        id: thread.projectId,
        title: "Project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const activation = yield* Deferred.make<void>();
      const sweeps = yield* Queue.unbounded<void>();
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
          list: () =>
            Queue.offer(sweeps, undefined).pipe(
              Effect.as({ snapshotSequence: 1, threads: [thread] }),
            ),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          ...unusedCorePorts(),
          streamDomainEvents: Stream.never,
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: 2, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        // Only the fresh read disagrees with the remembered detection.
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: (_input, options) =>
            Effect.succeed(options?.freshGitState === true ? fresh : mergedPullRequest43),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          notifyLinkedThreadsChanged: Effect.void,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: "github.com/acme/project",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/project.git",
              },
              provider: SourceControlProviderKind.make("github"),
              owner: "acme",
              name: "project",
            }),
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunOpportunisticWork: Effect.succeed(true),
        }),
        Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
        FileSystem.layerNoop({}),
        Path.layer,
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Queue.take(sweeps);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(
        commands.map((command) =>
          command.type === "thread.pull-request.sync" ? command.branchPullRequest : command.type,
        ),
      ).toEqual(
        writes
          ? [
              {
                projectId: project.id,
                repository: "acme/project",
                number: 43,
                url: mergedPullRequest43.url,
              },
            ]
          : [],
      );
    }),
  );

  it.effect.each([false, true])(
    "confirms discovery before dispatch; changed identity=%s",
    (changedDuringConfirmation) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = { ...threadShell("discovery"), branch: "feature/discovery" };
          const project: OrchestrationProjectShell = {
            id: thread.projectId,
            title: "Project",
            workspaceRoot: "/workspace/project",
            defaultModelSelection: null,
            scripts: [],
            repositoryIdentity: null,
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          };
          const activation = yield* Deferred.make<void>();
          const snapshotRead = yield* Deferred.make<void>();
          const stages: string[] = [];
          const optionsSeen: Array<
            Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1]
          > = [];
          const identity = {
            canonicalKey: "github.com/pingdotgg/t3code",
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: "git@github.com:pingdotgg/t3code.git",
            },
            provider: SourceControlProviderKind.make("github"),
            displayName: "pingdotgg/t3code",
            owner: "pingdotgg",
            name: "t3code",
          };
          const dependencies = Layer.mergeAll(
            Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
              list: () =>
                Deferred.succeed(snapshotRead, undefined).pipe(
                  Effect.as({
                    snapshotSequence: 1,
                    threads: [thread],
                  }),
                ),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              ...unusedCorePorts(),
              streamDomainEvents: Stream.never,
              dispatch: () =>
                Effect.sync(() => {
                  stages.push("dispatch");
                  return { sequence: 2, storedEvents: [] };
                }),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () => Effect.succeed([project]),
              getShell: () => Effect.succeedSome(project),
            }),
            Layer.mock(GitManager.GitManager)({
              branchPullRequest: (_input, options) =>
                Effect.sync(() => {
                  optionsSeen.push(options);
                  stages.push(options?.freshGitState ? "confirm" : "discover");
                  return {
                    number: 42,
                    title: "Discovery",
                    url: "https://github.com/pingdotgg/t3code/pull/42",
                    baseRef: "main",
                    headRef: "feature/discovery",
                    state: "merged" as const,
                    updatedAt: "2026-08-01T00:00:00.000Z",
                    closedAt: null,
                    mergedAt: null,
                    headSha: null,
                    repositoryKey:
                      options?.freshGitState && changedDuringConfirmation
                        ? "github.com/replacement/t3code"
                        : identity.canonicalKey,
                  };
                }),
            }),
            Layer.mock(PullRequestService.PullRequestService)({}),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: () => Effect.succeed(identity),
            }),
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunOpportunisticWork: Effect.succeed(true),
            }),
            Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(1)),
            ),
            FileSystem.layerNoop({}),
            Path.layer,
          );
          yield* Effect.gen(function* () {
            const service = yield* ThreadPullRequestService.make;
            yield* service.start();
            yield* Deferred.succeed(activation, undefined);
            yield* Deferred.await(snapshotRead);
            yield* service.drain;
            expect(optionsSeen).toEqual([
              { refresh: false, confirmTerminal: false },
              { freshGitState: true },
            ]);
            expect(stages).toEqual(
              changedDuringConfirmation
                ? ["discover", "confirm"]
                : ["discover", "confirm", "dispatch"],
            );
          }).pipe(Effect.provide(dependencies));
        }),
      ),
  );

  it.effect("admits initial discovery and fresh confirmation as background Git independently", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = { ...threadShell("background-discovery"), branch: "feature/discovery" };
        const project: OrchestrationProjectShell = {
          id: thread.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          repositoryIdentity: null,
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const identity = {
          canonicalKey: "github.com/acme/project",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "git@github.com:acme/project.git",
          },
          provider: SourceControlProviderKind.make("github"),
          owner: "acme",
          name: "project",
        };
        const pullRequest: GitManager.GitBranchPullRequest = {
          number: 42,
          title: "Discovery",
          url: "https://github.com/acme/project/pull/42",
          baseRef: "main",
          headRef: thread.branch,
          state: "open",
          updatedAt: "2026-08-01T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
          headSha: null,
          repositoryKey: identity.canonicalKey,
        };
        const activation = yield* Deferred.make<void>();
        const confirmationBarrier = yield* Deferred.make<void>();
        const holders = {
          discovery: ["background-hold-discovery-0", "background-hold-discovery-1"],
          confirmation: ["background-hold-confirmation-0", "background-hold-confirmation-1"],
        } as const;
        // Real driver: the service's Git goes through the upstream background lane.
        const gitFixture = yield* makeGitFixture([
          ...holders.discovery,
          ...holders.confirmation,
          "background-discovery",
          "background-confirmation",
          "foreground",
        ]);
        const requested = yield* Queue.unbounded<"discovery" | "confirmation">();
        const optionsSeen: Array<
          Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1]
        > = [];
        const commands: Array<OrchestrationV2ServerCommand> = [];
        yield* Effect.addFinalizer(() =>
          Effect.all([
            Deferred.succeed(confirmationBarrier, undefined),
            Deferred.succeed(activation, undefined),
          ]),
        );
        // The upstream background lane admits two processes.
        const fillLane = (labels: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            yield* Effect.forEach(labels, (label) =>
              gitFixture.run(label).pipe(asBackgroundGitWork, Effect.forkScoped),
            );
            const starts = yield* Effect.forEach(labels, () => Queue.take(gitFixture.starts));
            expect([...starts].toSorted()).toEqual([...labels].toSorted());
          });
        const releaseLane = (labels: ReadonlyArray<string>) =>
          Effect.forEach(labels, gitFixture.release, { discard: true });
        const dependencies = Layer.mergeAll(
          Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
            list: () =>
              Effect.succeed({
                snapshotSequence: 1,
                threads: [thread],
              }),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            streamDomainEvents: Stream.never,
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 2, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
            getShell: () => Effect.succeedSome(project),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: (_input, options) =>
              Effect.gen(function* () {
                optionsSeen.push(options);
                const stage = options?.freshGitState ? "confirmation" : "discovery";
                // Hold confirmation before admission so its lane can be filled independently.
                if (stage === "confirmation") yield* Deferred.await(confirmationBarrier);
                yield* Queue.offer(requested, stage);
                return yield* gitFixture
                  .run(`background-${stage}`)
                  .pipe(Effect.orDie, Effect.as(pullRequest));
              }),
          }),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () => Effect.succeed(identity),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunOpportunisticWork: Effect.succeed(true),
          }),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({}),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          yield* fillLane(holders.discovery);
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          expect(yield* Queue.take(requested)).toBe("discovery");
          yield* Effect.yieldNow;
          expect(yield* Queue.size(gitFixture.starts)).toBe(0);
          const foreground = yield* gitFixture.run("foreground").pipe(Effect.forkScoped);
          expect(yield* Queue.take(gitFixture.starts)).toBe("foreground");
          yield* gitFixture.release("foreground");
          yield* Fiber.join(foreground);
          yield* releaseLane(holders.discovery);
          expect(yield* Queue.take(gitFixture.starts)).toBe("background-discovery");
          yield* gitFixture.release("background-discovery");

          yield* fillLane(holders.confirmation);
          yield* Deferred.succeed(confirmationBarrier, undefined);
          expect(yield* Queue.take(requested)).toBe("confirmation");
          yield* Effect.yieldNow;
          expect(yield* Queue.size(gitFixture.starts)).toBe(0);
          yield* releaseLane(holders.confirmation);
          expect(yield* Queue.take(gitFixture.starts)).toBe("background-confirmation");
          yield* gitFixture.release("background-confirmation");
          yield* service.drain;
          expect(optionsSeen).toEqual([
            { refresh: false, confirmTerminal: false },
            { freshGitState: true },
          ]);
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            type: "thread.pull-request.sync",
            threadId: thread.id,
            projectId: project.id,
            snapshotSequence: 1,
            expected: {
              workspaceRoot: project.workspaceRoot,
              branch: thread.branch,
              worktreePath: null,
              linkedPullRequest: null,
              branchPullRequest: null,
            },
            branchPullRequest: {
              projectId: project.id,
              repository: "acme/project",
              number: pullRequest.number,
              url: pullRequest.url,
            },
          });
        }).pipe(Effect.provide(dependencies));
      }),
    ).pipe(Effect.provide(gitDependencies.pipe(Layer.provideMerge(NodeCrypto.layer)))),
  );

  it.effect("folds a thread's queued requests together but not one arriving mid-lookup", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = { ...threadShell("turn-thread"), branch: "feature/turn" };
        const project: OrchestrationProjectShell = {
          id: thread.projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          repositoryIdentity: null,
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const runId = RunId.make("run:turn-thread");
        const checkpointCaptured = (key: string): OrchestrationV2DomainEvent => ({
          type: "checkpoint.captured",
          id: EventId.make(`event:checkpoint:${key}`),
          threadId: thread.id,
          occurredAt: NOW,
          payload: {
            id: CheckpointId.make(`checkpoint:${key}`),
            threadId: thread.id,
            scopeId: CheckpointScopeId.make("checkpoint-scope:turn-thread"),
            runId,
            nodeId: NodeId.make("node:turn-thread"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make(`checkpoint-ref:${key}`),
            status: "ready",
            files: [],
            capturedAt: NOW,
          },
        });
        const runCompleted: OrchestrationV2DomainEvent = {
          type: "run.updated",
          id: EventId.make("event:run-completed"),
          threadId: thread.id,
          runId,
          occurredAt: NOW,
          payload: {
            id: runId,
            threadId: thread.id,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message:turn-thread"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
            checkpointId: null,
            contextHandoffId: null,
          },
        };
        const metadataUpdated = (key: string): OrchestrationV2DomainEvent => ({
          type: "thread.metadata-updated",
          id: EventId.make(`event:metadata:${key}`),
          threadId: thread.id,
          occurredAt: NOW,
          payload: {
            createdBy: thread.createdBy,
            creationSource: thread.creationSource,
            id: thread.id,
            projectId: thread.projectId,
            title: thread.title,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            branch: thread.branch,
            worktreePath: thread.worktreePath,
            activeProviderThreadId: thread.activeProviderThreadId,
            lineage: thread.lineage,
            forkedFrom: null,
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });

        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const releaseSweep = yield* Deferred.make<void>();
        const queuedBehindSweep = yield* Deferred.make<void>();
        const startFollowUp = yield* Deferred.make<void>();
        const lookupStarted = yield* Deferred.make<void>();
        const releaseLookup = yield* Deferred.make<void>();
        const queuedDuringLookup = yield* Deferred.make<void>();
        const threadReads: Array<ThreadId> = [];
        const identityRefreshes: Array<boolean | undefined> = [];
        const lookupRefreshes: Array<boolean | undefined> = [];
        let holdNextLookup = false;

        // The stream pulls each step only after the service has handled every
        // event before it, which orders the events against the worker.
        const domainEvents = Stream.fromEffectDrain(Deferred.await(sweepStarted)).pipe(
          Stream.concat(
            Stream.fromIterable([
              checkpointCaptured("turn"),
              runCompleted,
              metadataUpdated("turn"),
            ]),
          ),
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(queuedBehindSweep, undefined))),
          Stream.concat(Stream.fromEffectDrain(Deferred.await(startFollowUp))),
          Stream.concat(Stream.make(metadataUpdated("follow-up"))),
          Stream.concat(Stream.fromEffectDrain(Deferred.await(lookupStarted))),
          Stream.concat(Stream.make(checkpointCaptured("follow-up"))),
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(queuedDuringLookup, undefined))),
          Stream.concat(Stream.never),
        );

        const layerDependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            streamDomainEvents: domainEvents,
            getThreadEventSequence: () => Effect.succeed(1),
          }),
          Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
            list: (query) =>
              query?.threadIds === undefined
                ? Deferred.succeed(sweepStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSweep)),
                    Effect.as({ snapshotSequence: 1, threads: [] }),
                  )
                : Effect.sync(() => {
                    const threadId = query.threadIds![0]!;
                    threadReads.push(threadId);
                    return { snapshotSequence: 1, threads: threadId === thread.id ? [thread] : [] };
                  }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
          }),
          Layer.mock(GitManager.GitManager)({
            // The first follow-up lookup holds until an event has arrived during it.
            branchPullRequest: (_input, options) =>
              Effect.suspend(() => {
                lookupRefreshes.push(options?.refresh);
                if (!holdNextLookup) return Effect.void;
                holdNextLookup = false;
                return Deferred.succeed(lookupStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseLookup)),
                );
              }).pipe(Effect.as(null)),
          }),
          // Thread events also refresh linked-thread readers.
          Layer.mock(PullRequestService.PullRequestService)({
            notifyLinkedThreadsChanged: Effect.void,
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: (_root, options) =>
              Effect.sync(() => {
                identityRefreshes.push(options?.refresh);
                return {
                  canonicalKey: "github.com/pingdotgg/t3code",
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: "git@github.com:pingdotgg/t3code.git",
                  },
                  provider: SourceControlProviderKind.make("github"),
                  displayName: "pingdotgg/t3code",
                  owner: "pingdotgg",
                  name: "t3code",
                };
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunOpportunisticWork: Effect.succeed(true),
          }),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({}),
          Path.layer,
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);

          // A finished turn's two refreshing events and a metadata update, all
          // queued behind the sweep, share one shell read and one forced lookup.
          yield* Deferred.await(queuedBehindSweep);
          yield* Deferred.succeed(releaseSweep, undefined);
          yield* service.drain;
          expect(threadReads).toEqual([thread.id]);
          expect(identityRefreshes).toEqual([true]);
          expect(lookupRefreshes).toEqual([true]);

          // An event arriving after the thread's item started is not folded
          // into it; it runs afterwards with its own refresh.
          holdNextLookup = true;
          yield* Deferred.succeed(startFollowUp, undefined);
          yield* Deferred.await(queuedDuringLookup);
          yield* Deferred.succeed(releaseLookup, undefined);
          yield* service.drain;
          expect(threadReads).toEqual([thread.id, thread.id, thread.id]);
          expect(identityRefreshes).toEqual([true, false, true]);
          expect(lookupRefreshes).toEqual([true, false, true]);
        }).pipe(Effect.provide(layerDependencies));
      }),
    ),
  );

  // Jones: a repository the host refuses must not be asked again on every turn-end event.
  describe("branch lookup backoff", () => {
    const backoffThread = { ...threadShell("backoff-thread"), branch: "t3/backoff" };
    const backoffProject: OrchestrationProjectShell = {
      id: backoffThread.projectId,
      title: "Project",
      workspaceRoot: "/workspace/project",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    };
    const turnEnd = {
      type: "run.updated",
      threadId: backoffThread.id,
      payload: { status: "completed" },
    } as unknown as OrchestrationV2DomainEvent;
    const providerError = (
      reason: SourceControlProviderError["reason"],
      detail: string,
    ): SourceControlProviderError =>
      new SourceControlProviderError({
        provider: SourceControlProviderKind.make("github"),
        operation: "listChangeRequests",
        cwd: backoffProject.workspaceRoot,
        ...(reason === undefined ? {} : { reason }),
        detail,
      });
    type Step = OrchestrationV2DomainEvent | { readonly advance: Duration.Input };

    // Each step waits for the lookups already queued, so no two events fold into one request.
    const runSteps = (
      steps: ReadonlyArray<Step>,
      lookup: (
        attempt: number,
      ) => ReturnType<GitManager.GitManager["Service"]["branchPullRequest"]>,
    ) =>
      Effect.gen(function* () {
        const activation = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        const lookups: Array<{ readonly atMs: number; readonly refresh: boolean }> = [];
        let drain: Effect.Effect<void> = Effect.void;
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            ...unusedCorePorts(),
            streamDomainEvents: Stream.fromIterable(steps).pipe(
              Stream.mapEffect((step) =>
                Effect.suspend(() => drain).pipe(
                  Effect.andThen(
                    "advance" in step
                      ? TestClock.adjust(step.advance).pipe(Effect.as(null))
                      : Effect.succeed(step),
                  ),
                ),
              ),
              Stream.filter((step): step is OrchestrationV2DomainEvent => step !== null),
              Stream.concat(
                Stream.fromEffect(
                  Effect.suspend(() => drain).pipe(
                    Effect.andThen(Deferred.succeed(finished, undefined)),
                  ),
                ).pipe(Stream.drain),
              ),
              Stream.concat(Stream.never),
            ),
            getThreadEventSequence: () => Effect.succeed(1),
          }),
          Layer.mock(ThreadMetadataReads.ThreadMetadataReads)({
            list: () => Effect.succeed({ snapshotSequence: 1, threads: [backoffThread] }),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([backoffProject]),
            getShell: () => Effect.succeedSome(backoffProject),
          }),
          Layer.mock(GitManager.GitManager)({
            branchPullRequest: (_input, options) =>
              Effect.suspend(() =>
                Clock.currentTimeMillis.pipe(
                  Effect.andThen((atMs) => {
                    lookups.push({ atMs, refresh: options?.refresh ?? false });
                    return lookup(lookups.length);
                  }),
                ),
              ),
          }),
          Layer.mock(PullRequestService.PullRequestService)({
            notifyLinkedThreadsChanged: Effect.void,
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/project",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/project.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "acme",
                name: "project",
              }),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunScopeWork: () => Effect.succeed(false),
            shouldRunOpportunisticWork: Effect.succeed(false),
          }),
          Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
          FileSystem.layerNoop({}),
          Path.layer,
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          drain = service.drain;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(finished);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));
        return lookups;
      });

    it.effect.each([
      { name: "not found", error: () => providerError("not-found", "HTTP 404: Not Found") },
      {
        name: "an organization policy rejection",
        error: () =>
          new GitManagerError({
            operation: "branchPullRequest",
            cwd: backoffProject.workspaceRoot,
            detail: "Pull request lookup failed.",
            cause: providerError(
              undefined,
              "GraphQL: The organization forbids access via a fine-grained personal access token if the token's lifetime is greater than 366 days.",
            ),
          }),
      },
    ])("asks the host once while a refused repository's window lasts: $name", ({ error }) =>
      Effect.gen(function* () {
        const lookups = yield* runSteps(
          Array.from({ length: 6 }, () => turnEnd),
          () => Effect.fail(error()),
        );
        expect(lookups).toHaveLength(1);
      }),
    );

    it.effect("asks a refused repository again once its window ends", () =>
      Effect.gen(function* () {
        const lookups = yield* runSteps(
          [turnEnd, turnEnd, { advance: "4 minutes" }, turnEnd, { advance: "2 minutes" }, turnEnd],
          () => Effect.fail(providerError("forbidden", "HTTP 403: Forbidden")),
        );
        expect(lookups).toHaveLength(2);
        expect(lookups[1]!.atMs - lookups[0]!.atMs).toBeGreaterThanOrEqual(5 * 60_000);
      }),
    );

    it.effect("waits for a rate limit's stated reset before asking again", () =>
      Effect.gen(function* () {
        let retryAt = 0;
        const lookups = yield* runSteps(
          [turnEnd, turnEnd, { advance: "9 minutes" }, turnEnd, { advance: "2 minutes" }, turnEnd],
          (attempt) =>
            attempt > 1
              ? Effect.succeed(null)
              : Clock.currentTimeMillis.pipe(
                  Effect.andThen((now) => {
                    retryAt = now + 10 * 60_000;
                    return Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd: backoffProject.workspaceRoot,
                        detail: "Pull request lookup failed.",
                        cause: new SourceControlRateLimitPausedError({
                          provider: SourceControlProviderKind.make("github"),
                          host: "github.com",
                          retryAt,
                        }),
                      }),
                    );
                  }),
                ),
        );
        expect(lookups).toHaveLength(2);
        expect(lookups[1]!.atMs).toBeGreaterThanOrEqual(retryAt);
      }),
    );

    it.effect("retries a transient failure on the next event as before", () =>
      Effect.gen(function* () {
        const lookups = yield* runSteps(
          Array.from({ length: 4 }, () => turnEnd),
          () => Effect.fail(providerError("unreachable", "connect ETIMEDOUT")),
        );
        expect(lookups.filter((lookup) => lookup.refresh)).toHaveLength(4);
      }),
    );
  });
});
