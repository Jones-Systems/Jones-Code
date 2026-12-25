/* oxlint-disable t3code/no-mock-soup-in-tests -- Only server commands, device storage and the native UI kit are replaced; the choice hooks are real. */
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import type { NewDispatcherSettings } from "./NewDispatcherProjectPicker";

type Sent = { readonly environmentId: string; readonly input: Record<string, unknown> };
const phone = vi.hoisted(() => ({
  preferences: {} as Preferences,
  sent: [] as Array<Sent & { readonly command: string }>,
  /** Computers that never answer. */
  silent: new Set<string>(),
}));

vi.mock("gt-react-native", () => ({
  useGT: () => (text: TemplateStringsArray | string) =>
    typeof text === "string" ? text : text.join(""),
}));
vi.mock("../../lib/uuid", () => {
  let next = 0;
  return { uuidv4: () => `id-${(next += 1)}` };
});
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/preferences", () => ({ saveMobilePreferences: "save" }));
vi.mock("../../state/threads", () => ({ threadEnvironment: { create: "create" } }));
vi.mock("../../state/use-composer-drafts", () => ({
  assignOrchestratorDraft: () => {},
  flushComposerDrafts: async () => {},
}));
vi.mock("./dispatcherSync", () => ({
  bindDispatcher: "bind",
  rotateDispatcher: "rotate",
  dispatcherSlotsEnabled: () => phone.preferences.manualThreadOverride === undefined,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => async (value: unknown) => {
    if (command === "save") {
      const { transform } = value as { transform: (current: Preferences) => Partial<Preferences> };
      phone.preferences = { ...phone.preferences, ...transform(phone.preferences) };
      return AsyncResult.success(phone.preferences);
    }
    const sent = value as Sent;
    phone.sent.push({ command, ...sent });
    if (phone.silent.has(sent.environmentId))
      return AsyncResult.failure(Cause.fail(new Error("connection lost")));
    return AsyncResult.success({
      binding: { threadId: sent.input.threadId ?? `rotated-${sent.environmentId}` },
    });
  },
}));

