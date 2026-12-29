// The camera runs against older revisions, so optional fake-environment helpers are detected
// at runtime. Record unsupported fixture fields in the frame.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as FakeEnv from "../../../../test/fakeEnvironment";

/** The fake environment's own fixture time, so seeded timestamps and the page's Date agree. */
const SYNTHETIC_NOW_ISO = "2026-03-17T19:12:28.000Z";

export interface SeedExchange {
  readonly user: string;
  readonly assistant: string;
}

/** `input` waits for an answer, and `done` leaves the last reply unread. */
export type SeedThreadState = "idle" | "running" | "settled" | "woke" | "input" | "done";

export interface SeedThread {
  /** Also the route segment; make it unique per scene and theme. */
  readonly id: string;
  readonly title: string;
  /** A `SeedProject.key`. Omitted threads belong to the fake environment's own project. */
  readonly project?: string;
  readonly exchanges: ReadonlyArray<SeedExchange>;
  readonly state?: SeedThreadState;
  readonly sideChatOf?: string;
}

export interface SeedScript {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly icon: "play" | "test" | "lint" | "configure" | "build" | "debug";
}

export interface SeedProject {
  readonly key: string;
  readonly title: string;
  readonly scripts?: ReadonlyArray<SeedScript>;
}

/** One diff line: a prefix (context, added, removed) and its text. */
export type SeedDiffOp = readonly [" " | "+" | "-", string];

export interface SeedDiffFile {
  readonly path: string;
  readonly ops: ReadonlyArray<SeedDiffOp>;
}

export interface SeedDiff {
  readonly branch: string;
  readonly baseRef: string;
  readonly files: ReadonlyArray<SeedDiffFile>;
}

export interface VisualSeed {
  readonly threads: ReadonlyArray<SeedThread>;
  /** Synthetic same-origin reads a scene needs in addition to the standard fake. */
  readonly http?: (
    path: string,
    fallback: () => Promise<Response>,
    query: URLSearchParams,
    headers: Headers,
  ) => Promise<Response>;
  readonly projects?: ReadonlyArray<SeedProject>;
  /** The thread the memory router opens, or null for the app's index. */
  readonly route: { readonly threadId: string } | null;
  /** Server capabilities to advertise on top of the fake environment's own. */
  readonly serverCapabilities?: Readonly<Record<string, unknown>>;
  /** Accept every dispatched command at once, as the fake's `acceptCommands` option. */
  readonly acceptCommands?: boolean;
  /** Serves a branch with these changes to the thread's diff and Git controls. */
  readonly diff?: SeedDiff;
  /** Opens a right-panel surface for a thread before the app mounts. */
  readonly rightPanel?: { readonly threadId: string; readonly kind: "diff" };
}

export interface InstalledEnvironment extends Disposable {
  readonly ignoredSeedFields: ReadonlyArray<string>;
  dispatchedCommands(): ReturnType<typeof FakeEnv.dispatchedCommands>;
  /** What the server would do after a side chat fork: add its thread and refresh the shell. */
  addSideChat(input: {
    readonly id: string;
    readonly parentId: string;
    readonly title: string;
  }): Promise<void>;
}

const fakeExports = FakeEnv as unknown as Readonly<Record<string, unknown>>;
function hasFakeExport(name: string): boolean {
  return typeof fakeExports[name] === "function";
}

/** The app route of a thread in the fake environment. */
export function threadPath(threadId: string): string {
  return `/${FakeEnv.ENVIRONMENT_ID}/${threadId}`;
}

export function threadRefFor(threadId: string): ScopedThreadRef {
  return scopeThreadRef(FakeEnv.ENVIRONMENT_ID, ThreadId.make(threadId));
}

/**
 * Freezes `Date` at the fake environment's fixture time and nothing else. Timers and
 * requestAnimationFrame keep running, so the app renders and settles normally while every
 * relative timestamp it shows stays the same from one run to the next.
 */
export function freezeSyntheticClock(): Disposable {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(SYNTHETIC_NOW_ISO));
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

