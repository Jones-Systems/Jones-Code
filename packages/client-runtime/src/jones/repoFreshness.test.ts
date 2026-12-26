import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepoFreshnessStatus } from "@t3tools/contracts/jones/repoFreshness";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ScheduledTask, type ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  buildMains,
  createMainWatchersAtom,
  type MainWatcher,
  mainRowDetail,
  mainsBadge,
  mainsHeading,
  mainsSummary,
} from "./mains/index.ts";
import {
  createRepoFreshnessAtoms,
  REPO_FRESHNESS_BEHIND_DURATION_MS,
  repoFreshnessIncidents,
  repoFreshnessTarget,
} from "./repoFreshness.ts";

const selected = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("remote-owner"),
  label: "Selected remote",
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test",
});
const projectId = ProjectId.make("same-project");
const status: RepoFreshnessStatus = {
  projectId,
  target: { status: "resolved", remoteName: "origin" },
  cadenceSeconds: 0,
  latestVerified: null,
  latestAttempt: null,
  freshness: "unknown",
  sampledAtMs: 123,
};

it.effect.each([false, true])(
  "uses the selected session and checks its advertised capability %s",
  (supported) =>
    Effect.gen(function* () {
      const requests: ProjectId[] = [];
      const session = {
        initialConfig: Effect.succeed({
          environment: { capabilities: supported ? { repoFreshness: true } : {} },
        }),
        client: {
          [WS_METHODS.vcsGetRepoFreshness]: (input: { projectId: ProjectId }) =>
            Effect.sync(() => {
              requests.push(input.projectId);
              return status;
            }),
        },
      } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: selected,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
          desired: true,
          network: "online",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (id, effect) => {
        expect(id).toBe(selected.environmentId);
        return Effect.provideService(
          effect,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisor,
        );
      };
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        id,
        stream,
      ) => {
        expect(id).toBe(selected.environmentId);
        return Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisor,
        );
      };
      const runtime = Atom.runtime(
        Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
          entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
            new Map(),
          ),
          networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          run,
          followStream,
        }),
      );
      const atom = createRepoFreshnessAtoms(runtime).status(
        repoFreshnessTarget({ environmentId: selected.environmentId, projectId }),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const answer = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
      if (supported) {
        expect(yield* answer).toEqual(status);
        expect(requests).toEqual([projectId]);
      } else {
        expect(yield* answer.pipe(Effect.flip)).toMatchObject({
          _tag: "RepoFreshnessUnavailableError",
        });
        expect(requests).toEqual([]);
      }
    }),
);

const HOUR_MS = 60 * 60 * 1_000;
const NOW_MS = 1_750_000_000_000;

const healthRow = (
  id: string,
  overrides: {
    behindCount?: number | null;
    behindSinceMs?: number | null;
    omitBehindSinceMs?: boolean;
    blocker?:
      | "empty_index_or_no_checkout"
      | "dirty_worktree"
      | "non_default_branch"
      | "detached_head"
      | "diverged_or_ahead"
      | "fetch_or_auth_failed"
      | "checkout_policy"
      | "checkout_unverified"
      | null;
    branchName?: string | null;
  } = {},
) => {
  const localDefault = {
    branchName: overrides.branchName === undefined ? "main" : overrides.branchName,
    aheadCount: 0,
    behindCount: overrides.behindCount === undefined ? 1 : overrides.behindCount,
    ...(overrides.omitBehindSinceMs
      ? {}
      : {
          behindSinceMs:
            overrides.behindSinceMs === undefined
              ? NOW_MS - REPO_FRESHNESS_BEHIND_DURATION_MS
              : overrides.behindSinceMs,
        }),
    lastVerifiedAtMs: NOW_MS,
    autoPull: true,
    blocker: overrides.blocker ?? null,
  };
  return {
    environmentId: selected.environmentId,
    environmentLabel: "Host",
    projectId: ProjectId.make(id),
    projectTitle: id,
    checking: false,
    localDefault,
  };
};

