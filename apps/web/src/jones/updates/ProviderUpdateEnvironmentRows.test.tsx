/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import type { Dispatch, SetStateAction } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AuthProvidersManageScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { buildLocalEnvironmentUpdateGroups } from "~/components/ProviderUpdateLaunchNotification.logic";
import type {
  LocalEnvironmentUpdateGroup,
  ProviderUpdateCandidate,
} from "~/components/ProviderUpdateLaunchNotification.logic";

const testState = vi.hoisted(() => ({
  groups: [] as LocalEnvironmentUpdateGroup[],
  disconnected: false,
  permittedEnvironmentIds: new Set<EnvironmentId>(),
  updateProvider: vi.fn(),
}));

const hooks = vi.hoisted(() => {
  let cursor = 0;
  let slots: unknown[] = [];

  const nextIndex = () => cursor++;

  return {
    beginRender() {
      cursor = 0;
    },
    reset() {
      cursor = 0;
      slots = [];
    },
    useCallback<T>(callback: T): T {
      nextIndex();
      return callback;
    },
    useMemo<T>(factory: () => T): T {
      nextIndex();
      return factory();
    },
    useMemoCache(size: number): unknown[] {
      const index = nextIndex();
      if (!slots[index]) {
        slots[index] = Array.from({ length: size }, () => Symbol.for("react.memo_cache_sentinel"));
      }
      return slots[index] as unknown[];
    },
    useRef<T>(initialValue: T): { current: T } {
      const index = nextIndex();
      if (!slots[index]) {
        slots[index] = { current: initialValue };
      }
      return slots[index] as { current: T };
    },
    useState<T>(initialValue: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
      const index = nextIndex();
      if (index >= slots.length) {
        slots[index] =
          typeof initialValue === "function" ? (initialValue as () => T)() : initialValue;
      }
      const setValue: Dispatch<SetStateAction<T>> = (nextValue) => {
        const previous = slots[index] as T;
        slots[index] =
          typeof nextValue === "function" ? (nextValue as (value: T) => T)(previous) : nextValue;
      };
      return [slots[index] as T, setValue];
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useCallback: hooks.useCallback,
    useMemo: hooks.useMemo,
    useRef: hooks.useRef,
    useState: hooks.useState,
  };
});

vi.mock("react/compiler-runtime", () => ({
  c: hooks.useMemoCache,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { updateProvider: Symbol("updateProvider") },
}));

vi.mock("~/state/session", () => ({
  useEnvironmentsWithScope: () => testState.permittedEnvironmentIds,
  readEnvironmentScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) =>
    scope === AuthProvidersManageScope && testState.permittedEnvironmentIds.has(environmentId),
  useEnvironmentScope: (environmentId: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    environmentId !== null &&
    scope === AuthProvidersManageScope &&
    testState.permittedEnvironmentIds.has(environmentId),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => testState.updateProvider,
}));

vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    environments: testState.groups.map((group) => ({
      environmentId: group.environmentId,
      label: group.label,
      entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
      connection: { phase: "connected" },
    })),
  }),
  useEnvironmentProviders: () =>
    new Map(testState.groups.map((group) => [group.environmentId, group.providers])),
  useEnvironmentProvidersIgnoringCheckedAt: () =>
    new Map(testState.groups.map((group) => [group.environmentId, group.providers])),
}));
vi.mock("~/state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: (id: EnvironmentId) => id,
    providersByEnvironmentAtom: "providers",
  },
}));
vi.mock("~/rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "providers"
        ? new Map(testState.groups.map((group) => [group.environmentId, group.providers]))
        : {
            entry: { enabled: true },
            connection: { phase: testState.disconnected ? "offline" : "connected" },
          },
  },
}));
vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (value: unknown) => value,
}));
import { useProviderUpdates } from "~/components/ProviderUpdatesAction";
import { getJonesProviderUpdateRunOutcome as getProviderUpdateRunOutcome } from "./providerRunOutcomes";