function buildThread(
  seed: SeedThread,
  projectIds: ReadonlyMap<string, ProjectId>,
  ignored: Set<string>,
): FakeEnv.FakeThread {
  const base =
    seed.state === "input" && hasFakeExport("threadWithQuestion")
      ? FakeEnv.threadWithQuestion(seed.id, "Which option should I use?")
      : FakeEnv.threadWithHistory(seed.id, seed.exchanges.length);
  const question = seed.state === "input" ? base.runtimeRequests?.[0] : undefined;
  if (seed.state === "input" && !question) ignored.add("thread.state=input");
  const items: FakeEnv.FakeThread["items"] = base.items.map((item, index) => {
    const exchange = seed.exchanges[Math.floor(index / 2)];
    if (exchange === undefined) return item;
    if (item.type === "user_message") return { ...item, text: exchange.user };
    if (item.type === "assistant_message") return { ...item, text: exchange.assistant };
    return item;
  });

  let runs = base.runs;
  let finalItems = items;
  if (seed.state === "running") {
    const lastRun = base.runs.at(-1);
    const lastItem = items.at(-1);
    if (hasFakeExport("runningRun") && lastRun && lastItem?.type === "assistant_message") {
      runs = [
        ...base.runs.slice(0, -1),
        FakeEnv.runningRun(base.id, lastRun.id, lastRun.ordinal, lastRun.userMessageId),
      ];
      finalItems = [
        ...items.slice(0, -1),
        { ...lastItem, streaming: true, status: "running" as const, completedAt: null },
      ];
    } else {
      ignored.add("thread.state=running");
    }
  }

  const completedAt = seed.state === "done" ? runs.at(-1)?.completedAt : undefined;
  if (seed.state === "done" && !completedAt) ignored.add("thread.state=done");
  const projectId = seed.project === undefined ? undefined : projectIds.get(seed.project);
  if (seed.project !== undefined && projectId === undefined) {
    ignored.add(`thread.project=${seed.project}`);
  }
  return {
    ...base,
    title: seed.title,
    runs,
    items: finalItems,
    ...(projectId === undefined ? {} : { projectId }),
    ...(seed.state === "settled" ? { settled: true as const } : {}),
    ...(seed.state === "woke" ? { woke: true as const } : {}),
    ...(completedAt ? { lastVisitedAt: DateTime.subtract(completedAt, { seconds: 1 }) } : {}),
    ...(question
      ? {
          pendingRuntimeRequest: {
            id: question.id,
            kind: question.kind,
            createdAt: question.createdAt,
          },
        }
      : {}),
    ...(seed.sideChatOf === undefined ? {} : { sideChatOf: ThreadId.make(seed.sideChatOf) }),
  };
}

function buildPatch(file: SeedDiffFile): string {
  const oldCount = file.ops.filter(([prefix]) => prefix !== "+").length;
  const newCount = file.ops.filter(([prefix]) => prefix !== "-").length;
  return [
    `diff --git a/${file.path} b/${file.path}`,
    "index 1a2b3c4..5d6e7f8 100644",
    `--- a/${file.path}`,
    `+++ b/${file.path}`,
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...file.ops.map(([prefix, text]) => `${prefix}${text}`),
    "",
  ].join("\n");
}

function fileStat(file: SeedDiffFile) {
  return {
    path: file.path,
    previousPath: null,
    changeType: "change" as const,
    additions: file.ops.filter(([prefix]) => prefix === "+").length,
    deletions: file.ops.filter(([prefix]) => prefix === "-").length,
  };
}

// A stream that delivers its first value and then stays open, like a live subscription.
function heldOpen<A>(first: A) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, [first]);
      return Stream.fromQueue(queue);
    }),
  );
}

function vcsStatusEvent(diff: SeedDiff) {
  const stats = diff.files.map(fileStat);
  const insertions = stats.reduce((total, stat) => total + stat.additions, 0);
  const deletions = stats.reduce((total, stat) => total + stat.deletions, 0);
  return {
    _tag: "snapshot",
    local: {
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: diff.branch,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: stats.map((stat) => ({
          path: stat.path,
          insertions: stat.additions,
          deletions: stat.deletions,
        })),
        fileCount: stats.length,
        insertions,
        deletions,
      },
      branchChanges: { baseRef: diff.baseRef, insertions, deletions },
    },
    remote: { hasUpstream: true, aheadCount: 1, behindCount: 0, pr: null },
  };
}

interface DiffPreviewInput {
  readonly cwd: string;
  readonly file?: { readonly path: string };
}

function diffPreview(diff: SeedDiff, input: DiffPreviewInput) {
  // A single-file read gets just that file's patch, as the server would return.
  const requested = input.file?.path;
  const selected =
    requested === undefined ? diff.files : diff.files.filter((file) => file.path === requested);
  const patch = selected.map(buildPatch).join("");
  return {
    cwd: input.cwd,
    generatedAt: DateTime.makeUnsafe(SYNTHETIC_NOW_ISO),
    sources: [
      {
        id: `branch-range:${diff.baseRef}...${diff.branch}`,
        kind: "branch-range" as const,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Fixed synthetic diff response.
        title: `Changes against ${diff.baseRef}`,
        baseRef: diff.baseRef,
        headRef: diff.branch,
        diff: patch,
        diffHash: `visuals-${patch.length}-${selected.length}`,
        truncated: false,
        patchesDeferred: false,
        files: selected.map(fileStat),
      },
    ],
  };
}