it("alerts only after 12 hours behind, excludes non-default/detached checkouts, and sorts oldest first", () => {
  const rows = [
    healthRow("recent-clean", { behindCount: 80, behindSinceMs: NOW_MS - 11 * HOUR_MS }),
    healthRow("recent-blocked", {
      behindCount: 5,
      behindSinceMs: NOW_MS - 2 * HOUR_MS,
      blocker: "dirty_worktree",
    }),
    healthRow("non-default", {
      behindCount: 90,
      behindSinceMs: NOW_MS - 48 * HOUR_MS,
      blocker: "non_default_branch",
    }),
    healthRow("detached", {
      behindCount: 90,
      behindSinceMs: NOW_MS - 48 * HOUR_MS,
      blocker: "detached_head",
    }),
    healthRow("current", { behindCount: 0, behindSinceMs: null }),
    healthRow("stale-clean", { behindCount: 3, behindSinceMs: NOW_MS - 12 * HOUR_MS }),
    healthRow("stale-blocked", {
      behindCount: 2,
      behindSinceMs: NOW_MS - 36 * HOUR_MS,
      blocker: "dirty_worktree",
    }),
    healthRow("unknown-since", { behindCount: 60, behindSinceMs: null }),
  ];

  const { visible, resolvedKeys, nextDeadlineMs } = repoFreshnessIncidents(rows, [], NOW_MS);
  expect(visible.map((row) => row.projectId)).toEqual(["stale-blocked", "stale-clean"]);
  expect(nextDeadlineMs).toBe(NOW_MS + 1 * HOUR_MS);
  for (const id of [
    "recent-clean",
    "recent-blocked",
    "non-default",
    "detached",
    "current",
    "unknown-since",
  ]) {
    expect(resolvedKeys.has(JSON.stringify([selected.environmentId, id]))).toBe(true);
  }
});

it("suppresses dismissed incidents for 12 hours and re-alerts after 12 hours or on a new blocker", () => {
  const row = healthRow("stale", {
    behindCount: 10,
    behindSinceMs: NOW_MS - 24 * HOUR_MS,
    blocker: null,
  });
  const key = JSON.stringify([selected.environmentId, "stale"]);

  const dismissed = [
    {
      key,
      branchName: "main",
      behindCount: 10,
      blocker: null,
      dismissedAtMs: NOW_MS - 11 * HOUR_MS,
    },
  ];
  const suppressed = repoFreshnessIncidents(
    [healthRow("stale", { behindCount: 100, behindSinceMs: NOW_MS - 24 * HOUR_MS })],
    dismissed,
    NOW_MS,
  );
  expect(suppressed.visible).toHaveLength(0);
  expect(suppressed.nextDeadlineMs).toBe(NOW_MS + 1 * HOUR_MS);

  expect(
    repoFreshnessIncidents(
      [row],
      [
        {
          key,
          branchName: "main",
          behindCount: 10,
          blocker: null,
          dismissedAtMs: NOW_MS - REPO_FRESHNESS_BEHIND_DURATION_MS,
        },
      ],
      NOW_MS,
    ).visible,
  ).toHaveLength(1);

  expect(
    repoFreshnessIncidents(
      [
        healthRow("stale", {
          behindCount: 10,
          behindSinceMs: NOW_MS - 24 * HOUR_MS,
          blocker: "dirty_worktree",
        }),
      ],
      dismissed,
      NOW_MS,
    ).visible,
  ).toHaveLength(1);
});

it("falls back to commit-count threshold for legacy servers without behindSinceMs", () => {
  const rows = [
    healthRow("legacy-small-blocked", {
      behindCount: 1,
      omitBehindSinceMs: true,
      blocker: "dirty_worktree",
    }),
    healthRow("legacy-49", { behindCount: 49, omitBehindSinceMs: true }),
    healthRow("legacy-50", { behindCount: 50, omitBehindSinceMs: true }),
    healthRow("legacy-non-default", {
      behindCount: 80,
      omitBehindSinceMs: true,
      blocker: "non_default_branch",
    }),
  ];
  const { visible } = repoFreshnessIncidents(rows, [], NOW_MS);
  expect(visible.map((row) => row.projectId)).toEqual(["legacy-50"]);

  const key = JSON.stringify([selected.environmentId, "legacy-50"]);
  const legacyDismissed = [{ key, branchName: "main", behindCount: 50, blocker: null }];
  expect(
    repoFreshnessIncidents(
      [healthRow("legacy-50", { behindCount: 99, omitBehindSinceMs: true })],
      legacyDismissed,
      NOW_MS,
    ).visible,
  ).toHaveLength(0);
  expect(
    repoFreshnessIncidents(
      [healthRow("legacy-50", { behindCount: 100, omitBehindSinceMs: true })],
      legacyDismissed,
      NOW_MS,
    ).visible,
  ).toHaveLength(1);
});

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MINUTE = 60_000;
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * MINUTE));
const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");
const decodeTask = Schema.decodeUnknownSync(ScheduledTask);

