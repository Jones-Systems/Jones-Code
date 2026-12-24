import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepoFreshnessStatus } from "@t3tools/contracts/jones/repoFreshness";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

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

  const { visible, resolvedKeys } = repoFreshnessIncidents(rows, [], NOW_MS);
  expect(visible.map((row) => row.projectId)).toEqual(["stale-blocked", "stale-clean"]);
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
  expect(
    repoFreshnessIncidents(
      [healthRow("stale", { behindCount: 100, behindSinceMs: NOW_MS - 24 * HOUR_MS })],
      dismissed,
      NOW_MS,
    ).visible,
  ).toHaveLength(0);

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
