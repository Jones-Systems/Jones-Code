// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import type { AssetCreateUrlResult } from "@t3tools/contracts/assets";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  OrchestrationV2DispatchCommandError,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadLaunchResult,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ServerConfig, type ServerConfigStreamEvent } from "@t3tools/contracts/server";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
// After the last visit, so the wake is unseen.
const WOKE_AT = DateTime.makeUnsafe("2026-03-17T20:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    sideChatDigest: true,
    freshContext: true,
    worktreeLaunchWithoutBaseRef: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
    serverResolvedCommandContext: true,
    worktreeDefaultBase: true,
    threadStop: true,
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  supportsIssues = false,
  settings: unknown = {},
  scratchWorkspaceRoot?: string,
): ServerConfig => ({
  ...decodeServerConfig({
    environment: {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, issues: supportsIssues },
    },
    auth,
    cwd: "/workspace/render",
    ...(scratchWorkspaceRoot !== undefined ? { scratchWorkspaceRoot } : {}),
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings,
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
const defaultServerConfig = makeServerConfig([CODEX_PROVIDER]);
const defaultServerConfigWithFamilies: ServerConfig = {
  ...defaultServerConfig,
  shellThreadFamilies: true,
};
let baseServerConfig = defaultServerConfig;
// A server only leaves threads out of the shell when it serves their families.
const serverConfig = (): ServerConfig =>
  threads.some((thread) => thread.olderSettled)
    ? baseServerConfig === defaultServerConfig
      ? defaultServerConfigWithFamilies
      : { ...baseServerConfig, shellThreadFamilies: true }
    : baseServerConfig;

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

export function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

export interface FakeThread {
  readonly projectId?: ProjectId;
  readonly createdAt?: OrchestrationV2ThreadShell["createdAt"];
  readonly pinnedAt?: OrchestrationV2ThreadShell["pinnedAt"];
  readonly pinOrderKey?: OrchestrationV2ThreadShell["pinOrderKey"];
  readonly activeOrderKey?: OrchestrationV2ThreadShell["activeOrderKey"];
  readonly snoozedUntil?: OrchestrationV2ThreadShell["snoozedUntil"];
  readonly latestUserAuthoredMessageAt?: OrchestrationV2ThreadShell["latestUserAuthoredMessageAt"];
  readonly lastSnoozeWakeAt?: OrchestrationV2ThreadShell["lastSnoozeWakeAt"];
  readonly handoff?: OrchestrationV2ThreadShell["handoff"];
  readonly pendingRuntimeRequest?: OrchestrationV2ThreadShell["pendingRuntimeRequest"];
  readonly settled?: true;
  /** Makes this a side chat of that thread. */
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  /** Makes this a thread whose snooze has ended, which the sidebar marks Woke until it is visited. */
  readonly woke?: true;
  /** Jones: null leaves the thread unread, so opening it records a visit. */
  readonly lastVisitedAt?: OrchestrationV2ThreadShell["lastVisitedAt"];
  /** Makes this a thread deleted on the server: the shell leaves it out and its detail says so. */
  readonly deleted?: true;
  /** Jones: archived on the server, which the shell and its detail show the same way. */
  readonly archived?: true;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  readonly pendingBackgroundTasks?: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  /** Makes this a thread a linked environment's agent started, delegated from that thread. */
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"];
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

/** A one-turn thread whose agent waits on an answer to one question. */
export function threadWithQuestion(name: string, question: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(`${name}-request`);
  return {
    ...thread,
    items: [
      ...thread.items,
      {
        ...base(thread.id, RunId.make(`${name}-run-0`), `${name}-question`, 2),
        type: "user_input_request",
        requestId,
        responseMode: "message",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question,
            required: true,
            allowCustomAnswer: false,
            options: [{ label: "Continue", value: "continue", description: "Resume work" }],
          },
        ],
      },
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId: NodeId.make(`${name}-node`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: AT,
        resolvedAt: null,
      },
    ],
  };
}

const parentOf = (thread: FakeThread) => thread.sideChatOf ?? thread.providerSubagentOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  const settled = thread.settled || thread.olderSettled;
  return {
    ...(thread.pinnedAt === undefined ? {} : { pinnedAt: thread.pinnedAt }),
    ...(thread.pinOrderKey === undefined ? {} : { pinOrderKey: thread.pinOrderKey }),
    ...(thread.activeOrderKey === undefined ? {} : { activeOrderKey: thread.activeOrderKey }),
    ...(thread.snoozedUntil === undefined ? {} : { snoozedUntil: thread.snoozedUntil }),
    ...(thread.latestUserAuthoredMessageAt === undefined
      ? {}
      : { latestUserAuthoredMessageAt: thread.latestUserAuthoredMessageAt }),
    ...(thread.lastSnoozeWakeAt === undefined ? {} : { lastSnoozeWakeAt: thread.lastSnoozeWakeAt }),
    ...(thread.handoff === undefined ? {} : { handoff: thread.handoff }),
    id: thread.id,
    projectId: thread.projectId ?? PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
    ...(thread.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: thread.pendingBackgroundTasks }),
    ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
    ...(thread.delegatedFrom === undefined ? {} : { delegatedFrom: thread.delegatedFrom }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.providerSubagentOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: latest?.status === "running" ? latest.id : null,
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest?.status ?? "idle",
    pendingRuntimeRequest: thread.pendingRuntimeRequest ?? null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: thread.createdAt ?? AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: settled ? "settled" : null,
    settledAt: settled ? AT : null,
    lastVisitedAt: thread.lastVisitedAt === undefined ? AT : thread.lastVisitedAt,
    deletedAt: null,
    ...(thread.woke ? { snoozedAt: AT, snoozedUntil: WOKE_AT } : {}),
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: thread.id,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      ...(shell.pinnedAt === undefined ? {} : { pinnedAt: shell.pinnedAt }),
      ...(shell.pinOrderKey === undefined ? {} : { pinOrderKey: shell.pinOrderKey }),
      ...(shell.snoozedUntil === undefined ? {} : { snoozedUntil: shell.snoozedUntil }),
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      ...(shell.linkOrigin === undefined ? {} : { linkOrigin: shell.linkOrigin }),
      ...(shell.delegatedFrom === undefined ? {} : { delegatedFrom: shell.delegatedFrom }),
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: shell.createdAt,
      updatedAt: AT,
      archivedAt: thread.archived ? AT : null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: shell.lastVisitedAt ?? null,
      deletedAt: thread.deleted ? AT : null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: [],
    plans: [],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const shellSubscribers = new Set<Queue.Queue<OrchestrationV2ShellStreamItem>>();
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
const configSubscribers = new Set<Queue.Queue<ServerConfigStreamEvent>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<never, OrchestrationV2DispatchCommandError>;
}> = [];
let pendingAssetUrls: Array<Deferred.Deferred<AssetCreateUrlResult>> = [];
let sequence = 1;
const shellSnapshot = (): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: {
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects,
    threads: threads
      .filter((thread) => !thread.olderSettled && !thread.deleted && !thread.archived)
      .map(shellOf),
    archivedThreads: [],
  },
});
const lastPublishedConfig = new WeakMap<Queue.Queue<ServerConfigStreamEvent>, ServerConfig>();
const publishSnapshots = () => {
  const nextConfig = serverConfig();
  for (const subscriber of configSubscribers) {
    if (lastPublishedConfig.get(subscriber) !== nextConfig) {
      lastPublishedConfig.set(subscriber, nextConfig);
      Effect.runSync(Queue.offer(subscriber, { version: 1, type: "snapshot", config: nextConfig }));
    }
  }
  if (shellSubscribers.size > 0) {
    sequence += 1;
    for (const subscriber of shellSubscribers) {
      Effect.runSync(Queue.offerAll(subscriber, [shellSnapshot(), { kind: "synchronized" }]));
    }
  }
};
let vcsStatusSubscriber: Queue.Queue<VcsStatusStreamEvent> | null = null;

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

