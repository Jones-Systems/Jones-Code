/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { RunId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  act,
  useImperativeHandle,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import type { LayoutChangeEvent } from "react-native";
import type ReanimatedSwipeable from "react-native-gesture-handler/ReanimatedSwipeable";
import type { SharedValue } from "react-native-reanimated";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import { DismissibleOrchestratorNotice } from "../mobileOrchestrator/DismissibleOrchestratorNotice";
import { OrchestratorSwipeRow } from "../mobileOrchestrator/OrchestratorSwipeRow";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { completedAt, readThread } from "./fixture";
import { useThreadMarkUnread } from "./useThreadMarkUnread";

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    command: vi.fn(),
    haptic: vi.fn(async () => {}),
    shell: Atom.make<EnvironmentThreadShell | null>(null),
    permissions: Atom.make<ReadonlyMap<EnvironmentId, { canOperateThread: boolean }>>(new Map()),
  };
});

vi.mock("@t3tools/client-runtime/state/runtime", () => ({ runAtomCommand: mocks.command }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => mocks.shell },
  threadEnvironment: { markUnread: "mark-unread" },
}));
vi.mock("../../state/thread-row-permissions-atom", () => ({
  threadRowPermissionsAtom: mocks.permissions,
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  impactAsync: mocks.haptic,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Host }));
vi.mock("../../components/ui/Menu", () => ({ Menu: Host }));
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../features/settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ lineHeight: 14 }),
}));

function Host({
  children,
  style,
  onLayout,
}: {
  children?: ReactNode;
  style?: { height?: number };
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  useLayoutEffect(() => {
    onLayout?.({ nativeEvent: { layout: { width: 390, height: 48 } } } as LayoutChangeEvent);
  }, [onLayout]);
  return <div style={style?.height === 0 ? { height: 0 } : undefined}>{children}</div>;
}

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Host,
  Pressable: (props: { onPress: () => void; accessibilityLabel: string; children: ReactNode }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
}));

function mutable<T>(value: T): SharedValue<T> {
  return {
    value,
    get() {
      return this.value;
    },
    set(next) {
      this.value = typeof next === "function" ? (next as (value: T) => T)(this.value) : next;
    },
    addListener: vi.fn(),
    removeListener: vi.fn(),
    modify: vi.fn(),
  };
}

vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  return {
    default: { View: Host },
    Easing: { out: () => undefined },
    Extrapolation: { CLAMP: "clamp" },
    ReduceMotion: { System: "system" },
    cancelAnimation: vi.fn(),
    interpolate: () => 1,
    runOnJS: (callback: unknown) => callback,
    runOnUI: (callback: unknown) => callback,
    useAnimatedReaction: () => undefined,
    useAnimatedStyle: () => undefined,
    useSharedValue: <T,>(value: T) => useState(() => mutable(value))[0],
    withTiming: (value: unknown) => value,
  };
});

