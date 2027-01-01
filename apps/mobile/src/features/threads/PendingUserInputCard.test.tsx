/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";
import { act } from "react";
import { RegistryContext } from "@effect/atom-react";
import { Gesture } from "react-native-gesture-handler";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";

interface TestPan {
  end?: (event: { translationX: number; translationY: number }, success: boolean) => void;
  down?: (event: { changedTouches: Array<{ absoluteX: number }> }, state: { fail(): void }) => void;
  blocked?: TestPan;
}

const harness = vi.hoisted(() => ({
  pan: null as TestPan | null,
  navigate: [] as Array<[string, object | undefined]>,
  openedUrls: [] as string[],
}));

type Children = { children?: ReactNode; accessibilityElementsHidden?: boolean };

vi.mock("react-native", () => ({
  Platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM ?? "ios" },
  View: ({ children }: Children) => <div>{children}</div>,
  ScrollView: ({ children }: Children) => <div>{children}</div>,
  Pressable: ({ children, onPress }: Children & { onPress?: () => void }) => (
    <div onClick={onPress}>{children}</div>
  ),
}));
vi.mock("react-native-reanimated", () => {
  const animation = { duration: () => ({ easing: () => ({}) }) };
  return {
    default: {
      ScrollView: ({ children }: Children) => <div>{children}</div>,
      View: ({ children, accessibilityElementsHidden }: Children) => (
        <div hidden={accessibilityElementsHidden}>{children}</div>
      ),
    },
    Easing: { out: () => () => 0, cubic: () => 0 },
    FadeInUp: animation,
    FadeOutDown: animation,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: number) => ({ value, set: () => {} }),
  };
});
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message, tone }: { message: string; tone: string }) => (
    <div role="status" data-tone={tone}>
      {message}
    </div>
  ),
}));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: (props: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      onClick={props.onPress}
    />
  ),
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (callback: (...args: number[]) => void, ...args: number[]) => callback(...args),
}));
vi.mock("react-native-gesture-handler", () => ({
  Gesture: {
    Pan: () => {
      const pan: TestPan = {};
      const gesture = Object.assign(pan, {
        activeOffsetX: () => gesture,
        failOffsetY: () => gesture,
        maxPointers: () => gesture,
        onEnd: (end: TestPan["end"]) => {
          pan.end = end;
          return gesture;
        },
        onTouchesDown: (down: TestPan["down"]) => {
          pan.down = down;
          return gesture;
        },
        blocksExternalGesture: (external: TestPan) => {
          pan.blocked = external;
          return gesture;
        },
      });
      return gesture;
    },
  },
  GestureDetector: ({ children, gesture }: Children & { gesture: TestPan }) => {
    harness.pan = gesture;
    return <div>{children}</div>;
  },
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("./QuestionAttachments", () => ({ QuestionAttachments: () => null }));
vi.mock("../files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: (props: { markdown: string; onLinkPress?: (href: string) => void }) => (
    <p>
      {[...props.markdown.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map(([, label, href]) => (
        <button key={href} type="button" onClick={() => props.onLinkPress?.(href!)}>
          {label}
        </button>
      ))}
    </p>
  ),
}));
vi.mock("../../features/threads/useLiveThreadLinkLabels", () => ({
  useLiveThreadLinkLabels: (markdown: string) => markdown,
}));
// The card reads only the home directory; the real module reaches Expo's native runtime.
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return { serverEnvironment: { configValueAtom: () => noConfig } };
});
vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => async (url: string) => {
    harness.openedUrls.push(url);
    return true;
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    navigate: (name: string, params?: object) => harness.navigate.push([name, params]),
  }),
}));

import { PendingUserInputCard, type PendingUserInputCardProps } from "./PendingUserInputCard";
import { QueueThreadPanContext } from "../../jones/questionAnswer/RequestPager";
import { useInputRequestSelection } from "../../jones/questionAnswer/requestSelection";
import { appAtomRegistry } from "../../state/atom-registry";