const environmentId = "env-wsl" as EnvironmentId;

function provider(updateStatus?: "succeeded"): ServerProvider {
  const result: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex-wsl"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: updateStatus ? "1.1.0" : "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-26T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: updateStatus ? "current" : "behind_latest",
      currentVersion: updateStatus ? "1.1.0" : "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "npm install -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-06-26T12:00:00.000Z",
      message: updateStatus ? "Up to date." : "Update available.",
    },
  };

  return updateStatus
    ? {
        ...result,
        updateState: {
          status: updateStatus,
          startedAt: "2026-06-26T12:00:00.000Z",
          finishedAt: "2026-06-26T12:00:01.000Z",
          message: "Provider updated.",
          output: null,
        },
      }
    : result;
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("ProviderUpdateEnvironmentRows", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hooks.reset();
    testState.disconnected = false;
    testState.permittedEnvironmentIds.clear();
    testState.permittedEnvironmentIds.add(environmentId);
    testState.updateProvider.mockReset();
    const candidate = provider() as ProviderUpdateCandidate;
    testState.groups = [
      {
        environmentId,
        label: "WSL",
        isPrimary: false,
        isSettling: false,
        candidates: [candidate],
        providers: [candidate],
      },
    ];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["connection", "permission"])(
    "rejects loss of %s between render and dispatch",
    async (lost) => {
      hooks.beginRender();
      const updates = useProviderUpdates();
      if (lost === "connection") testState.disconnected = true;
      else testState.permittedEnvironmentIds.clear();
      const runs = await updates.updateAll();
      expect(testState.updateProvider).not.toHaveBeenCalled();
      expect(runs).toHaveLength(1);
      expect(getProviderUpdateRunOutcome(runs[0]!)).toMatchObject({ status: "failed" });
    },
  );

  it("reuses mirrored server results for shared installations and still dispatches distinct installations", async () => {
    const secondEnvironmentId = "env-primary" as EnvironmentId;
    const personal = { ...provider(), instanceId: ProviderInstanceId.make("personal") };
    const sharedWork = { ...provider(), instanceId: ProviderInstanceId.make("work") };
    const distinctWork = {
      ...provider(),
      instanceId: ProviderInstanceId.make("work"),
      versionAdvisory: {
        ...provider().versionAdvisory!,
        updateCommand: "bun add -g @openai/codex@latest",
      },
    };
    testState.permittedEnvironmentIds.add(secondEnvironmentId);
    testState.groups = buildLocalEnvironmentUpdateGroups([
      {
        environmentId,
        label: environmentId,
        isPrimary: false,
        connectionState: "ready",
        providers: [personal, sharedWork, personal],
      },
      {
        environmentId: secondEnvironmentId,
        label: secondEnvironmentId,
        isPrimary: true,
        connectionState: "ready",
        providers: [personal, distinctWork, personal],
      },
    ]).groups;
    testState.updateProvider.mockImplementation(async (request) => {
      if (request.environmentId === environmentId) {
        return AsyncResult.success({
          providers: [personal, sharedWork].map((snapshot) => ({
            ...provider("succeeded"),
            instanceId: snapshot.instanceId,
          })),
        });
      }
      return AsyncResult.success({
        providers: [
          {
            ...provider("succeeded"),
            instanceId: request.input.instanceId,
          },
        ],
      });
    });
    hooks.beginRender();
    const updates = useProviderUpdates();
    const runs = await updates.updateAll();
    await flushPromises();

    expect(
      testState.updateProvider.mock.calls.map(([request]) => [
        request.environmentId,
        request.input.instanceId,
      ]),
    ).toEqual([
      [environmentId, "personal"],
      [secondEnvironmentId, "personal"],
      [secondEnvironmentId, "work"],
    ]);
    expect(updates.machines).toHaveLength(2);
    expect(runs.map((run) => getProviderUpdateRunOutcome(run).status)).toEqual([
      "updated",
      "updated",
      "updated",
      "updated",
    ]);
  });
});
