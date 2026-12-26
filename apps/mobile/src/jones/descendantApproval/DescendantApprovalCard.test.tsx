/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import {
  createDescendantApprovalAtoms,
  DESCENDANT_APPROVAL_MESSAGES,
  type DescendantApprovalModel,
  type DescendantApprovalSources,
} from "@t3tools/client-runtime/jones/descendant-approval";
import type { LiveSubscriptionState } from "@t3tools/client-runtime/jones/live-subscription";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadChecklist } from "@t3tools/contracts/jones/threadChecklist";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  model: null as DescendantApprovalModel | null,
  dispatch: vi.fn<(input: unknown) => Promise<AtomCommandResult<unknown, unknown>>>(),
  alert: vi.fn(),
  hostScope: false,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
  TextInput: (props: { value: string; onChangeText: (text: string) => void }) => (
    <input value={props.value} onChange={(event) => props.onChangeText(event.target.value)} />
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: "div" }));
vi.mock("../../components/ui/SheetScrollView", () => ({ SheetScrollView: "div" }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
    accessibilityHint?: string;
  }) => (
    <button
      disabled={props.disabled}
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: harness.alert }));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message, tone }: { message: string; tone?: string }) => (
    <div role="status" data-tone={tone}>
      {message}
    </div>
  ),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { respondToApproval: {} } }));
// Upstream's approval card reads the host auth scope; the real session store loads Expo.
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => harness.hostScope }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [{ environmentId: "parent-env", connection: { phase: "connected" } }],
  }),
}));
vi.mock("@t3tools/client-runtime/jones/thread-checklist", async (load) => ({
  ...(await load<object>()),
  createThreadChecklistAtoms: () => ({ subscription: () => checklists }),
  supportsThreadChecklists: () => true,
  supportsMultipleThreadChecklists: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.dispatch }));
vi.mock("./atoms", () => ({
  get descendantApprovals() {
    if (!harness.model) throw new Error("Missing test model");
    return harness.model;
  },
}));

import { DescendantApprovalCard } from "./DescendantApprovalCard";
import { useDescendantApproval } from "./useDescendantApproval";
import { ThreadChecklistRow } from "../threadChecklist/ThreadChecklistRow";

type Value<K extends keyof DescendantApprovalSources> = Atom.Type<
  ReturnType<DescendantApprovalSources[K]>
>;
const parent = {
  environmentId: EnvironmentId.make("parent-env"),
  threadId: ThreadId.make("parent"),
};
const child = (environment: string): ScopedThreadRef => ({
  environmentId: EnvironmentId.make(environment),
  threadId: ThreadId.make("same-child-id"),
});
const first = child("env-a");
const second = child("env-b");
const requestId = RuntimeRequestId.make("same-request-id");
const approval = {
  requestId,
  requestKind: "command" as const,
  createdAt: "2026-10-27T00:00:00.000Z",
  detail: "Run the requested build",
  responseCapability: "live" as const,
  options: [
    { decision: "accept" as const, label: "Run once" },
    { decision: "decline" as const, label: "Reject build" },
  ],
};

const checklist = (checklistId: string, title: string, itemIds = ["item"]): ThreadChecklist => {
  const times = { createdAt: approval.createdAt, updatedAt: approval.createdAt };
  const item = { text: "Check it", status: "open" as const, section: null, note: null };
  const items = itemIds.map((id) => ({ id, ...item, ...times, position: 0, completedAt: null }));
  return { threadId: parent.threadId, checklistId, title, revision: 1, items, ...times };
};
const release = checklist("default", "Release");
const qa = checklist("qa", "QA");
const checklists = Atom.make<LiveSubscriptionState<ReadonlyArray<ThreadChecklist>, unknown>>({
  status: "live",
  value: [release, qa],
});

function setup() {
  const children = Atom.make<Value<"childThreadInputsAtom">>(
    [first, second].map((ref, index) => ({
      environmentId: ref.environmentId,
      id: ref.threadId,
      title: `Builder ${index + 1}`,
      hasPendingApprovals: true,
    })),
  );
  const presentation = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Value<"presentationAtom">>({
      connection: { phase: "connected", error: null, traceId: null },
    }),
  );
  const shell = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Value<"shellStateAtom">>({ status: "live", error: Option.none() }),
  );
  const session = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Value<"sessionStateAtom">>({
      authenticated: true,
      permissions: ["orchestration:operate"],
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
    }),
  );
  const status = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Value<"threadStatusAtom">>("live"),
  );
  const error = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Value<"threadErrorAtom">>(null),
  );
  const pending = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Value<"pendingRequestsAtom">>({ approvals: [approval] }),
  );
  const model = createDescendantApprovalAtoms({
    childThreadInputsAtom: () => children,
    presentationAtom: presentation,
    shellStateAtom: shell,
    sessionStateAtom: session,
    threadStatusAtom: (ref) => status(ref.environmentId),
    threadErrorAtom: (ref) => error(ref.environmentId),
    pendingRequestsAtom: (ref) => pending(ref.environmentId),
  });
  harness.model = model;
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  const open = vi.fn();
  let controller: ReturnType<typeof useDescendantApproval>;
  function Screen({ parentRef }: { parentRef: ScopedThreadRef | null }) {
    const current = useDescendantApproval(parentRef);
    useLayoutEffect(() => {
      controller = current;
    });
    return current.state ? (
      <DescendantApprovalCard
        state={current.state}
        onRespond={current.onRespond}
        onNext={current.onNext}
        onOpen={open}
      />
    ) : null;
  }
  return {
    registry,
    model,
    children,
    presentation,
    shell,
    session,
    status,
    error,
    pending,
    container,
    open,
    get controller() {
      return controller;
    },
    render(parentRef: ScopedThreadRef | null = parent, shown = <Screen parentRef={parentRef} />) {
      act(() =>
        root.render(<RegistryContext.Provider value={registry}>{shown}</RegistryContext.Provider>),
      );
    },
    button(label: string) {
      const button = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === label,
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      return button;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      harness.model = null;
    },
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.dispatch.mockReset().mockResolvedValue(AsyncResult.success(null));
  harness.alert.mockReset();
  harness.hostScope = false;
});

