import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type PullRequestChecksState,
  type PullRequestDetail,
  PullRequestOperationError,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "../../orchestration-v2/PullRequestWatchReactor.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by watch supervision tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

type Source = PullRequestWatchReactor.PullRequestWatchSource["Service"];

const REPOSITORY = "acme/widgets";
const projectId = ProjectId.make("watch-supervision-project");
const urlOf = (number: number) => `https://github.com/${REPOSITORY}/pull/${number}`;

export const pullRequestDetail = (
  number: number,
  checks: "pending" | "success" | "failure",
): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId,
  projectTitle: "Watch supervision",
  workspaceRoot: "/workspace/watch-supervision",
  repository: REPOSITORY,
  number,
  title: "Watched pull request",
  body: "",
  url: urlOf(number),
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: "1970-01-01T00:00:00.000Z",
  updatedAt: "1970-01-01T00:00:00.000Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: checks, description: null, url: null, required: true }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

/** A host refusing reads until its quota resets. */
export const rateLimited = new PullRequestOperationError({
  operation: "detail",
  detail: "rate limited",
  cause: new PullRequestProviderError({
    provider: SourceControlProviderKind.make("github"),
    operation: "detail",
    reason: "rate-limited",
    detail: "rate limited",
  }),
});

/** A database, orchestrator and projections of its own for each test that provides it. */
const layerHarness = Layer.suspend(() => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "watch-supervision" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        settings: {
          providerInstances: { [modelSelection.instanceId]: { driver, enabled: true } },
        },
      },
    ),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
});

type Dispatch = Orchestrator.OrchestratorV2["Service"]["dispatch"];
/** Stands between the reactor and the server that stores its commands. */
type Relay = (command: Parameters<Dispatch>[0], store: Dispatch) => ReturnType<Dispatch>;

export interface LoggedLine {
  readonly level: string;
  readonly message: string;
  readonly fields: Record<string, unknown>;
}

/**
 * Watches on real orchestration state, read by a real reactor from a host the test controls. The
 * reactor is built but not started, so a test can start it in a scope it closes itself.
 */
const makeHarness = Effect.fnUntraced(function* (host: Partial<Source>, relay: Relay) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = DateTime.formatIso(DateTime.makeUnsafe(0));
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make(`seed:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Watch supervision",
      workspaceRoot: "/workspace/watch-supervision",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

  let commands = 0;
  const commandId = () => CommandId.make(`watch-supervision-${++commands}`);
  const keyOf = (number: number) => ({ host: "github.com", repository: REPOSITORY, number });

  const createThread = (name: string) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`watch-supervision-${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: commandId(),
        threadId,
        projectId,
        title: name,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      return threadId;
    });
  /** Watches a pull request whose checks were still running as the watch started. */
  const watch = (threadId: ThreadId, number: number) =>
    orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: commandId(),
      threadId,
      ...keyOf(number),
      watching: true,
      checksPending: true,
      link: { url: urlOf(number), source: "agent" },
    });
  const unwatch = (threadId: ThreadId, number: number) =>
    orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: commandId(),
      threadId,
      ...keyOf(number),
      watching: false,
    });
  /** What `PullRequestSyncReactor` stores after its own read of the pull request. */
  const syncSnapshot = (threadId: ThreadId, number: number, checksState: PullRequestChecksState) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: commandId(),
        threadId,
        ...keyOf(number),
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: now,
          syncedAt: now,
          checksState,
        },
        stack: null,
      });
    });
  const linkOf = (threadId: ThreadId, number: number) =>
    Effect.map(orchestrator.getThreadShell(threadId), (thread) =>
      thread?.pullRequests?.find((link) => link.number === number),
    );
  const wakes = (threadId: ThreadId) =>
    Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
      messages.flatMap((message) =>
        message.notification == null
          ? []
          : [{ summary: message.notification.summary, text: message.text }],
      ),
    );

  const reactor = yield* PullRequestWatchReactor.makeWithSource({
    detail: () => Effect.die("unused detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    checks: () => Effect.die("unused checks"),
    pollsChecks: () => false,
    changes: () => Effect.succeed(Stream.never),
    withSharedProjectReads: (effect) => effect,
    ...host,
  }).pipe(
    Effect.provideService(Orchestrator.OrchestratorV2, {
      ...orchestrator,
      dispatch: (command) => relay(command, orchestrator.dispatch),
    }),
  );
  return {
    reactor,
    createThread,
    watch,
    unwatch,
    syncSnapshot,
    linkOf,
    wakes,
  };
});
export type WatchHarness = Effect.Success<ReturnType<typeof makeHarness>>;

/** Keeps what the server's logger would write. */
export const captureLogs = () => {
  const lines: Array<LoggedLine> = [];
  const layer = Logger.layer([
    Logger.make<unknown, void>(({ logLevel, message }) => {
      const parts = Array.isArray(message) ? message : [message];
      lines.push({
        level: logLevel,
        message: String(parts[0]),
        fields: Object.assign({}, ...parts.slice(1).filter((part) => typeof part === "object")),
      });
    }),
  ]);
  return {
    layer,
    /** Warnings and errors, in order. */
    problems: () => lines.filter(({ level }) => level === "Warn" || level === "Error"),
  };
};
export type CapturedLogs = ReturnType<typeof captureLogs>;

/** Runs `use` on a harness and database of its own. */
export const withWatches = <A, E, R>(
  host: Partial<Source>,
  use: (harness: WatchHarness, logs: CapturedLogs) => Effect.Effect<A, E, R>,
  relay: Relay = (command, store) => store(command),
) =>
  Effect.suspend(() => {
    const logs = captureLogs();
    return makeHarness(host, relay).pipe(
      Effect.flatMap((harness) => use(harness, logs)),
      Effect.scoped,
      Effect.provide(Layer.merge(layerHarness, logs.layer)),
    );
  });

/**
 * Passes time as a running server sees it: in short steps, letting work a step sets off reach its
 * next timer before the following one. One large `adjust` would skip a timer not yet registered.
 */
export const pass = (minutes: number) =>
  Effect.gen(function* () {
    for (let step = 0; step < minutes * 2; step++) {
      yield* TestClock.withLive(Effect.sleep("5 millis"));
      yield* TestClock.adjust("30 seconds");
    }
    yield* TestClock.withLive(Effect.sleep("5 millis"));
  });