function setup(questionMarkdown: string, overrides: Partial<PendingUserInputCardProps> = {}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.pan = null;
  harness.navigate = [];
  harness.openedUrls = [];

  const pendingUserInput = {
    requestId: "request-1" as RuntimeRequestId,
    responseCapability: "resumable",
    questions: [
      {
        id: "question-1",
        header: "Review",
        question: questionMarkdown,
        options: [],
        allowCustomAnswer: false,
      },
    ],
  } as unknown as PendingUserInput;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <PendingUserInputCard
        environmentId={"env-1" as EnvironmentId}
        threadId={"thread-1" as ThreadId}
        workspaceRoot="/repo"
        canOperateThread
        pendingUserInput={pendingUserInput}
        maxHeight={{ value: 600 } as never}
        cardProgress={{ value: 1, set: () => {} } as never}
        cardCoverage={{ value: 0, set: () => {} } as never}
        collapsed={false}
        onToggleCollapsed={() => {}}
        drafts={{}}
        answers={null}
        respondingUserInputId={null}
        onSelectOption={() => undefined}
        onChangeCustomAnswer={() => {}}
        onSubmit={async () => {}}
        onDismiss={async () => {}}
        {...overrides}
      />,
    ),
  );
  return {
    container,
    async pressLink(label: string) {
      const link = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === label,
      );
      if (!link) throw new Error(`No link labelled ${label}`);
      await act(async () => link.click());
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("opens a workspace file link in a question in the thread's file viewer", async () => {
  using screen = setup("Should I update [probe.md](docs/probe.md:12)?");

  await screen.pressLink("probe.md");

  expect(harness.openedUrls).toEqual([]);
  expect(harness.navigate).toEqual([
    [
      "ThreadFile",
      { environmentId: "env-1", threadId: "thread-1", path: ["docs", "probe.md"], line: "12" },
    ],
  ]);
});

it("advances after the request owner selects the literal option value and keeps preview links scoped", async () => {
  const select = vi.fn(() => 1);
  using screen = setup("", {
    pendingUserInput: {
      requestId: "request-sequential" as RuntimeRequestId,
      responseCapability: "resumable",
      questions: [
        {
          id: "first",
          header: "First",
          question: "Choose",
          allowCustomAnswer: false,
          options: [
            {
              label: "Friendly label",
              value: "native-value",
              preview: "[preview](docs/preview.md)",
            },
          ],
        },
        {
          id: "second",
          header: "Second",
          question: "[next](docs/next.md)",
          allowCustomAnswer: false,
          options: [],
        },
      ],
    } as unknown as PendingUserInput,
    onSelectOption: select,
  });
  await screen.pressLink("preview");
  expect(select).not.toHaveBeenCalled();
  const option = [...screen.container.querySelectorAll("div")].find(
    (node) =>
      node.textContent === "Friendly label" && node.parentElement?.textContent === "Friendly label",
  );
  if (!option) throw new Error("Missing option");
  await act(async () => option.click());
  expect(select).toHaveBeenCalledWith(
    "request-sequential",
    expect.objectContaining({ id: "first" }),
    "native-value",
  );
  await screen.pressLink("next");
  expect(harness.navigate.at(-1)).toEqual([
    "ThreadFile",
    { environmentId: "env-1", threadId: "thread-1", path: ["docs", "next.md"] },
  ]);
});

it("renders no pager for a single pending Input", () => {
  using screen = setup("One request");
  expect(screen.container.querySelector('[aria-label="Next"]')).toBeNull();
  expect(screen.container.querySelector('[aria-label="Previous"]')).toBeNull();
  expect(harness.pan).toBeNull();
});

it("pages in both swipe directions and with accessible controls, clamping at both bounds", () => {
  using _base = setup("unused");
  const requests = ["first", "second", "third"].map((id) => ({
    requestId: id as RuntimeRequestId,
    responseCapability: "live" as const,
    dismissible: false,
    createdAt: "2026-11-29T00:00:00.000Z",
    questions: [
      {
        id: "question",
        header: `Request ${id}`,
        question: id,
        options: [],
        allowCustomAnswer: false,
        multiSelect: false,
      },
    ],
  }));
  const environmentId = "pager-env" as EnvironmentId;
  const threadId = "pager-thread" as ThreadId;
  const queuePan = Gesture.Pan();
  function Cards() {
    const selection = useInputRequestSelection({ environmentId, id: threadId }, requests);
    const active = requests.find((request) => request.requestId === selection.requestId)!;
    return (
      <PendingUserInputCard
        environmentId={environmentId}
        threadId={threadId}
        workspaceRoot="/repo"
        canOperateThread
        pendingUserInput={active}
        pager={selection.pager}
        maxHeight={{ value: 400 } as never}
        cardProgress={{ value: 1, set: () => {} } as never}
        cardCoverage={{ value: 0, set: () => {} } as never}
        collapsed={false}
        expandedInFlow
        onToggleCollapsed={() => {}}
        drafts={{}}
        answers={null}
        respondingUserInputId={null}
        onSelectOption={() => undefined}
        onChangeCustomAnswer={() => {}}
        onSubmit={async () => {}}
        onDismiss={async () => {}}
      />
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  using _mount = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <RegistryContext value={appAtomRegistry}>
        <QueueThreadPanContext value={queuePan}>
          <Cards />
        </QueueThreadPanContext>
      </RegistryContext>,
    ),
  );
  const previous = () => container.querySelector<HTMLButtonElement>('[aria-label="Previous"]')!;
  const next = () => container.querySelector<HTMLButtonElement>('[aria-label="Next"]')!;
  const swipe = (translationX: number, translationY = 0, success = true) =>
    act(() => harness.pan?.end?.({ translationX, translationY }, success));

  expect(container.textContent).toContain("1 of 3");
  expect(previous().disabled).toBe(true);
  expect(next().disabled).toBe(false);
  expect(harness.pan?.blocked).toBe(queuePan);

  const fail = vi.fn();
  harness.pan?.down?.({ changedTouches: [{ absoluteX: 23 }] }, { fail });
  harness.pan?.down?.({ changedTouches: [{ absoluteX: 24 }] }, { fail });
  // Only iOS reserves the leading edge for the navigation gesture.
  expect(fail).toHaveBeenCalledTimes(process.env.T3_MOBILE_TEST_PLATFORM === "android" ? 0 : 1);
  swipe(-90);
  swipe(10);
  swipe(22, 80);
  swipe(90, 0, false);
  expect(container.textContent).toContain("1 of 3");
  swipe(90);
  expect(container.textContent).toContain("2 of 3");
  expect(container.textContent).toContain("second");
  act(() => next().click());
  expect(container.textContent).toContain("3 of 3");
  expect(next().disabled).toBe(true);
  swipe(90);
  expect(container.textContent).toContain("3 of 3");
  swipe(-90);
  expect(container.textContent).toContain("2 of 3");
  act(() => previous().click());
  expect(container.textContent).toContain("1 of 3");
  expect(previous().disabled).toBe(true);
});

it("keeps the checkout option tappable beside the danger notice after a failed response", async () => {
  const onSelectOption = vi.fn(() => undefined);
  const requestId = "checkout-request" as RuntimeRequestId;
  using screen = setup("", {
    pendingUserInput: {
      requestId,
      createdAt: "2026-12-05T00:00:00Z",
      responseCapability: "message",
      dismissible: true,
      questions: [
        {
          id: "checkout-recovery",
          header: "Checkout unavailable",
          question: "Choose how to continue",
          multiSelect: false,
          allowCustomAnswer: false,
          options: [
            {
              value: "conversation",
              label: "Continue conversation only",
              description: "Keep chatting.",
            },
          ],
        },
      ],
    },
    responseError: "Checkout recovery failed.",
    onSelectOption,
  });
  expect(screen.container.querySelector('[role="status"][data-tone="danger"]')?.textContent).toBe(
    "Checkout recovery failed.",
  );
  const option = [...screen.container.querySelectorAll("span")].find(
    (node) => node.textContent === "Continue conversation only",
  );
  expect(option).toBeDefined();
  await act(async () => option!.click());
  expect(onSelectOption).toHaveBeenCalledExactlyOnceWith(
    requestId,
    expect.objectContaining({ id: "checkout-recovery" }),
    "conversation",
  );
});