function makeTask(
  repository: string,
  status: Partial<NonNullable<ScheduledTask["mainStatus"]>> | null = {},
  fields: Record<string, unknown> = {},
): ScheduledTask {
  return decodeTask({
    id: `watch-${repository}`,
    title: `Watch ${repository}`,
    prompt: "Look into the break.",
    enabled: true,
    schedule: { type: "interval", everyMs: 10 * MINUTE },
    projectId: "project",
    threadId: `thread-${repository}`,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: ago(9_000),
    updatedAt: ago(9_000),
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    ...(status === null
      ? {}
      : {
          mainStatus: {
            repository: repository.includes("/") ? repository : `acme/${repository}`,
            branch: "main",
            state: "green",
            finishedAt: ago(12),
            redSince: null,
            failure: null,
            runUrl: null,
            checkedAt: ago(4),
            ...status,
          },
        }),
    ...fields,
  });
}

const idle = {
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  runtime: null,
  pullRequests: [],
} as unknown as NonNullable<MainWatcher["thread"]>;

const watch = (
  task: ScheduledTask,
  thread: Partial<NonNullable<MainWatcher["thread"]>> | null = {},
  environmentId = vps,
): MainWatcher => ({
  environmentId,
  task: { ...task, mainStatus: task.mainStatus! },
  thread: thread && { ...idle, ...thread },
});
const build = (watchers: ReadonlyArray<MainWatcher>, connected: ReadonlyArray<string> = [vps]) =>
  buildMains(watchers, (id) => connected.includes(id), NOW)!;
const running = { runtime: { status: "running" } } as Partial<NonNullable<MainWatcher["thread"]>>;
const red = (sinceMinutes: number, failure: string | null = null) =>
  ({ state: "red", redSince: ago(sinceMinutes), failure }) as const;
const openFix = {
  pullRequests: [{ repository: "Acme/Fixing", source: "created", snapshot: { state: "open" } }],
} as unknown as Partial<NonNullable<MainWatcher["thread"]>>;

