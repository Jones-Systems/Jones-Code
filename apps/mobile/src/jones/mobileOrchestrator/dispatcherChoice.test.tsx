/* oxlint-disable t3code/no-mock-soup-in-tests -- Only server commands, device storage and the native UI kit are replaced; the choice hooks are real. */
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import type { DispatcherHost } from "./dispatcherFailover";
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

import { useDispatcherSelection } from "./useDispatcherSelection";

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
  renderToStaticMarkup(<Screen />);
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