const subscribeServerConfig = () => {
  const initialConfig = serverConfig();
  return subscribe<ServerConfigStreamEvent>(
    [{ version: 1, type: "snapshot", config: initialConfig }],
    (queue) => {
      lastPublishedConfig.set(queue, initialConfig);
      configSubscribers.add(queue);
      return () => configSubscribers.delete(queue);
    },
  );
};

type FakeSendError = OrchestrationDispatchCommandError | OrchestrationV2ThreadLaunchError;
let sendHandler:
  | ((
      method: string,
      payload: OrchestrationV2Command | OrchestrationV2ThreadLaunchInput,
    ) => Effect.Effect<unknown, FakeSendError>)
  | null = null;

type RpcHandler = (input: never, environmentId: EnvironmentId) => unknown;
const handlers: Record<string, RpcHandler> = {
  // Every command is recorded. A scenario's deferred send answers message dispatches. Other
  // commands are accepted at once; a message dispatch only when the scenario asks, since a
  // pending command holds every later command on its thread. A held command stays unanswered
  // until `rejectPendingCommand`. Accepted commands' events never arrive.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    // A deferred send fails with its scenario's error; a held command with the V2 rejection.
    Effect.suspend(
      (): Effect.Effect<unknown, FakeSendError | OrchestrationV2DispatchCommandError> => {
        dispatched.push(command);
        const isSend = command.type === "message.dispatch";
        if (isSend && sendHandler)
          return sendHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command);
        if (!holdCommand(command)) {
          // An accepted fork joins the shell as the server's thread event would. Scenarios add
          // side chats themselves with addSideChat.
          if (
            acceptCommands &&
            command.type === "thread.fork" &&
            !command.sideChat &&
            shellSubscribers.size > 0
          ) {
            const fork: FakeThread = {
              id: command.targetThreadId,
              title: command.title ?? "Fork",
              runs: [],
              items: [],
            };
            threads = [...threads, fork];
            const event = {
              kind: "thread.updated",
              sequence: ++sequence,
              location: "active",
              thread: shellOf(fork),
            } as const;
            for (const queue of shellSubscribers) Effect.runSync(Queue.offer(queue, event));
            return Effect.succeed({ sequence });
          }
          if (!isSend) return Effect.succeed({ sequence: ++sequence });
          if (acceptCommands) return Effect.succeed({ sequence: sequence + 1 });
        }
        const reply = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
        pendingDispatches.push({ command, reply });
        return Deferred.await(reply);
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input: OrchestrationV2ThreadLaunchInput) =>
    sendHandler?.(ORCHESTRATION_V2_WS_METHODS.launchThread, input) ?? Effect.never,
  [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input: { readonly threadId: ThreadId }) =>
    Effect.sync(() => {
      const thread = threads.find((thread) => thread.id === input.threadId);
      if (!thread) throw new Error("Unknown synthetic thread");
      return projectionOf(thread);
    }),
  // Held like any other unanswered call, until `answerAssetUrls`.
  [WS_METHODS.assetsCreateUrl]: () =>
    Effect.suspend(() => {
      const reply = Deferred.makeUnsafe<AssetCreateUrlResult>();
      pendingAssetUrls.push(reply);
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: (_input, environmentId) =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      if (environmentId !== ENVIRONMENT_ID) return () => {};
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (_input, environmentId) =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [shellSnapshot(), { kind: "synchronized" }],
      (queue) => {
        if (environmentId !== ENVIRONMENT_ID) return () => {};
        shellSubscribers.add(queue);
        return () => {
          shellSubscribers.delete(queue);
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        { kind: "synchronized" },
      ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () =>
    subscribe<VcsStatusStreamEvent>([], (queue) => {
      vcsStatusSubscriber = queue;
      return () => {
        if (vcsStatusSubscriber === queue) vcsStatusSubscriber = null;
      };
    }),
  [WS_METHODS.subscribeServerConfig]: subscribeServerConfig,
};

// Unanswered calls stay pending, like a server that has not replied yet.
const clientOf = (environmentId: EnvironmentId) =>
  new Proxy(handlers, {
    get: (target, method: string) => (input: never) => {
      const handler = target[method];
      if (handler) return handler(input, environmentId);
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    },
  }) as unknown as WsRpcProtocolClient;

const session: Omit<EnvironmentConnectionLease["session"], "client"> = {
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig,
  ready: Effect.void,
  probe: Effect.void,
  socketOpened: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
};

type SecondaryFixture = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly threads: readonly FakeThread[];
  /** Its own agents; without them, those of the primary. */
  readonly providers?: ReadonlyArray<unknown>;
  /** Answers to RPCs that only this one gets. */
  readonly client?: Readonly<Record<string, unknown>>;
};
let secondaryFixture: SecondaryFixture | undefined;

function secondarySession(fixture: SecondaryFixture): EnvironmentConnectionLease["session"] {
  const config = {
    ...serverConfig(),
    ...(fixture.providers ? { providers: makeServerConfig(fixture.providers).providers } : {}),
    environment: {
      ...serverConfig().environment,
      environmentId: fixture.environmentId,
      label: fixture.label,
    },
  };
  const overrides: Record<string, unknown> = {
    ...fixture.client,
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
      subscribe<OrchestrationV2ShellStreamItem>([
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: sequence,
            projects: [project],
            threads: fixture.threads.map(shellOf),
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ]),
  };
  const baseClient = clientOf(fixture.environmentId);
  const client = new Proxy(overrides, {
    get: (target, prop: string) =>
      prop in target ? target[prop] : Reflect.get(baseClient as object, prop),
  }) as unknown as WsRpcProtocolClient;
  return {
    ...session,
    initialConfig: Effect.succeed(config),
    subscribeServerConfig: () =>
      subscribe([{ version: 1 as const, type: "snapshot" as const, config }]),
    client,
  };
}

/**
 * Stands in for client-runtime's ConnectionDriver: every connection opens the session above (or a
 * read-only secondary fixture if requested), so a second registered machine starts with the same
 * project and threads. Live updates reach only the first machine.
 */
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> => {
    const secondary =
      secondaryFixture?.environmentId === entry.target.environmentId ? secondaryFixture : undefined;
    const leased = secondary
      ? secondarySession(secondary)
      : { ...session, client: clientOf(entry.target.environmentId) };
    // Like the real driver, a connection is not up until its session is ready.
    return leased.ready.pipe(
      Effect.as({
        prepared: {
          environmentId: secondary?.environmentId ?? entry.target.environmentId,
          label: secondary?.label ?? entry.target.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session: leased,
        refusedRouteIds: [],
      }),
    );
  },
  preflight: () => Effect.succeed(true),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
// The app polls for its environment from import, before a test installs one. Hold that
// first discovery until then, so it neither asks the dev server nor waits for the next poll.
let releaseFirstDiscovery = () => {};
const firstInstall = new Promise<void>((resolve) => (releaseFirstDiscovery = resolve));
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname ===
  "/.well-known/t3/environment"
    ? firstInstall.then(() => globalThis.fetch(input, init))
    : realFetch(input, init);
const encodedDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(descriptor),
);

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<
      Pick<OrchestrationProjectShell, "id" | "title" | "pinnedAt" | "archivedAt"> &
        Partial<Pick<OrchestrationProjectShell, "repositoryIdentity">>
    >;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly providers?: ReadonlyArray<unknown>;
    readonly settings?: unknown;
    readonly scratchWorkspaceRoot?: string;
    readonly activeThreadReorder?: boolean;
    readonly guardedActiveThreadReorder?: boolean;
    readonly secondary?: SecondaryFixture;
    readonly pinnedThreadReorder?: boolean;
    /** Groups the project with its copy on another machine. */
    readonly repositoryIdentity?: OrchestrationProjectShell["repositoryIdentity"];
  },
): Disposable {
  threads = fixtures;
  secondaryFixture = options?.secondary;
  const hasIssues = fixtures.some((thread) => (thread.issues?.length ?? 0) > 0);
  const usesDefaultConfig =
    !hasIssues &&
    options?.providers === undefined &&
    options?.settings === undefined &&
    options?.scratchWorkspaceRoot === undefined &&
    options?.keybindings === undefined &&
    !options?.activeThreadReorder &&
    !options?.pinnedThreadReorder;
  baseServerConfig = usesDefaultConfig
    ? defaultServerConfig
    : {
        ...makeServerConfig(
          options?.providers ?? [CODEX_PROVIDER],
          hasIssues,
          options?.settings,
          options?.scratchWorkspaceRoot,
        ),
        keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
      };
  if (options?.activeThreadReorder || options?.pinnedThreadReorder) {
    baseServerConfig = {
      ...baseServerConfig,
      environment: {
        ...baseServerConfig.environment,
        capabilities: {
          ...baseServerConfig.environment.capabilities,
          ...(options.activeThreadReorder ? { threadActiveReorder: true } : {}),
          ...(options.guardedActiveThreadReorder
            ? { threadActiveReorderExpectedPosition: true }
            : {}),
          ...(options.pinnedThreadReorder ? { threadPinning: true, threadPinReorder: true } : {}),
        },
      },
    };
  }
  dispatched = [];
  pendingDispatches = [];
  pendingAssetUrls = [];
  acceptCommands = options?.acceptCommands === true;
  projects = [
    { ...project, repositoryIdentity: options?.repositoryIdentity ?? null },
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  publishSnapshots();
  holdCommand = options?.holdCommand ?? (() => false);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(encodedDescriptor);
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: AuthStandardClientScopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  releaseFirstDiscovery();
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      baseServerConfig = defaultServerConfig;
      sendHandler = null;
      dispatched = [];
      secondaryFixture = undefined;
      acceptCommands = false;
      projects = [project];
      holdCommand = () => false;
      pendingDispatches = [];
      pendingAssetUrls = [];
      publishSnapshots();
    },
  };
}