type NativeProps = ComponentProps<typeof ReanimatedSwipeable>;
let native: {
  activate: () => void;
  release: (dx: number, dy: number, canceled: boolean) => boolean;
};
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: function NativeSwipeable(props: NativeProps) {
    const [panel, setPanel] = useState<"left" | "right" | "closed">("closed");
    const [translation] = useState(() => mutable(0));
    const [progress] = useState(() => mutable(0));
    const [methods] = useState(() => ({
      close: () => setPanel("closed"),
      reset: () => setPanel("closed"),
      openLeft: () => setPanel("left"),
      openRight: () => setPanel("right"),
    }));
    useImperativeHandle(props.ref, () => methods, [methods]);
    useLayoutEffect(() => {
      native = {
        activate: () => props.onSwipeableActivate?.(),
        release(translationX, translationY, canceled) {
          const side = translationX > 0 ? "left" : "right";
          if (side === "left" && !props.renderLeftActions) return false;
          translation.set(translationX);
          if (!canceled) setPanel(side);
          return (
            props.onSwipeableRelease?.(translation, canceled, { translationX, translationY }) ??
            false
          );
        },
      };
    }, [props, translation]);
    const leading = props.renderLeftActions;
    return (
      <div data-panel={panel}>
        {panel === "left" ? leading?.(progress, translation, methods) : null}
        {props.children}
      </div>
    );
  },
}));

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const host = document.createElement("div");
  const root = createRoot(host);
  const open = vi.fn();
  const settle = vi.fn();
  const { promise, resolve } = Promise.withResolvers<{ readonly _tag: "Success" }>();
  mocks.command.mockReturnValue(promise);
  registry.set(mocks.shell, readThread);
  registry.set(
    mocks.permissions,
    new Map([[readThread.environmentId, { canOperateThread: true }]]),
  );

  function Row({ thread, eligible }: { thread: EnvironmentThreadShell; eligible: boolean }) {
    const { available, commit } = useThreadMarkUnread({
      thread,
      canOperate: eligible,
      preview: false,
      onFailure: () => {},
    });
    return (
      <ThreadSwipeable
        backgroundColor="transparent"
        fullSwipeAction="primary"
        fullSwipeWidth={390}
        leadingAction={
          available
            ? {
                accessibilityLabel: "Mark unread",
                icon: "envelope.badge",
                label: "Unread",
                onPress: commit,
              }
            : undefined
        }
        onDelete={() => undefined}
        primaryAction={{
          accessibilityLabel: "Settle",
          icon: "checkmark",
          label: "Settle",
          onPress: settle,
        }}
        secondaryAction={null}
        threadKey={thread.id}
        threadTitle={thread.title}
      >
        {(close) => (
          <>
            <button
              aria-label="Open thread"
              onClick={() => {
                close();
                open(thread.id);
              }}
            >
              {hasUnseenCompletion(thread) ? "Unread thread" : "Read thread"}
            </button>
            <button aria-label="Menu Mark unread" onClick={() => commit()} />
          </>
        )}
      </ThreadSwipeable>
    );
  }

  return {
    render: (thread = readThread, eligible = true) =>
      act(() =>
        root.render(
          <RegistryContext value={registry}>
            <Row thread={thread} eligible={eligible} />
          </RegistryContext>,
        ),
      ),
    release: (dx: number, dy = 0, canceled = false) =>
      act(() => {
        native.release(dx, dy, canceled);
      }),
    activate: () => act(() => native.activate()),
    button: (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!,
    panel: () => host.querySelector("[data-panel]")?.getAttribute("data-panel"),
    updateLiveThread: (thread: EnvironmentThreadShell) => registry.set(mocks.shell, thread),
    revokePermission: () => registry.set(mocks.permissions, new Map()),
    open,
    settle,
    resolve,
    [Symbol.dispose]() {
      resolve({ _tag: "Success" });
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("marks unread once, closes in place, and preserves left settle and the row tap", async () => {
  using row = setup();
  row.render();
  const openButton = row.button("Open thread");

  row.activate();
  row.release(160);
  expect(mocks.command).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    "mark-unread",
    { environmentId: readThread.environmentId, input: { threadId: readThread.id } },
    { reportFailure: false },
  );
  expect(mocks.haptic).toHaveBeenCalledExactlyOnceWith("medium");
  expect(row.panel()).toBe("closed");
  expect(row.button("Open thread")).toBe(openButton);
  expect(openButton.closest('[style*="height: 0px"]')).toBeNull();
  expect(row.settle).not.toHaveBeenCalled();

  act(() => row.button("Menu Mark unread").click());
  expect(mocks.command).toHaveBeenCalledTimes(1);

  const unread = { ...readThread, lastVisitedAt: "2026-12-06T17:59:00.000Z" };
  row.updateLiveThread(unread);
  row.resolve({ _tag: "Success" });
  await Promise.resolve({ _tag: "Success" });
  row.render(unread);
  expect(openButton.textContent).toBe("Unread thread");
  row.activate();
  row.release(160);
  expect(mocks.command).toHaveBeenCalledTimes(1);
  expect(row.panel()).toBe("closed");

  row.activate();
  row.release(-250);
  expect(row.settle).toHaveBeenCalledTimes(1);
  expect(row.panel()).toBe("closed");
  act(() => openButton.click());
  expect(row.open).toHaveBeenCalledExactlyOnceWith(readThread.id);
});

it("rejects an in-progress swipe on a recycled or newly unauthorized row", () => {
  using row = setup();
  row.render();
  row.activate();
  const next = { ...readThread, id: ThreadId.make("next-thread") };
  row.updateLiveThread(next);
  row.render(next);
  row.release(160);
  expect(mocks.command).not.toHaveBeenCalled();

  row.activate();
  row.revokePermission();
  row.release(160);
  expect(row.panel()).toBe("closed");
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.haptic).not.toHaveBeenCalled();
});

it("lets a short swipe reveal Unread and skips the leading action on rows without permission", () => {
  using row = setup();
  row.render(readThread, false);
  row.activate();
  row.release(160);
  expect(mocks.command).not.toHaveBeenCalled();
  expect(row.panel()).toBe("closed");

  row.render();
  row.activate();
  row.release(60);
  expect(mocks.command).not.toHaveBeenCalled();
  act(() => row.button("Mark unread").click());
  expect(mocks.command).toHaveBeenCalledTimes(1);
  expect(row.panel()).toBe("closed");
});

it.each(["notice", "row"] as const)(
  "dismisses an Orchestrator %s at a third of its width",
  (kind) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    const dismiss = vi.fn();
    const finished = {
      ...readThread,
      source: {
        ...readThread.source,
        latestRunId: RunId.make("completed-run"),
        latestRunCompletedAt: DateTime.makeUnsafe(completedAt),
      },
    };
    act(() =>
      root.render(
        kind === "notice" ? (
          <DismissibleOrchestratorNotice
            noticeKey="notice"
            title="Dispatcher failed"
            dismissLabel="Dismiss failure"
            onDismiss={dismiss}
          >
            {() => null}
          </DismissibleOrchestratorNotice>
        ) : (
          <OrchestratorSwipeRow
            queue="done"
            thread={finished}
            hidden={false}
            width={390}
            onToggleHidden={dismiss}
          >
            {() => null}
          </OrchestratorSwipeRow>
        ),
      ),
    );
    act(() => void native.release(-129, 0, false));
    act(() => void native.release(-130, 0, true));
    expect(dismiss).not.toHaveBeenCalled();
    act(() => void native.release(-130, 0, false));
    expect(dismiss).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  },
);

it("keeps the thread list's longer full swipe", () => {
  using row = setup();
  row.render();
  row.release(-226);
  expect(row.settle).not.toHaveBeenCalled();
  row.release(-227);
  expect(row.settle).toHaveBeenCalledTimes(1);
});