describe("DescendantApprovalCard", () => {
  it("reuses offered actions, dispatches to the child, and blocks duplicate sends until completion", async () => {
    using screen = setup();
    const response = Promise.withResolvers<AtomCommandResult<unknown, unknown>>();
    harness.dispatch.mockReturnValue(response.promise);
    screen.render();
    expect(screen.container.textContent).toContain("APPROVAL NEEDED");
    expect(screen.container.textContent).toContain(approval.detail);
    expect(screen.container.textContent).not.toContain("Allow session");
    await act(async () => {
      screen.button("Run once").click();
      screen.button("Run once").click();
    });
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      environmentId: first.environmentId,
      input: { threadId: first.threadId, requestId, decision: "accept" },
    });
    expect(screen.button("Run once").disabled).toBe(true);
    expect(screen.button("Reject build").disabled).toBe(true);
    expect(screen.button("Open").disabled).toBe(false);
    act(() => screen.button("Next").click());
    expect(screen.button("Reject build").disabled).toBe(false);
    await act(async () => screen.button("Reject build").click());
    expect(harness.dispatch).toHaveBeenCalledTimes(2);
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      environmentId: second.environmentId,
      input: { threadId: second.threadId, requestId, decision: "decline" },
    });
    expect(screen.button("Run once").disabled).toBe(true);
    await act(async () => response.resolve(AsyncResult.success(null)));
    expect(screen.button("Run once").disabled).toBe(false);
  });

  it("selects the ready child after an offline first child and cycles across identical IDs in distinct environments", async () => {
    using screen = setup();
    screen.registry.set(screen.presentation(first.environmentId), {
      connection: { phase: "offline", error: null, traceId: null },
    });
    screen.render();
    expect(screen.container.textContent).toContain("Builder 2 needs approval");
    expect(screen.container.textContent).toContain("2 of 2 subagents waiting");
    act(() => screen.button("Open").click());
    expect(screen.open).toHaveBeenLastCalledWith(second);
    act(() => screen.button("Next").click());
    expect(screen.container.textContent).toContain("Builder 1 needs approval");
    expect(screen.container.textContent).toContain(DESCENDANT_APPROVAL_MESSAGES.environment);
    act(() =>
      screen.registry.set(screen.presentation(first.environmentId), {
        connection: { phase: "connected", error: null, traceId: null },
      }),
    );
    expect(screen.container.textContent).toContain("Builder 1 needs approval");
    await act(async () => screen.button("Reject build").click());
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      environmentId: first.environmentId,
      input: { threadId: first.threadId, requestId, decision: "decline" },
    });
    act(() => screen.button("Next").click());
    await act(async () => screen.button("Run once").click());
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      environmentId: second.environmentId,
      input: { threadId: second.threadId, requestId, decision: "accept" },
    });
  });

  it.each(["detail", "environment", "permission", "resolved", "capability"] as const)(
    "shows the shared %s reason, blocks responses, and retains Open and Next",
    async (reason) => {
      using screen = setup();
      screen.render();
      const selectedKey = screen.controller.state!.selected.key;
      act(() => {
        screen.model.select(screen.registry, parent, selectedKey);
        if (reason === "detail") screen.registry.set(screen.status(first.environmentId), "cached");
        if (reason === "environment")
          screen.registry.set(screen.presentation(first.environmentId), {
            connection: { phase: "offline", error: null, traceId: null },
          });
        if (reason === "permission") screen.registry.set(screen.session(first.environmentId), null);
        if (reason === "resolved")
          screen.registry.set(screen.pending(first.environmentId), { approvals: [] });
        if (reason === "capability")
          screen.registry.set(screen.pending(first.environmentId), {
            approvals: [{ ...approval, responseCapability: "not_resumable" }],
          });
      });
      expect(screen.container.textContent).toContain(DESCENDANT_APPROVAL_MESSAGES[reason]);
      expect(screen.container.textContent).not.toContain(
        "The provider process for this request is no longer available",
      );
      expect(screen.container.textContent).not.toContain("APPROVAL NEEDED");
      if (reason !== "resolved") {
        expect(screen.container.textContent).toContain(approval.detail);
        expect(screen.button("Run once").disabled).toBe(true);
        expect(screen.button("Reject build").disabled).toBe(true);
        act(() => screen.button("Run once").click());
      }
      expect(harness.dispatch).not.toHaveBeenCalled();
      act(() => screen.button("Open").click());
      expect(screen.open).toHaveBeenCalledWith(first);
      act(() => screen.button("Next").click());
      expect(screen.container.textContent).toContain("Builder 2 needs approval");
      expect(screen.button("Run once").disabled).toBe(false);
      await act(async () => screen.button("Run once").click());
      expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
        environmentId: second.environmentId,
        input: { threadId: second.threadId, requestId, decision: "accept" },
      });
    },
  );

  it("rejects a stale response and reports a send failure while allowing retry", async () => {
    using screen = setup();
    screen.render();
    const respond = screen.controller.onRespond;
    act(() => screen.registry.set(screen.pending(first.environmentId), { approvals: [] }));
    await act(async () => {
      await respond(requestId, "accept");
    });
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(harness.alert).toHaveBeenCalledWith("Approval changed", expect.any(String));
    act(() => screen.registry.set(screen.pending(first.environmentId), { approvals: [approval] }));
    harness.dispatch.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Connection lost"))),
    );
    await act(async () => screen.button("Run once").click());
    expect(harness.alert).toHaveBeenLastCalledWith(
      "Could not respond to approval",
      "Connection lost",
    );
    expect(screen.button("Run once").disabled).toBe(false);
    await act(async () => screen.button("Run once").click());
    expect(harness.dispatch).toHaveBeenCalledTimes(2);
  });

  it("does not show a card for a local draft or after the last approval child leaves", () => {
    using screen = setup();
    screen.render(null);
    expect(screen.container.textContent).toBe("");
    screen.render();
    expect(screen.container.textContent).toContain("Builder 1 needs approval");
    act(() => screen.registry.set(screen.children, []));
    expect(screen.container.textContent).toBe("");
  });
});

