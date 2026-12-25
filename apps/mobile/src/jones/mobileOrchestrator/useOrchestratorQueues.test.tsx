/* oxlint-disable t3code/no-mock-soup-in-tests -- isolated hook regression test */
import { RegistryContext } from "@effect/atom-react";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import { makeRawThreadShell } from "../../test-fixtures";
import { orchestratorHideFor } from "./hiddenItems";
import { FINISHED_WINDOW_MS } from "./queues";
import { useOrchestratorQueues } from "./useOrchestratorQueues";

const mocks = vi.hoisted(() => ({
  savePreferences: vi.fn(),
  threadsAtom: undefined as Atom.Writable<readonly EnvironmentThreadShell[]> | undefined,
  holdingAtom: undefined as Atom.Writable<boolean> | undefined,
  preferencesAtom: undefined as Atom.Writable<AsyncResult.AsyncResult<Preferences>> | undefined,
  environmentsAtom: undefined as
    | Atom.Writable<
        readonly {
          readonly environmentId: EnvironmentId;
          readonly isEnabled: boolean;
          readonly connectionState: string;
        }[]
      >
    | undefined,
  shellStatusAtom: undefined as Atom.Writable<{ readonly status: string }> | undefined,
}));

vi.mock("../../lib/appState", () => ({
  subscribeAppActive: () => () => {},
}));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const mobilePreferencesAtom = Atom.make<AsyncResult.AsyncResult<Preferences>>(
    AsyncResult.success({}),
  );
  mocks.preferencesAtom = mobilePreferencesAtom;
  return {
    mobilePreferencesAtom,
    saveMobilePreferences: mocks.savePreferences,
  };
});
vi.mock("../../state/shell", async () => {
  const { Atom } = await import("effect/reactivity");
  const statusAtom = Atom.make({ status: "live" });
  mocks.shellStatusAtom = statusAtom;
  return {
    environmentShell: {
      stateValueAtom: () => statusAtom,
    },
  };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const steadyNavigationThreadShellsAtom = Atom.make<readonly EnvironmentThreadShell[]>([]);
  const steadyShellsHoldingAtom = Atom.make(false);
  mocks.threadsAtom = steadyNavigationThreadShellsAtom;
  mocks.holdingAtom = steadyShellsHoldingAtom;
  return {
    steadyNavigationThreadShellsAtom,
    steadyShellsHoldingAtom,
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (fn: unknown) => fn,
}));
vi.mock("../../state/use-thread-outbox", () => ({
  useThreadOutboxMessages: () => ({}),
}));
vi.mock("../../state/workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  const environmentsAtom = Atom.make<
    readonly {
      readonly environmentId: EnvironmentId;
      readonly isEnabled: boolean;
      readonly connectionState: string;
    }[]
  >([
    {
      environmentId: EnvironmentId.make("vps"),
      isEnabled: true,
      connectionState: "connected",
    },
  ]);
  mocks.environmentsAtom = environmentsAtom;
  return {
    workspaceConnections: { environmentsAtom },
  };
});

const envId = EnvironmentId.make("vps");
const START_MS = Date.parse("2026-12-25T10:00:10.000Z");

function completedThread(id: string, completedAtMs: number): EnvironmentThreadShell {
  return presentThreadShell(
    envId,
    makeRawThreadShell({
      id: ThreadId.make(id),
      updatedAt: DateTime.makeUnsafe(completedAtMs),
      latestRunId: RunId.make(`run-${id}`),
      latestRunCompletedAt: DateTime.makeUnsafe(completedAtMs),
    }),
  );
}

describe("useOrchestratorQueues", () => {
  let container: HTMLDivElement;
  let root: Root;
  let registry: AtomRegistry.AtomRegistry;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START_MS);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.savePreferences.mockReset().mockResolvedValue(undefined);
    registry = AtomRegistry.make();
    registry.set(mocks.threadsAtom!, []);
    registry.set(mocks.holdingAtom!, false);
    registry.set(mocks.preferencesAtom!, AsyncResult.success({}));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("avoids render-time setState cascades on thread updates and preserves 3-hour expiry and hide pruning", async () => {
    const firstFinishMs = START_MS - FINISHED_WINDOW_MS + 20_000; // expires at +20s
    const secondFinishMs = START_MS - FINISHED_WINDOW_MS + 35_000; // expires at +35s (same minute)
    const first = completedThread("first", firstFinishMs);
    const second = completedThread("second", secondFinishMs);
    const durableHide = orchestratorHideFor("done", first)!;
    if (durableHide.kind !== "done") throw new Error("Expected done hide");

    registry.set(mocks.threadsAtom!, [first, second]);
    registry.set(
      mocks.preferencesAtom!,
      AsyncResult.success({ mobileOrchestratorHides: [durableHide] }),
    );

    let renders = 0;
    let latestResult: ReturnType<typeof useOrchestratorQueues> | undefined;
    function Probe() {
      renders += 1;
      latestResult = useOrchestratorQueues();
      return null;
    }

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe />
        </RegistryContext.Provider>,
      );
    });
    expect(renders).toBe(1);
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([second.id]);
    expect(latestResult!.queues.done.hidden.map((t) => t.id)).toEqual([first.id]);

    // Updating threads with a newly completed thread must commit in a single render
    // (no double synchronous setState-during-render cascade) and include it immediately.
    vi.advanceTimersByTime(5_000);
    const fresh = completedThread("fresh", START_MS + 5_000);
    const rendersBeforeUpdate = renders;
    await act(async () => {
      registry.set(mocks.threadsAtom!, [first, second, fresh]);
    });
    expect(renders - rendersBeforeUpdate).toBe(1);
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([fresh.id, second.id]);
    expect(latestResult!.queues.done.hidden.map((t) => t.id)).toEqual([first.id]);
    expect(mocks.savePreferences).not.toHaveBeenCalled();

    // At +15s more (total +20s from start), `first` hits its 3-hour expiry and its durable hide prunes.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(latestResult!.queues.done.hidden).toEqual([]);
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([fresh.id, second.id]);
    expect(mocks.savePreferences).toHaveBeenCalledOnce();

    // At +15s more (still within the same minute!), `second` hits its 3-hour expiry too.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([fresh.id]);
  });
});