export async function updateFakeServerConfig(update: (config: ServerConfig) => ServerConfig) {
  baseServerConfig = update(baseServerConfig);
  await refreshFakeServerConfig();
}

/** Updates the config on a retained fixture connection after its advertised capabilities change. */
export async function refreshFakeServerConfig(): Promise<void> {
  const nextConfig = serverConfig();
  for (const queue of configSubscribers) {
    lastPublishedConfig.set(queue, nextConfig);
    await Effect.runPromise(
      Queue.offer(queue, { version: 1, type: "snapshot", config: nextConfig }),
    );
  }
}

/** Answers the oldest unanswered command with the server's rejection. */
/** Delivers a live event to the open thread's subscription, as the server streams one. */
export function pushThreadEvent(event: OrchestrationV2DomainEvent): void {
  const subscriber = threadSubscribers.get(event.threadId);
  if (subscriber === undefined) throw new Error(`No subscription to thread ${event.threadId}`);
  sequence += 1;
  Effect.runSync(Queue.offer(subscriber, { kind: "event", sequence, event }));
}

export async function rejectPendingCommand(message: string): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
        deliveryEvidence: {
          kind: "dispatch",
          commandId: pending.command.commandId,
          commandType: pending.command.type,
          threadId: "threadId" in pending.command ? (pending.command.threadId ?? null) : null,
          status: "rejected",
        },
      }),
    ),
  );
}

