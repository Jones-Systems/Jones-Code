/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
// A Jones-owned companion to the coordinator's own browser test. It reuses that test's harness
// shape (a fake shell stream and Notification) to check what the attention stack relies on: a
// desktop notification is identified by its request, and closes when the request resolves.
import type { AnyRouter } from "@tanstack/react-router";
import { getMessages } from "gt-react";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../../test/render";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  navigate: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("../../components/ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => subagentRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: vi.fn(),
  unlockNotificationAudio: vi.fn(),
  setNotificationBadge: vi.fn(),
}));

import { startThreadNotifications } from "../../components/ThreadNotificationCoordinator";
import { notificationTag } from "../../threadNotifications";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const subagentRequestsAtom = Atom.make<ReadonlyMap<string, "approval" | "user_input">>(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  readonly title: string;
  readonly options: NotificationOptions;
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(title: string, options: NotificationOptions) {
    super();
    this.title = title;
    this.options = options;
    TestNotification.sent.push(this);
  }
}

const SHELL_NOW = DateTime.makeUnsafe("2026-12-01T07:00:00.000Z");

interface ThreadSpec {
  readonly id?: string;
  readonly pendingInput?: string | null;
  readonly turnId?: string;
}

function v2Thread({ id = "thread", pendingInput = null, turnId = "turn" }: ThreadSpec) {
  return {
    id,
    projectId: "project",
    title: `Thread ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: turnId,
    activeRunId: null,
    status: "running",
    pendingRuntimeRequest:
      pendingInput === null ? null : { id: pendingInput, kind: "user_input", createdAt: SHELL_NOW },
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: undefined,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(...threads: ThreadSpec[]) {
  return { status: "live", snapshot: Option.some({ threads: threads.map(v2Thread) }) };
}

// Upstream presents a notification once its messages resolve, so wait for each delivery.
const presented = (count: number) =>
  vi.waitFor(() => expect(TestNotification.sent).toHaveLength(count));
// A presentation waits on the messages; a later read resolves after those already waiting.
const settled = () => getMessages();

function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  testRegistry.set(environmentIdsAtom, ["one", "two"]);
  testRegistry.set(shellAtom("one"), shell({}));
  testRegistry.set(shellAtom("two"), shell({}));
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => false));
  stack.use(vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible"));
  const router = {
    state: { matches: [{ params: {} }] },
    navigate: state.navigate,
    subscribe: () => () => {},
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    set: (environment: string, ...threads: ThreadSpec[]) =>
      testRegistry.set(shellAtom(environment), shell(...threads)),
    setRaw: (environment: string, value: unknown) =>
      testRegistry.set(shellAtom(environment), value),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("identifies a question's desktop notification by its request, not by its thread", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-9" });

  await presented(1);
  expect(TestNotification.sent[0]!.tag).toBe(notificationTag("one:request-9"));
});

it("gives the same request id in two environments two identities", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-1" });
  app.set("two", { pendingInput: "request-1" });

  await presented(2);
  expect(TestNotification.sent.map(({ tag }) => tag)).toEqual([
    notificationTag("one:request-1"),
    notificationTag("two:request-1"),
  ]);
});

it("closes the notification when the question is answered on any surface", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-1" });
  await presented(1);
  const [notification] = TestNotification.sent;
  expect(notification!.close).not.toHaveBeenCalled();

  app.set("one", { pendingInput: null });
  expect(notification!.close).toHaveBeenCalledOnce();
});

it("leaves the notification open while the same question stays pending", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-1", turnId: "turn-1" });
  await presented(1);
  const [notification] = TestNotification.sent;
  // Queued runs start behind a pending question; neither re-announces nor closes it.
  app.set("one", { pendingInput: "request-1", turnId: "turn-2" });
  app.set("one", { pendingInput: "request-1", turnId: "turn-3" });
  await settled();

  expect(TestNotification.sent).toHaveLength(1);
  expect(notification!.close).not.toHaveBeenCalled();
});

it("replaces one question's notification with the next one's", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-1" });
  app.set("one", { pendingInput: "request-2" });

  await presented(2);
  const [first, second] = TestNotification.sent;
  expect(TestNotification.sent).toHaveLength(2);
  expect(first!.close).toHaveBeenCalledOnce();
  expect(second!.close).not.toHaveBeenCalled();
  expect(second!.tag).toBe(notificationTag("one:request-2"));
});

it("closes only the answered question's notification among several", async () => {
  await using app = setup();
  // Threads already listed when the service starts are its baseline; they notify as they change.
  app.set("one", { id: "a" }, { id: "b" });
  app.start();
  app.set("one", { id: "a", pendingInput: "request-a" }, { id: "b", pendingInput: "request-b" });
  await presented(2);
  const byTag = new Map(
    TestNotification.sent.map((notification) => [notification.tag, notification]),
  );
  const answered = byTag.get(notificationTag("one:request-a"))!;
  const waiting = byTag.get(notificationTag("one:request-b"))!;

  app.set("one", { id: "a", pendingInput: null }, { id: "b", pendingInput: "request-b" });
  expect(answered.close).toHaveBeenCalledOnce();
  expect(waiting.close).not.toHaveBeenCalled();
});

it("closes the notification of a question whose thread left the list", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-1" });
  await presented(1);
  const [notification] = TestNotification.sent;

  app.set("one");
  expect(notification!.close).toHaveBeenCalledOnce();
});

it("does not close a question's notification when its environment merely reconnects", async () => {
  await using app = setup();
  app.start();
  app.set("one", { pendingInput: "request-1" });
  await presented(1);
  const [notification] = TestNotification.sent;

  app.setRaw("one", { ...shell({ pendingInput: "request-1" }), status: "cached" });
  app.setRaw("one", { ...shell({ pendingInput: "request-1" }), status: "synchronizing" });
  app.set("one", { pendingInput: "request-1" });
  await settled();

  expect(notification!.close).not.toHaveBeenCalled();
  expect(TestNotification.sent).toHaveLength(1);
});
