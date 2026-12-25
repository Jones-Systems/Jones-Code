/* oxlint-disable t3code/no-mock-soup-in-tests -- isolated hook regression test */
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DISPATCHER_SLOT_VERSION,
  type DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey } from "../../lib/scopedEntities";
import type { Preferences } from "../../persistence/mobile-preferences";
import { useBoundDispatcherThreadKeys } from "./dispatcherSync";

const envId = EnvironmentId.make("vps");
const initialThreadId = ThreadId.make("dispatcher-1");
const rotatedThreadId = ThreadId.make("dispatcher-2");

const mocks = vi.hoisted(() => ({
  envId: "vps" as EnvironmentId,
  initialSlot: {
    slot: "primary" as const,
    revision: 1,
    status: "ready" as const,
    binding: {
      threadId: "dispatcher-1" as ThreadId,
      projectId: "proj" as ProjectId,
      threadCreatedAt: "2026-12-25T00:00:00Z",
      updatedAt: "2026-12-25T00:00:00Z",
    },
    previousThreadId: null,
    modelSummary: null,
  } satisfies DispatcherSlotState,
  pushers: new Map<string, (slot: DispatcherSlotState) => void>(),
  preferencesAtom: undefined as Atom.Writable<AsyncResult.AsyncResult<Preferences>> | undefined,
  serverConfigsAtom: undefined as
    | Atom.Writable<
        ReadonlyMap<
          EnvironmentId,
          { environment: { capabilities: { dispatcherSlotVersion?: string } } }
        >
      >
    | undefined,
}));

const initialSlot: DispatcherSlotState = {
  ...mocks.initialSlot,
  binding: {
    ...mocks.initialSlot.binding!,
    threadId: initialThreadId,
    projectId: ProjectId.make("proj"),
  },
};

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Queue = await import("effect/Queue");
  const Stream = await import("effect/Stream");
  const family = Atom.family((environmentId: string) =>
    Atom.make(
      Stream.callback<DispatcherSlotState>((queue) =>
        Effect.sync(() => {
          Queue.offerUnsafe(queue, mocks.initialSlot);
          mocks.pushers.set(environmentId, (next) => {
            Queue.offerUnsafe(queue, next);
          });
        }),
      ),
    ),
  );
  return {
    createEnvironmentRpcSubscriptionAtomFamily:
      () =>
      ({ environmentId }: { environmentId: string }) =>
        family(environmentId),
    createEnvironmentRpcCommand: (_: unknown, options: { label: string }) => options,
  };
});
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const mobilePreferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences>>(
    AsyncResult.success({}),
  );
  mocks.preferencesAtom = mobilePreferencesAtom;
  return {
    mobilePreferencesAtom,
    saveMobilePreferences: {},
  };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const environmentServerConfigsAtom = Atom.make<
    ReadonlyMap<
      EnvironmentId,
      { environment: { capabilities: { dispatcherSlotVersion?: string } } }
    >
  >(
    new Map([
      [
        mocks.envId,
        { environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } } },
      ],
    ]),
  );
  mocks.serverConfigsAtom = environmentServerConfigsAtom;
  return { environmentServerConfigsAtom };
});
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (
    environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  ) => new Set(environments.map((entry) => entry.environmentId)),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

describe("useBoundDispatcherThreadKeys", () => {
  let container: HTMLDivElement;
  let root: Root;
  let registry: AtomRegistry.AtomRegistry;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    registry = AtomRegistry.make();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("preserves ReadonlySet identity across ready <-> routing flips and recreated environments arrays, and updates on rotation or override", async () => {
    let observedKeys: ReadonlySet<string> | undefined;
    let renders = 0;

    function Probe({
      environments,
    }: {
      readonly environments: Parameters<typeof useBoundDispatcherThreadKeys>[0];
    }) {
      renders += 1;
      observedKeys = useBoundDispatcherThreadKeys(environments);
      return null;
    }

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe environments={[{ environmentId: envId, connectionState: "connected" }]} />
        </RegistryContext.Provider>,
      );
    });
    await expect.poll(() => observedKeys?.has(scopedThreadKey(envId, initialThreadId))).toBe(true);
    const stableSet = observedKeys!;
    const rendersAfterBind = renders;

    // Status flips ready <-> routing must not re-render or replace the Set reference.
    const push = mocks.pushers.get(envId)!;
    await act(async () => {
      push({ ...initialSlot, revision: 2, status: "routing" });
      push({ ...initialSlot, revision: 3, status: "ready" });
    });
    expect(renders).toBe(rendersAfterBind);
    expect(observedKeys).toBe(stableSet);

    // Passing a freshly allocated environments array with identical bound keys keeps Set identity.
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe environments={[{ environmentId: envId, connectionState: "connected" }]} />
        </RegistryContext.Provider>,
      );
    });
    expect(observedKeys).toBe(stableSet);

    // Rotating the Dispatcher binding updates the Set immediately.
    await act(async () => {
      push({
        ...initialSlot,
        revision: 4,
        binding: { ...initialSlot.binding!, threadId: rotatedThreadId },
      });
    });
    await expect.poll(() => observedKeys?.has(scopedThreadKey(envId, rotatedThreadId))).toBe(true);
    expect(observedKeys).not.toBe(stableSet);
    expect(observedKeys!.has(scopedThreadKey(envId, initialThreadId))).toBe(false);

    // Manual override disables hiding bound Dispatchers.
    await act(async () => {
      registry.set(
        mocks.preferencesAtom!,
        AsyncResult.success({
          manualThreadOverride: {
            environmentId: envId,
            threadId: "manual",
            enabledAt: "2026-12-25T00:00:00Z",
          },
        }),
      );
    });
    expect(observedKeys!.size).toBe(0);
  });
});