export function refusedLaunchError(
  input: OrchestrationV2ThreadLaunchInput,
  message = "Launch refused",
): OrchestrationV2ThreadLaunchError {
  return new OrchestrationV2ThreadLaunchError({
    commandId: input.commandId,
    projectId: input.projectId,
    message,
    deliveryEvidence: {
      kind: "launch",
      commandId: input.commandId,
      projectId: input.projectId,
      creation: { status: "rejected" },
      initialMessage:
        input.initialMessage === undefined
          ? { status: "not-requested" }
          : {
              status: "rejected",
              commandId: CommandId.make(`${input.commandId}:initial-message`),
              ...(input.initialMessage.messageId === undefined
                ? {}
                : { messageId: input.initialMessage.messageId }),
            },
    },
  });
}

export function hasPendingAssetUrl(): boolean {
  return pendingAssetUrls.length > 0;
}

/** Answers every held asset URL request, as a server that still has the file. */
export async function answerAssetUrls(): Promise<void> {
  const replies = pendingAssetUrls;
  pendingAssetUrls = [];
  for (const reply of replies) {
    await Effect.runPromise(
      Deferred.succeed(reply, { relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );
  }
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>["event"];

/** Answers one RPC method with `handler` until disposed. */
export function answerRpc(method: string, handler: RpcHandler): Disposable {
  const previous = handlers[method];
  handlers[method] = handler;
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}

/** Delivers one domain event, such as a run or turn-item update, to the thread's subscription. */
export async function emitThreadEvent(
  threadId: ThreadId,
  event: Pick<ThreadEvent, "type" | "payload">,
): Promise<void> {
  const queue = threadSubscribers.get(threadId);
  if (!queue) throw new Error(`No live subscription for ${threadId}`);
  sequence += 1;
  await Effect.runPromise(
    Queue.offer(queue, {
      kind: "event",
      sequence,
      event: { ...event, id: EventId.make(`event-${sequence}`), threadId, occurredAt: AT },
    } as OrchestrationV2ThreadStreamItem),
  );
}

/** Updates a fixture project and delivers the same shell event as a server mutation. */
export async function updateFakeProject(
  id: ProjectId,
  fields: Pick<OrchestrationProjectShell, "pinnedAt" | "archivedAt">,
): Promise<OrchestrationProjectShell> {
  const previous = projects.find((candidate) => candidate.id === id);
  if (!previous) throw new Error(`Unknown synthetic project ${id}`);
  const updated = { ...previous, ...fields };
  projects = projects.map((candidate) => (candidate.id === id ? updated : candidate));
  const event = { kind: "project.updated", sequence: ++sequence, project: updated } as const;
  for (const queue of shellSubscribers) {
    await Effect.runPromise(Queue.offer(queue, event));
  }
  return updated;
}

export function runningRun(
  threadId: ThreadId,
  id: string,
  ordinal: number,
  userMessageId: string,
  modelSelection?: ModelSelection,
) {
  return {
    ...run(threadId, RunId.make(id), ordinal, userMessageId, modelSelection),
    status: "running" as const,
    completedAt: null,
  };
}

export { userItem };

export async function emitVcsStatus(event: VcsStatusStreamEvent): Promise<void> {
  if (vcsStatusSubscriber === null) throw new Error("No VCS status subscription");
  await Effect.runPromise(Queue.offer(vcsStatusSubscriber, event));
}

export interface DeferredFakeSend {
  readonly method: string;
  readonly payload: OrchestrationV2Command | OrchestrationV2ThreadLaunchInput;
  readonly commit: (modelSelection?: ModelSelection) => Promise<void>;
  readonly acknowledge: () => void;
  readonly loseAcknowledgement: () => void;
  readonly reject: (error?: OrchestrationV2ThreadLaunchError) => void;
}

// Test-only controls, held by the fixture instead of a production global or endpoint.
// Commit and acknowledgement are independent: a lost ACK never invents committed evidence.
export function deferFakeSends(): {
  readonly requests: DeferredFakeSend[];
  [Symbol.dispose]: () => void;
} {
  const requests: DeferredFakeSend[] = [];
  const previous = sendHandler;
  sendHandler = (method, payload) =>
    Effect.callback<unknown, FakeSendError>((resume) => {
      let committed: FakeThread | undefined;
      const commit = async (modelSelection?: ModelSelection) => {
        if (committed) return;
        if ("type" in payload && payload.type !== "message.dispatch")
          throw new OrchestrationDispatchCommandError({
            message: "Expected a synthetic message dispatch",
          });
        const threadId = payload.threadId;
        if (!threadId)
          throw new OrchestrationDispatchCommandError({
            message: "The prepared request must supply its target thread ID",
          });
        const initial = "initialMessage" in payload ? payload.initialMessage : undefined;
        const messageId = "messageId" in payload ? payload.messageId : initial?.messageId;
        const text = "text" in payload ? payload.text : initial?.text;
        if (!messageId || text === undefined)
          throw new OrchestrationDispatchCommandError({
            message: "Expected captured message identity",
          });
        const prior = threads.find((thread) => thread.id === threadId);
        if (prior?.runs.some((run) => run.userMessageId === messageId)) {
          committed = prior;
          return;
        }
        const runId = RunId.make(`synthetic-${messageId}`);
        const nextRun = runningRun(
          threadId,
          runId,
          (prior?.runs.length ?? 0) + 1,
          messageId,
          modelSelection,
        );
        const nextItem = {
          ...userItem(threadId, runId, messageId, prior?.items.length ?? 0, text),
          messageId,
        };
        // The fixture's other fields, such as a side chat's parent, survive the commit.
        committed = {
          ...prior,
          id: threadId,
          title: prior?.title ?? ("title" in payload ? payload.title : "Synthetic send"),
          ...(modelSelection ? { modelSelection } : {}),
          runs: [...(prior?.runs ?? []), nextRun],
          items: [...(prior?.items ?? []), nextItem],
        };
        threads = [...threads.filter((thread) => thread.id !== threadId), committed];
        sequence += 1;
        const queue = threadSubscribers.get(threadId);
        if (queue)
          await Effect.runPromise(
            Queue.offer(queue, {
              kind: "snapshot",
              snapshotSequence: sequence,
              projection: projectionOf(committed),
            }),
          );
        for (const shellQueue of shellSubscribers)
          await Effect.runPromise(
            Queue.offer(shellQueue, {
              kind: "thread.updated",
              location: "active",
              sequence,
              thread: { ...shellOf(committed), status: "running", activeRunId: runId },
            }),
          );
      };
      requests.push({
        method,
        payload,
        commit,
        acknowledge: () => {
          if (method === ORCHESTRATION_V2_WS_METHODS.launchThread) {
            if (!committed)
              throw new OrchestrationDispatchCommandError({
                message: "Commit the synthetic launch before acknowledging it",
              });
            resume(
              Effect.succeed({
                threadId: committed.id,
                projection: projectionOf(committed),
                resumed: false,
              } satisfies OrchestrationV2ThreadLaunchResult),
            );
          } else resume(Effect.succeed({ sequence }));
        },
        loseAcknowledgement: () =>
          resume(
            Effect.fail(
              new OrchestrationDispatchCommandError({
                message: "Synthetic reply lost after dispatch",
              }),
            ),
          ),
        reject: (error) =>
          resume(
            Effect.fail(
              error ??
                new OrchestrationDispatchCommandError({
                  message: "Synthetic rejection; no committed evidence",
                }),
            ),
          ),
      });
    });
  return {
    requests,
    [Symbol.dispose]: () => {
      for (const request of requests) request.reject();
      sendHandler = previous;
    },
  };
}

/** Refreshes a retained shell connection after a scenario replaces its fixture roster. */
export async function refreshFakeShell(): Promise<void> {
  sequence += 1;
  for (const queue of shellSubscribers) {
    await Effect.runPromise(Queue.offer(queue, shellSnapshot()));
  }
}