type ServerConfigUpdater = Parameters<typeof FakeEnv.updateFakeServerConfig>[0];
type ServerConfigValue = Parameters<ServerConfigUpdater>[0];

/**
 * Installs the seed's fixtures into the fake environment and returns what the scene needs to
 * observe it. Dispose it after the app unmounts.
 */
export async function installSeed(seed: VisualSeed): Promise<InstalledEnvironment> {
  const ignored = new Set<string>();
  // installFakeEnvironment's options cannot be enumerated, so one is trusted only if the
  // installed revision's own source names it.
  const installSource = Function.prototype.toString.call(FakeEnv.installFakeEnvironment);
  const optionSupported = (name: string) => new RegExp(`\\b${name}\\b`).test(installSource);

  const projectIds = new Map<string, ProjectId>();
  const extraProjects: Array<{
    id: ProjectId;
    title: string;
    scripts?: ReadonlyArray<SeedScript & { runOnWorktreeCreate: false }>;
  }> = [];
  for (const project of seed.projects ?? []) {
    const id = ProjectId.make(`project-visuals-${project.key}`);
    projectIds.set(project.key, id);
    const scripts = project.scripts?.map((script) => ({
      ...script,
      runOnWorktreeCreate: false as const,
    }));
    extraProjects.push({
      id,
      title: project.title,
      ...(scripts === undefined ? {} : { scripts }),
    });
  }
  const projectsSupported = extraProjects.length === 0 || optionSupported("extraProjects");
  if (!projectsSupported) {
    ignored.add("projects");
    projectIds.clear();
  }

  // The same array is handed to the fake, so threads pushed later reach its next shell refresh.
  const fixtures: FakeEnv.FakeThread[] = seed.threads.map((thread) =>
    buildThread(thread, projectIds, ignored),
  );
  const installation = FakeEnv.installFakeEnvironment(fixtures, {
    ...(seed.acceptCommands === true && optionSupported("acceptCommands")
      ? { acceptCommands: true }
      : {}),
    ...(extraProjects.length > 0 && projectsSupported ? { extraProjects } : {}),
  });
  if (seed.acceptCommands === true && !optionSupported("acceptCommands")) {
    ignored.add("acceptCommands");
  }
  const disposables: Disposable[] = [installation];

  try {
    const http = seed.http;
    if (http) {
      const fallback = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          window.location.href,
        );
        const read = () => fallback(input, init);
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        return url.origin === window.location.origin && method === "GET"
          ? http(
              url.pathname,
              read,
              url.searchParams,
              new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
            )
          : read();
      };
      disposables.push({
        [Symbol.dispose]: () => {
          globalThis.fetch = fallback;
        },
      });
    }
    const capabilities = seed.serverCapabilities;
    if (capabilities !== undefined && Object.keys(capabilities).length > 0) {
      if (hasFakeExport("updateFakeServerConfig")) {
        await FakeEnv.updateFakeServerConfig((config: ServerConfigValue): ServerConfigValue => ({
          ...config,
          environment: {
            ...config.environment,
            // Capability keys are open-ended on the wire; a revision that does not know one
            // simply carries it unread.
            capabilities: {
              ...config.environment.capabilities,
              ...capabilities,
            } as unknown as ServerConfigValue["environment"]["capabilities"],
          },
        }));
      } else {
        for (const key of Object.keys(capabilities)) ignored.add(`serverCapabilities.${key}`);
      }
    }

    if (seed.diff !== undefined) {
      const diff = seed.diff;
      if (hasFakeExport("answerRpc")) {
        // These replace the fake's single-slot status stream, which only its last subscriber
        // receives; every consumer of the branch's status gets the snapshot.
        disposables.push(
          FakeEnv.answerRpc(WS_METHODS.subscribeVcsStatus, () => heldOpen(vcsStatusEvent(diff))),
          FakeEnv.answerRpc(WS_METHODS.reviewGetDiffPreview, (input: DiffPreviewInput) =>
            Effect.succeed(diffPreview(diff, input)),
          ),
        );
      } else {
        ignored.add("diff");
      }
    }
  } catch (error) {
    for (const disposable of disposables.reverse()) disposable[Symbol.dispose]();
    throw error;
  }

  return {
    ignoredSeedFields: [...ignored].sort(),
    dispatchedCommands: () => FakeEnv.dispatchedCommands(),
    async addSideChat({ id, parentId, title }) {
      fixtures.push({
        ...FakeEnv.threadWithHistory(id, 0),
        sideChatOf: ThreadId.make(parentId),
        title,
      });
      await FakeEnv.refreshFakeShell();
    },
    [Symbol.dispose]: () => {
      for (const disposable of [...disposables].reverse()) disposable[Symbol.dispose]();
    },
  };
}