import {
  dispatcherHostOrder,
  dispatcherSelectionBlocker,
  resolveDispatcherHost,
  type DispatcherHost,
} from "./dispatcherFailover";
import { useDispatcherSelection } from "./useDispatcherSelection";

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini");
const vps = EnvironmentId.make("vps");
const testServer = EnvironmentId.make("test-server");
const miniThread = ThreadId.make("mini-dispatcher");
const laptopThread = ThreadId.make("laptop-dispatcher");
const slot = (
  threadId: ThreadId,
  status: DispatcherSlotState["status"] = "ready",
): DispatcherSlotState => ({
  slot: "primary",
  revision: 1,
  status,
  binding: {
    threadId,
    projectId: ProjectId.make("fixture"),
    threadCreatedAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
  previousThreadId: null,
  modelSummary: null,
});

describe("Dispatcher failover", () => {
  it("selects the next reachable server in the saved order and returns to the primary", () => {
    const order = dispatcherHostOrder([laptop, mini, vps, testServer], undefined, [vps, laptop]);
    const preferred = {
      environmentId: laptop,
      reachable: false,
      supported: true,
      slot: slot(laptopThread),
    };
    const alternate = {
      environmentId: mini,
      reachable: true,
      supported: true,
      slot: slot(miniThread, "routing"),
    };
    expect(order).toEqual([laptop, mini, vps, testServer]);
    expect(resolveDispatcherHost([alternate, preferred], order, undefined).target).toEqual({
      environmentId: mini,
      threadId: miniThread,
    });
    expect(
      resolveDispatcherHost([alternate, { ...preferred, reachable: true }], order, undefined)
        .target,
    ).toEqual({
      environmentId: laptop,
      threadId: laptopThread,
    });
  });

  it("uses the local preference only for a connected server known to predate slots", () => {
    const legacy = { environmentId: laptop, threadId: laptopThread };
    const host = { environmentId: laptop, reachable: true, supported: false };
    const order = dispatcherHostOrder(undefined, legacy.environmentId, [mini, laptop]);
    expect(resolveDispatcherHost([host], order, legacy).target).toEqual(legacy);
    expect(
      resolveDispatcherHost([{ ...host, supported: undefined }], order, legacy).target,
    ).toBeNull();
    expect(resolveDispatcherHost([{ ...host, supported: true }], order, legacy).target).toBeNull();
  });

  it("prefers a healthy first-party slot over both a broken primary and a legacy binding", () => {
    const preferred = {
      environmentId: laptop,
      reachable: true,
      supported: true,
      slot: slot(laptopThread, "needs_reset"),
    };
    const legacy = { environmentId: vps, threadId: laptopThread };
    const hosts = [
      preferred,
      { environmentId: vps, reachable: true, supported: false },
      { environmentId: mini, reachable: true, supported: true, slot: slot(miniThread, "routing") },
    ];
    expect(resolveDispatcherHost(hosts, [laptop, vps, mini], legacy)).toEqual({
      target: { environmentId: mini, threadId: miniThread },
      setupEnvironmentId: laptop,
      awaitingEnvironmentId: null,
    });
  });

  it("follows a server-side rotation and offers setup for a failed binding", () => {
    const preferred = {
      environmentId: laptop,
      reachable: true,
      supported: true,
      slot: slot(laptopThread, "needs_reset"),
    };
    const order = [laptop, mini];
    expect(resolveDispatcherHost([preferred], order, undefined)).toEqual({
      target: null,
      setupEnvironmentId: laptop,
      awaitingEnvironmentId: null,
    });
    const nextThread = ThreadId.make("rotated-dispatcher");
    const rotated = { ...slot(nextThread), revision: 2, previousThreadId: laptopThread };
    expect(
      resolveDispatcherHost([{ ...preferred, slot: rotated }], order, undefined).target?.threadId,
    ).toBe(nextThread);
  });
});

describe("Dispatcher startup failover hold", () => {
  const order = [laptop, mini];
  const secondary = {
    environmentId: mini,
    reachable: true,
    supported: true,
    readiness: "ready",
    slot: slot(miniThread),
  } as const;
  const connecting = {
    environmentId: laptop,
    reachable: true,
    supported: true,
    readiness: "loading",
  } as const;

  it("holds a send while the preferred host awaits its first slot, then routes to it", () => {
    expect(resolveDispatcherHost([connecting, secondary], order, undefined)).toEqual({
      target: null,
      setupEnvironmentId: null,
      awaitingEnvironmentId: laptop,
    });
    expect(
      resolveDispatcherHost(
        [{ ...connecting, readiness: "ready", slot: slot(laptopThread) }, secondary],
        order,
        undefined,
      ).target,
    ).toEqual({ environmentId: laptop, threadId: laptopThread });
  });

  it("fails over at once when the preferred host fails, disconnects or needs setup", () => {
    for (const preferred of [
      { ...connecting, readiness: "failed" },
      { ...connecting, reachable: false },
      { ...connecting, supported: undefined },
      { ...connecting, readiness: "needs_setup", slot: slot(laptopThread, "unbound") },
      { ...connecting, readiness: "needs_reset", slot: slot(laptopThread, "needs_reset") },
    ] as const) {
      expect(resolveDispatcherHost([preferred, secondary], order, undefined)).toMatchObject({
        target: { environmentId: mini, threadId: miniThread },
        awaitingEnvironmentId: null,
      });
    }
  });

  it("does not hold for a lower-priority host", () => {
    expect(
      resolveDispatcherHost([secondary, { ...connecting }], [mini, laptop], undefined).target,
    ).toEqual({ environmentId: mini, threadId: miniThread });
  });
});

describe("Dispatcher selection", () => {
  const host = { environmentId: mini, reachable: true, supported: true } as const;

  it("reports a failed slot subscription apart from one still connecting", () => {
    expect(dispatcherSelectionBlocker({ ...host, readiness: "failed" })).toBe(
      "subscription_failed",
    );
    expect(dispatcherSelectionBlocker({ ...host, readiness: "loading" })).toBe("connecting");
    expect(dispatcherSelectionBlocker({ ...host, supported: undefined })).toBe("connecting");
    expect(dispatcherSelectionBlocker({ ...host, reachable: false })).toBe("connecting");
    expect(dispatcherSelectionBlocker(undefined)).toBe("connecting");
  });

  it("lets a host with a slot, or a legacy host, take the change", () => {
    expect(
      dispatcherSelectionBlocker({ ...host, readiness: "ready", slot: slot(miniThread) }),
    ).toBe(null);
    expect(dispatcherSelectionBlocker({ ...host, supported: false })).toBe(null);
  });
});

const gone = EnvironmentId.make("gone");
const working = EnvironmentId.make("working");
const settings = {
  modelSelection: { instanceId: "codex", model: "synthetic-model" },
  runtimeMode: "auto",
} as unknown as NewDispatcherSettings;
const project = (environmentId: EnvironmentId) =>
  ({ environmentId, id: ProjectId.make(`${environmentId}-project`) }) as EnvironmentProject;

function open() {
  phone.preferences = {};
  phone.sent = [];
  phone.silent = new Set([gone]);
  const hosts = [gone, working].map(
    (environmentId) =>
      ({
        environmentId,
        supported: true,
        reachable: true,
        readiness: "ready",
        slot: { slot: "primary", revision: 3, binding: null },
      }) as unknown as DispatcherHost,
  );
  let choice: ReturnType<typeof useDispatcherSelection> | undefined;
  function Screen() {
    choice = useDispatcherSelection("draft", hosts, [gone, working], vi.fn(), vi.fn());
    return null;
  }
  renderToStaticMarkup(createElement(Screen));
  return choice!;
}

describe("a change whose computer never confirms it", () => {
  it("does not stop another dispatcher from being chosen", async () => {
    const choice = open();
    await choice.select({ environmentId: gone, threadId: ThreadId.make("old") });
    await choice.retrySelection();
    expect(phone.sent[1]).toEqual(phone.sent[0]);

    await choice.select({ environmentId: working, threadId: ThreadId.make("new") });
    expect(phone.sent.at(-1)).toMatchObject({
      command: "bind",
      environmentId: working,
      input: { threadId: "new" },
    });
    expect(phone.preferences.dispatcherFailoverOrder?.environmentIds).toEqual([working, gone]);
  });

  it("does not stop a thread from being created in another project", async () => {
    const choice = open();
    await choice.createManualThread(project(gone), settings);
    await choice.retryManualThreadCreation();
    expect(phone.sent[1]).toEqual(phone.sent[0]);

    await choice.createManualThread(project(working), settings);
    expect(phone.sent.at(-1)).toMatchObject({
      command: "create",
      environmentId: working,
      input: { projectId: "working-project" },
    });
    expect(phone.preferences.manualThreadOverride?.environmentId).toBe(working);
  });

  it("is not retried after an existing thread was chosen instead", async () => {
    const choice = open();
    await choice.createManualThread(project(gone), settings);
    await choice.setManualThreadOverride({ environmentId: working, threadId: "existing" });
    await choice.retryManualThreadCreation();
    expect(phone.sent).toHaveLength(1);
    expect(phone.preferences.manualThreadOverride?.threadId).toBe("existing");
  });
});