describe("ThreadChecklistRow", () => {
  it("labels owner requests and expands the selected item’s details on demand", () => {
    using screen = setup();
    harness.hostScope = true;
    const item = {
      ...qa.items[0]!,
      status: "needs_you" as const,
      note: "Pick a plan",
      details: "- One\n- Two",
    };
    screen.registry.set(checklists, { status: "live", value: [{ ...qa, items: [item] }] });
    screen.render(parent, <ThreadChecklistRow {...parent} />);
    act(() => screen.button("QA · 0/1").click());
    expect(screen.container.textContent).toContain("Needs you");
    expect(screen.container.textContent).toContain("Pick a plan");
    expect(screen.container.textContent).not.toContain("- One");
    act(() => screen.button("Details").click());
    expect(screen.container.textContent).toContain("- One\n- Two");
    act(() => screen.button("Hide").click());
    expect(screen.container.textContent).not.toContain("- One");
  });

  it("keeps the next item typed while the previous one is being added", async () => {
    using screen = setup();
    harness.hostScope = true;
    const added = Promise.withResolvers<AtomCommandResult<unknown, unknown>>();
    harness.dispatch.mockReturnValueOnce(added.promise);
    screen.render(parent, <ThreadChecklistRow {...parent} />);
    act(() => screen.button("QA · 0/1").click());
    const input = screen.container.querySelector("input")!;
    const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    const type = (text: string) => {
      value.set!.call(input, text);
      act(() => void input.dispatchEvent(new Event("input", { bubbles: true })));
    };
    type("Echo");
    await act(async () => screen.button("Add").click());
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      environmentId: parent.environmentId,
      input: { threadId: parent.threadId, checklistId: "qa", text: "Echo" },
    });
    type("Foxtrot");
    await act(async () => added.resolve(AsyncResult.success(null)));
    expect(input.value).toBe("Foxtrot");
    await act(async () => screen.button("Add").click());
    expect(input.value).toBe("");
  });

  it("closes the sheet of a deleted checklist, but not while the checklists load", () => {
    using screen = setup();
    harness.hostScope = true;
    screen.render(parent, <ThreadChecklistRow {...parent} />);
    act(() => screen.button("QA · 0/1").click());
    const sheetAfter = (state: Atom.Type<typeof checklists>) => {
      act(() => screen.registry.set(checklists, state));
      return screen.container.querySelector("section")?.getAttribute("aria-label");
    };
    const failed = { status: "failed", cause: Cause.fail("offline"), retrying: true } as const;
    const live = (...value: ThreadChecklist[]) => ({ status: "live", value }) as const;
    expect(sheetAfter(live(release, checklist("qa", "QA", [])))).toBe("QA");
    expect(sheetAfter({ status: "connecting" })).toBe("Checklist");
    expect(sheetAfter({ ...failed, previous: Option.none() })).toBe("Checklist");
    expect(sheetAfter(live(release, qa))).toBe("QA · 0/1");
    expect(sheetAfter(live(release))).toBeUndefined();
    expect(sheetAfter(live(release, qa))).toBeUndefined();
  });
});