describe("buildMains", () => {
  it("says nothing when no enabled task has reported a main", () => {
    expect(buildMains([], () => true, NOW)).toBeNull();
  });

  it("dates an all-green summary by its oldest result", () => {
    const mains = build([
      watch(makeTask("beacon", { finishedAt: ago(90) })),
      watch(makeTask("atlas")),
    ]);
    expect(mains.tone).toBe("green");
    expect(mainsBadge(mains)).toBeNull();
    expect(mainsHeading(mains, mSource)).toBe("All 2 green");
    expect(mainsSummary(mains, mSource, NOW)).toBe("Mains: all 2 green as of 1h ago");
    expect(mains.green.map((row) => [row.name, mainRowDetail(row, mSource, NOW)])).toEqual([
      ["atlas", "Green as of 12m ago"],
      ["beacon", "Green as of 1h ago"],
    ]);
  });

  it("orders breaks by who must act, then by how long, and labels them from real state", () => {
    const reported = { lastRunAt: ago(20), lastRunStatus: "succeeded" };
    const mains = build([
      watch(makeTask("atlas")),
      watch(makeTask("newest", red(5))),
      watch(makeTask("fixing", red(60, "Server tests")), openFix),
      watch(makeTask("told", red(30), reported)),
      watch(makeTask("broken-again", red(10), reported)),
      watch(makeTask("busy", red(300)), running),
      watch(makeTask("asking", red(1)), { ...running, hasPendingUserInput: true }),
      watch(makeTask("lost", { state: "unknown", finishedAt: null })),
    ]);
    expect(mains.tone).toBe("red");
    expect(mainsBadge(mains)).toBe("6");
    expect(mains.red.map((row) => [row.name, row.action])).toEqual([
      ["asking", "needs_you"],
      ["busy", "diagnosing"],
      ["fixing", "fix_open"],
      ["told", "reported"],
      ["broken-again", null],
      ["newest", null],
    ]);
    expect(mainRowDetail(mains.red[2]!, mSource, NOW)).toBe(
      "Server tests · red 1h · as of 12m ago",
    );
    expect(mainRowDetail(mains.unknown[0]!, mSource, NOW)).toBe(
      "Can't check · last check gave no result",
    );
    expect(mainsSummary(mains, mSource, NOW)).toBe(
      "Mains: 6 broken, 1 green, 1 can't be checked. Oldest result 12m ago",
    );
  });

  it("keeps the badge two characters wide", () => {
    const mains = build(Array.from({ length: 12 }, (_, i) => watch(makeTask(`r${i}`, red(i)))));
    expect(mainsBadge(mains)).toBe("9+");
  });

  it.each([
    { age: 30, connected: [vps], doubt: null },
    { age: 31, connected: [vps], doubt: "stale" },
    { age: 1, connected: [laptop], doubt: "disconnected" },
  ])("never calls a $doubt result green ($age minutes old)", ({ age, connected, doubt }) => {
    const mains = build(
      [
        watch(makeTask("atlas", { checkedAt: ago(age) })),
        watch(makeTask("beacon", { ...red(50), checkedAt: ago(age) }), running),
      ],
      connected,
    );
    const rows = [...mains.red, ...mains.unknown, ...mains.green];
    expect(rows.map((row) => row.doubt)).toEqual([doubt, doubt]);
    if (doubt === null) return;
    expect(mains.tone).toBe("unknown");
    expect(mainsBadge(mains)).toBe("?");
    expect(mains.unknown.map((row) => row.lastSeenRed)).toEqual([true, false]);
    // Only a connected computer's threads say anything about now.
    expect(mains.unknown[0]!.action).toBe(doubt === "stale" ? "diagnosing" : null);
  });

  it("counts a main watched from two computers once, by the usable then newest result", () => {
    const watchers = [
      watch(makeTask("atlas", { checkedAt: ago(1) }), {}, laptop),
      watch(makeTask("Acme/Atlas", { ...red(9), checkedAt: ago(3) }), {}, vps),
    ];
    expect(build(watchers, [laptop, vps]).green).toHaveLength(1);
    expect(build(watchers, [vps])).toMatchObject({
      red: [{ threadRef: { environmentId: vps } }],
      unknown: [],
      green: [],
    });
  });

  it("tells repositories with the same name apart", () => {
    const mains = build([watch(makeTask("acme/app")), watch(makeTask("zeta/app"))]);
    expect(mains.green.map((row) => row.name)).toEqual(["acme/app", "zeta/app"]);
  });
});

it("merges the watchers of every environment and keeps a dropped one's last list", () => {
  const listed = (...tasks: ReadonlyArray<ScheduledTask>): ScheduledTaskListResult => ({ tasks });
  const lists = new Map([
    [
      laptop,
      AsyncResult.success(
        listed(makeTask("atlas"), makeTask("plain", null), makeTask("off", {}, { enabled: false })),
      ),
    ],
    [vps, AsyncResult.success(listed(makeTask("beacon", red(5))), { waiting: true })],
  ]);
  const watchers = createMainWatchersAtom({
    scheduledTasks: Atom.family((id: EnvironmentId) =>
      Atom.make<AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>>(
        lists.get(id) ?? AsyncResult.initial(),
      ),
    ),
    threadShell: () => Atom.make(null),
  });
  const registry = AtomRegistry.make();
  expect(registry.get(watchers(""))).toEqual([]);
  const merged = registry.get(watchers(`${laptop}\n${vps}\nnever-answered`));
  expect(merged.map((item) => [item.environmentId, item.task.mainStatus.repository])).toEqual([
    [laptop, "acme/atlas"],
    [vps, "acme/beacon"],
  ]);
  const mains = build(merged, [laptop]);
  expect(mains.green.map((row) => row.name)).toEqual(["atlas"]);
  expect(mains.unknown).toMatchObject([{ name: "beacon", doubt: "disconnected", action: null }]);
});
