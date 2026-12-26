/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createRef, type ComponentProps, type ReactElement } from "react";
import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render as renderScreen } from "../../../test/render";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import "../../index.css";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DestinationEnvironment, ShellDestination } from "./model";
import { ShellRunController } from "./controller";
import { randomUUID } from "../../lib/utils";
import {
  SHELL_RUN_STORAGE_KEY,
  type ShellRun,
  ShellRunStore,
  shellRunKey,
  legacyShellRunKey,
  shellRunStore,
} from "./runStore";

type TestTerminal = { threadId: string; terminalId: string; status: string; cwd?: string };
const state = vi.hoisted(() => ({
  environments: [] as DestinationEnvironment[],
  sessions: [] as TestTerminal[],
  metadata: null as Atom.Writable<AsyncResult.AsyncResult<readonly TestTerminal[], never>> | null,
  open: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
  queryTime: 0,
  queryWaiting: true,
  queryHasSnapshot: true,
}));
vi.mock(import("./useShellDestination"), async () => {
  const { resolveShellDestination } = await import("./model");
  const resolve = (fence: Parameters<typeof resolveShellDestination>[0], source: string) =>
    resolveShellDestination(fence, source, state.environments);
  return {
    readShellDestination: resolve,
    useShellDestination: (fence, source) => {
      const destination = resolve(fence, source);
      const environment = state.environments.find(
        (entry) => entry.environmentId === destination.environmentId,
      );
      return {
        destination,
        target: environment
          ? ({
              environmentId: EnvironmentId.make(environment.environmentId),
              serverConfig: { cwd: environment.cwd, keybindings: [] },
            } as never)
          : null,
      };
    },
  };
});
vi.mock(import("../../state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    // Exercise the actual adapter: a live Success snapshot can still be waiting.
    useEnvironmentSubscription: ((query: unknown) =>
      actual.useEnvironmentSubscription(
        query ? state.metadata : null,
      )) as typeof actual.useEnvironmentSubscription,
  };
});

vi.mock(import("../../state/use-atom-command"), async () => {
  const { terminalEnvironment } = await import("../../state/terminal");
  return {
    useAtomCommand: ((command: unknown) =>
      command === terminalEnvironment.open
        ? state.open
        : command === terminalEnvironment.write
          ? state.write
          : command === terminalEnvironment.close
            ? state.close
            : vi.fn(async () => ({ _tag: "Success" }))) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (id) =>
    id === null
      ? null
      : ({
          label: "Source computer",
          connection: { phase: "connected" },
          entry: { target: { _tag: "PrimaryConnectionTarget" } },
          serverConfig: null,
        } as never),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));
vi.mock(import("../../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("../../components/ThreadTerminalDrawer"), async () => {
  const { registerTerminalFocusTarget } = await import("../../lib/terminalFocus");
  return {
    TerminalViewport: (props: {
      cwd: string;
      threadRef: Parameters<typeof registerTerminalFocusTarget>[0]["threadRef"];
      terminalId: string;
      attachExistingOnly?: boolean;
    }) => (
      <textarea
        ref={(element) => {
          if (!element) return;
          return registerTerminalFocusTarget({
            threadRef: props.threadRef,
            terminalId: props.terminalId,
            focus: () => {
              element.focus();
              return document.activeElement === element;
            },
          });
        }}
        aria-label="Native terminal test surface"
        data-cwd={props.cwd}
        data-attach-existing={String(props.attachExistingOnly)}
      />
    ),
  } as never;
});

import ChatMarkdown from "../../components/ChatMarkdown";
import { ConfirmDialogHost } from "../../components/ConfirmDialogHost";
import { MessagesTimeline } from "../../components/chat/MessagesTimeline";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";

const fixtureNow = Date.parse("2026-10-23T12:00:00Z");
let fixture = 0;

function setupFixture() {
  using resources = new DisposableStack();
  resources.defer(() => vi.useRealTimers());
  // Freeze Date before the singleton store and controller capture their clocks; keep timers real.
  vi.setSystemTime(fixtureNow);
  const previousStorage = localStorage.getItem(SHELL_RUN_STORAGE_KEY);
  resources.defer(() => {
    if (previousStorage === null) localStorage.removeItem(SHELL_RUN_STORAGE_KEY);
    else localStorage.setItem(SHELL_RUN_STORAGE_KEY, previousStorage);
    shellRunStore().observe();
  });
  localStorage.removeItem(SHELL_RUN_STORAGE_KEY);
  shellRunStore().observe();
  const registry = AtomRegistry.make();
  resources.defer(() => {
    registry.dispose();
    state.metadata = null;
  });
  state.metadata = Atom.make<AsyncResult.AsyncResult<readonly TestTerminal[], never>>(
    AsyncResult.initial(),
  );
  function publishMetadata() {
    registry.set(
      state.metadata!,
      state.queryHasSnapshot
        ? AsyncResult.success(state.sessions, {
            waiting: state.queryWaiting,
            timestamp: state.queryTime,
          })
        : AsyncResult.initial(true),
    );
  }
  state.environments = [
    {
      environmentId: "mini",
      label: "Mini",
      serverLabel: "Mini",
      cwd: "/destination-only",
      phase: "connected",
      canOperate: true,
    },
  ];
  state.sessions = [];
  state.queryTime = 0;
  state.queryWaiting = true;
  state.queryHasSnapshot = true;
  state.open.mockReset().mockImplementation(async ({ input }) => {
    state.sessions = [
      ...state.sessions,
      {
        threadId: input.threadId,
        terminalId: input.terminalId,
        status: "running",
        cwd: "/app-data/destination-shell",
      },
    ];
    publishMetadata();
    return { _tag: "Success" };
  });
  state.write.mockReset().mockResolvedValue({ _tag: "Success" });
  state.close.mockReset().mockResolvedValue({ _tag: "Success" });
  const owned = resources.move();
  return {
    [Symbol.dispose]: () => owned.dispose(),
    async render(element: ReactElement) {
      await getSyntaxHighlighterPromise("bash");
      publishMetadata();
      const screen = await renderScreen(
        <RegistryContext.Provider value={registry}>
          {element}
          <ConfirmDialogHost />
        </RegistryContext.Provider>,
        { router: false },
      );
      return {
        ...screen,
        rerender: (element: ReactElement) =>
          act(async () => {
            publishMetadata();
            await screen.rerender(
              <RegistryContext.Provider value={registry}>
                {element}
                <ConfirmDialogHost />
              </RegistryContext.Provider>,
            );
          }),
      };
    },
  };
}
function message(
  text: string,
  options: {
    source?: string;
    streaming?: boolean;
    callback?: (command: string) => void;
    backed?: boolean;
    messageId?: string | null;
    threadId?: string;
  } = {},
) {
  const threadRef = scopeThreadRef(
    EnvironmentId.make(options.source ?? "source"),
    ThreadId.make(options.threadId ?? `shell-fixture-${++fixture}`),
  );
  return (
    <ChatMarkdown
      cwd="/source/worktree"
      text={text}
      messageId={options.messageId === null ? undefined : (options.messageId ?? "message")}
      threadRef={options.backed === false ? undefined : threadRef}
      onRunShellCommand={options.callback ?? vi.fn()}
      isStreaming={options.streaming ?? false}
    />
  );
}
const fence = (meta = "environment=mini label=Mini", code = "pwd", close = true) =>
  `\`\`\`jones-shell ${meta}\n${code}\n${close ? "```" : ""}`;
const play = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Run on Mini"]')!;

const runAgain = (container: Element) =>
  [...container.querySelectorAll("button")].find((button) => button.textContent === "Run again")!;
const question = () =>
  page.getByRole("alertdialog", { name: "Run this command again on Mini?", exact: true });
const answer = (name: "Run again" | "Cancel") =>
  question().getByRole("button", { name, exact: true });

async function waitForRun(phase: ShellRun["phase"], writes = 1) {
  await act(async () => {
    await expect
      .poll(() => {
        if (state.write.mock.calls.length !== writes) return null;
        const id = state.open.mock.lastCall?.[0].input.terminalId;
        const runs: ShellRun[] = JSON.parse(localStorage.getItem(SHELL_RUN_STORAGE_KEY) ?? "[]");
        return runs.find((run) => run.terminalId === id)?.phase;
      })
      .toBe(phase);
  });
}

function timeline(threadId: string) {
  const environmentId = EnvironmentId.make("source");
  const props: ComponentProps<typeof MessagesTimeline> = {
    isWorking: false,
    listRef: createRef(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `source:${threadId}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: environmentId,
    markdownCwd: "/source/worktree",
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: "/source/worktree",
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
    onRunShellCommand: vi.fn(),
    timelineEntries: ["native-a", "native-b"].map((id) => ({
      id: `entry-${id}`,
      kind: "message",
      createdAt: "2026-03-17T19:12:28.000Z",
      message: {
        id: MessageId.make(id),
        role: "assistant",
        text: fence(),
        runId: null,
        createdAt: "2026-03-17T19:12:28.000Z",
        updatedAt: "2026-03-17T19:12:28.000Z",
        streaming: false,
      },
    })),
  };
  return (
    <div style={{ height: 1200, width: 900, display: "flex", flexDirection: "column" }}>
      <MessagesTimeline {...props} />
    </div>
  );
}

describe("destination shell Markdown UI", () => {
  it("propagates native message identity through the production timeline and keeps Close independent", async () => {
    using harness = setupFixture();
    const { render } = harness;
    const threadId = `production-${++fixture}`;
    await using view = await render(timeline(threadId));
    const blocks = () => [
      ...view.container.querySelectorAll<HTMLElement>("[data-shell-destination]"),
    ];
    await expect.poll(() => blocks().length).toBe(2);
    await act(async () => play(blocks()[0]!).click());
    await waitForRun("running");
    expect(play(blocks()[1]!).disabled).toBe(false);
    expect(blocks()[1]!.querySelector("textarea")).toBeNull();
    await act(async () => play(blocks()[1]!).click());
    await waitForRun("running", 2);
    const runs: ShellRun[] = JSON.parse(localStorage.getItem(SHELL_RUN_STORAGE_KEY)!);
    expect(runs.map((run) => run.key).sort()).toEqual(
      ["native-a", "native-b"]
        .map((id) => shellRunKey("source", threadId, 0, "mini", "pwd\n", id))
        .sort(),
    );
    expect(new Set(runs.map((run) => run.terminalId)).size).toBe(2);
    await view.rerender(timeline(threadId));
    expect(view.container.querySelectorAll("textarea")).toHaveLength(2);
    await act(async () =>
      [...blocks()[0]!.querySelectorAll("button")]
        .find((button) => button.textContent === "Close")!
        .click(),
    );
    await act(async () => {
      await expect.poll(() => state.close.mock.calls.length).toBe(1);
      await expect.poll(() => shellRunStore().get(runs[0]!.key)?.phase).toBe("closed");
    });
    expect(blocks()[0]!.querySelector("textarea")).toBeNull();
    expect(blocks()[1]!.querySelector("textarea")).not.toBeNull();
    await view.unmount();
    shellRunStore().observe();
    await using remount = await render(
      <>
        {message(fence(), { threadId, messageId: "native-a" })}
        {message(fence(), { threadId, messageId: "native-b" })}
      </>,
    );
    await expect.poll(() => remount.container.querySelectorAll("textarea").length).toBe(1);
    expect(state.write).toHaveBeenCalledTimes(2);
    expect(state.close.mock.calls[0]?.[0].input.terminalId).toBe(runs[0]!.terminalId);
  });
  it("keeps repeated blocks within one message separate", async () => {
    using harness = setupFixture();
    const { render } = harness;
    await using view = await render(message(`${fence()}\n\n${fence()}`));
    const { container } = view;
    const blocks = [...container.querySelectorAll<HTMLElement>("[data-shell-destination]")];
    expect(blocks).toHaveLength(2);
    await act(async () => play(blocks[0]!).click());
    await waitForRun("running");
    expect(blocks[1]!.querySelector("textarea")).toBeNull();
    await act(async () => play(blocks[1]!).click());
    await waitForRun("running", 2);
    expect(container.querySelectorAll("textarea")).toHaveLength(2);
  });
  it.each(["source", "mini"])(
    "visibly refuses a missing message identity on %s",
    async (source) => {
      using harness = setupFixture();
      const { render } = harness;
      const callback = vi.fn();
      await using view = await render(message(fence(), { source, messageId: null, callback }));
      const { container } = view;
      expect(play(container).disabled).toBe(true);
      expect(container.textContent).toContain("no stable identity");
      expect(callback).not.toHaveBeenCalled();
      expect(state.open).not.toHaveBeenCalled();
    },
  );
  it.each(["opening", "writing", "writeUnknown"] as const)(
    "shows ambiguous legacy %s without attaching or replaying it",
    async (phase) => {
      using harness = setupFixture();
      const { render } = harness;
      const threadId = `legacy-${++fixture}`;
      const legacy = {
        key: legacyShellRunKey(shellRunKey("source", threadId, 0, "mini", "pwd\n", "message"))!,
        environmentId: "mini",
        terminalId: `run-${randomUUID()}`,
        cwd: "/destination-only",
        phase,
        updatedAt: fixtureNow,
      };
      localStorage.setItem(SHELL_RUN_STORAGE_KEY, JSON.stringify([legacy]));
      shellRunStore().observe();
      await using view = await render(
        <>
          {message(fence(), { threadId, messageId: "message-a" })}
          {message(fence(), { threadId, messageId: "message-b" })}
        </>,
      );
      const { container } = view;
      const blocks = [...container.querySelectorAll<HTMLElement>("[data-shell-destination]")];
      for (const block of blocks) {
        expect(play(block).disabled).toBe(true);
        expect(block.textContent).toContain("terminal cannot be safely assigned");
      }
      expect(container.querySelector("textarea")).toBeNull();
      expect(state.open).not.toHaveBeenCalled();
      runAgain(blocks[0]!).click();
      await expect.element(question()).toBeVisible();
      await expect
        .poll(() => question().element().textContent)
        .toContain("Delivery of the earlier run is unknown.");
      expect(state.open).not.toHaveBeenCalled();
      await answer("Run again").click();
      await waitForRun("running");
      expect(state.open.mock.calls[0]?.[0].input.terminalId).not.toBe(legacy.terminalId);
      expect(play(blocks[1]!).disabled).toBe(true);
      expect(blocks[1]!.querySelector("textarea")).toBeNull();
      expect(JSON.parse(localStorage.getItem(SHELL_RUN_STORAGE_KEY)!)).toContainEqual(legacy);
      expect(state.write).toHaveBeenCalledTimes(1);
      expect(state.close).not.toHaveBeenCalled();
    },
  );
  it("uses a successful waiting metadata stream to mount, focus, and preserve the native terminal", async () => {
    using harness = setupFixture();
    const { render } = harness;
    const element = message(fence());
    await using view = await render(element);
    expect(view.container.textContent).toContain("Mini · ready");
    expect(
      view.container.querySelector('[aria-label="Destination computer: mini"]'),
    ).not.toBeNull();
    await act(async () => {
      play(view.container).click();
      play(view.container).click();
    });
    await waitForRun("running");
    expect(state.open).toHaveBeenCalledTimes(1);
    expect(state.write).toHaveBeenCalledTimes(1);
    expect(state.open.mock.calls[0]?.[0]).toMatchObject({
      environmentId: "mini",
      input: { threadId: "jones-shell-run", cwd: "/destination-only" },
    });
    expect(view.container.textContent).toContain("Mini · /app-data/destination-shell · running");
    const terminal = view.container.querySelector("textarea")!;
    expect(terminal.getAttribute("data-attach-existing")).toBe("true");
    terminal.blur();
    expect(document.activeElement).not.toBe(terminal);
    await act(async () =>
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Focus terminal on Mini"]')!
        .click(),
    );
    expect(document.activeElement).toBe(terminal);
    expect(state.write).toHaveBeenCalledTimes(1);
    await view.unmount();
    expect(state.close).not.toHaveBeenCalled();
    await using remount = await render(element);
    expect(remount.container.querySelector("textarea")).not.toBeNull();
    expect(state.write).toHaveBeenCalledTimes(1);
    await act(async () =>
      [...remount.container.querySelectorAll("button")]
        .find((button) => button.textContent === "Close")!
        .click(),
    );
    await waitForRun("closed");
    expect(state.close.mock.calls[0]?.[0].input.deleteHistory).toBe(true);
    expect(remount.container.querySelector("textarea")).toBeNull();
  });
  it("uses the existing callback for the source computer without opening a second terminal", async () => {
    using harness = setupFixture();
    const { render } = harness;
    const callback = vi.fn();
    await using view = await render(message(fence(), { source: "mini", callback }));
    const { container } = view;
    expect(container.textContent).toContain("Mini · self");
    await act(async () => play(container).click());
    expect(callback).toHaveBeenCalledExactlyOnceWith("pwd");
    expect(state.open).not.toHaveBeenCalled();
  });
  it("checks a restored session and reports a server restart without recreating or replaying it", async () => {
    using harness = setupFixture();
    const { render } = harness;
    const element = message(fence());
    await using view = await render(element);
    await act(async () => play(view.container).click());
    await waitForRun("running");
    await view.unmount();
    state.sessions = [];
    await using checking = await render(element);
    expect(checking.container.textContent).toContain("checking previous terminal");
    expect(checking.container.querySelector("textarea")).toBeNull();
    await checking.unmount();
    const terminalId = state.open.mock.lastCall?.[0].input.terminalId;
    const recordedRuns: ShellRun[] = JSON.parse(
      localStorage.getItem(SHELL_RUN_STORAGE_KEY) ?? "[]",
    );
    state.queryTime = recordedRuns.find((run) => run.terminalId === terminalId)!.updatedAt + 1;
    await using missing = await render(element);
    await waitForRun("unavailable");
    expect(missing.container.textContent).toContain("The previous terminal is unavailable");
    expect(missing.container.querySelector("textarea")).toBeNull();
    expect(state.open).toHaveBeenCalledTimes(1);
    expect(state.write).toHaveBeenCalledTimes(1);
    expect(state.close).not.toHaveBeenCalled();
  });
  it("waits for the first metadata snapshot without mounting or recreating a terminal", async () => {
    using harness = setupFixture();
    const { render } = harness;
    state.queryHasSnapshot = false;
    const element = message(fence());
    await using view = await render(element);
    await act(async () => play(view.container).click());
    await waitForRun("running");
    expect(view.container.textContent).toContain("checking previous terminal");
    expect(view.container.querySelector("textarea")).toBeNull();
    await view.unmount();
    state.queryHasSnapshot = true;
    await using confirmed = await render(element);
    expect(confirmed.container.querySelector("textarea")).not.toBeNull();
    expect(state.open).toHaveBeenCalledTimes(1);
    expect(state.write).toHaveBeenCalledTimes(1);
  });
  it.each(["offline", "connecting", "no-permission", "unknown", "label-mismatch"])(
    "shows the disabled reason for %s",
    async (status) => {
      using harness = setupFixture();
      const { render } = harness;
      if (status === "unknown") state.environments = [];
      else if (status === "no-permission")
        state.environments = state.environments.map((entry) => ({ ...entry, canOperate: false }));
      else if (status === "offline" || status === "connecting")
        state.environments = state.environments.map((entry) => ({ ...entry, phase: status }));
      await using view = await render(
        message(fence(status === "label-mismatch" ? "environment=mini label=Laptop" : undefined)),
      );
      const { container } = view;
      expect(container.querySelector(`[data-shell-destination="${status}"]`)).not.toBeNull();
      expect(
        container.querySelector<HTMLButtonElement>('button[aria-label^="Run on"]')!.disabled,
      ).toBe(true);
      expect(container.querySelector("p")?.textContent).not.toBe("");
      if (status === "label-mismatch")
        expect(container.textContent).toContain("Agent claimed: Laptop");
      expect(state.open).not.toHaveBeenCalled();
    },
  );
  it("keeps a failed write visible and Run again requires a fresh terminal", async () => {
    using harness = setupFixture();
    const { render } = harness;
    state.write.mockResolvedValue({ _tag: "Failure" });
    await using view = await render(message(fence()));
    const { container } = view;
    await act(async () => play(container).click());
    await waitForRun("writeUnknown");
    expect(container.textContent).toContain("Command delivery is unknown");
    expect(container.querySelector("textarea")).not.toBeNull();
    const firstId = state.open.mock.calls[0]?.[0].input.terminalId;
    runAgain(container).click();
    await expect
      .poll(() => question().element().textContent)
      .toContain("Delivery of the earlier run is unknown.");
    expect(state.open).toHaveBeenCalledTimes(1);
    await answer("Run again").click();
    await waitForRun("writeUnknown", 2);
    expect(state.open.mock.calls[1]?.[0].input.terminalId).not.toBe(firstId);
    expect(state.write).toHaveBeenCalledTimes(2);
  });
  it("asks before every Run again, and starts exactly one terminal on a double confirm", async () => {
    using harness = setupFixture();
    await using view = await harness.render(message(fence(undefined, "make deploy")));
    const { container } = view;
    await act(async () => play(container).click());
    // The first Play needs one click.
    await waitForRun("running");
    expect(question().query()).toBeNull();

    runAgain(container).click();
    runAgain(container).click();
    await expect.element(question()).toBeVisible();
    const text = question().element().textContent;
    expect(text).toContain("The earlier run may still be going.");
    expect(text).toContain("make deploy");
    expect(text).toContain("/destination-only");
    expect(state.open).toHaveBeenCalledTimes(1);

    const confirm = answer("Run again").element() as HTMLButtonElement;
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    await waitForRun("running", 2);
    // The double click on Run again asked once, so no second question follows.
    await expect.element(question()).not.toBeInTheDocument();
    expect(state.open).toHaveBeenCalledTimes(2);
    expect(state.write.mock.calls.map(([call]) => call.input.data)).toEqual([
      "make deploy\r",
      "make deploy\r",
    ]);

    runAgain(container).click();
    await expect.element(question()).toBeVisible();
    await answer("Cancel").click();
    await expect.element(question()).not.toBeInTheDocument();
    expect(state.open).toHaveBeenCalledTimes(2);
  });
  it.each(["Enter", "Escape"])("starts nothing when %s answers Run again", async (key) => {
    using harness = setupFixture();
    await using view = await harness.render(message(fence()));
    const { container } = view;
    await act(async () => play(container).click());
    await waitForRun("running");
    runAgain(container).click();
    // Cancel has the focus, so Enter cancels.
    await expect.element(answer("Cancel")).toHaveFocus();
    await userEvent.keyboard(`{${key}}`);
    await expect.element(question()).not.toBeInTheDocument();
    expect(state.open).toHaveBeenCalledTimes(1);
    expect(state.write).toHaveBeenCalledTimes(1);
    // Asking and cancelling leave the terminal attached, and reopening it asks nothing.
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Focus terminal on Mini"]')!
        .click(),
    );
    expect(document.activeElement).toBe(container.querySelector("textarea"));
    expect(question().query()).toBeNull();
  });
  it("asks without a warning once the earlier run has ended", async () => {
    using harness = setupFixture();
    const threadId = `ended-${++fixture}`;
    localStorage.setItem(
      SHELL_RUN_STORAGE_KEY,
      JSON.stringify([
        {
          key: shellRunKey("source", threadId, 0, "mini", "pwd\n", "message"),
          environmentId: "mini",
          terminalId: `run-${randomUUID()}`,
          cwd: "/destination-only",
          phase: "closed",
          updatedAt: fixtureNow,
        },
      ]),
    );
    shellRunStore().observe();
    await using view = await harness.render(message(fence(), { threadId }));
    runAgain(view.container).click();
    await expect.element(question()).toBeVisible();
    expect(question().element().textContent).not.toContain("earlier run");
    await answer("Run again").click();
    await waitForRun("running");
    expect(state.open).toHaveBeenCalledTimes(1);
  });
  it("refuses Run again when the directory changes after confirmation while waiting for the run lock", async () => {
    using harness = setupFixture();
    state.environments = state.environments.map((entry) => ({ ...entry, cwd: "/project-a" }));
    const threadId = `queued-${++fixture}`;
    const key = shellRunKey("source", threadId, 0, "mini", "pwd\n", "message");
    const lockName = `${SHELL_RUN_STORAGE_KEY}:run:${key}`;
    await using view = await harness.render(message(fence(), { threadId }));
    await act(async () => play(view.container).click());
    await waitForRun("running");

    runAgain(view.container).click();
    await expect.element(question()).toBeVisible();
    expect(question().element().textContent).toContain("/project-a");
    await navigator.locks.request(lockName, async () => {
      await answer("Run again").click();
      await expect
        .poll(async () =>
          (await navigator.locks.query()).pending?.some((lock) => lock.name === lockName),
        )
        .toBe(true);
      state.environments = state.environments.map((entry) => ({ ...entry, cwd: "/project-b" }));
    });
    // Queue behind the confirmed run so the assertions observe its completed lock callback.
    await navigator.locks.request(lockName, () => {
      expect.soft(state.open.mock.calls.map(([call]) => call.input.cwd)).toEqual(["/project-a"]);
      expect.soft(state.write).toHaveBeenCalledTimes(1);
    });
    await expect
      .element(view.getByRole("alert"))
      .toHaveTextContent(
        "The computer or the earlier run changed while you were deciding. No command was sent. Check them, then try again.",
      );
  });
  it.each(["directory", "earlier run"])(
    "sends nothing when the %s changed while the question was open",
    async (changed) => {
      using harness = setupFixture();
      const threadId = `changed-${++fixture}`;
      const key = shellRunKey("source", threadId, 0, "mini", "pwd\n", "message");
      await using view = await harness.render(message(fence(), { threadId }));
      const { container } = view;
      await act(async () => play(container).click());
      await waitForRun("running");
      runAgain(container).click();
      await expect.element(question()).toBeVisible();
      await act(async () => {
        if (changed === "directory")
          state.environments = state.environments.map((entry) => ({ ...entry, cwd: "/moved" }));
        else
          await shellRunStore().save({
            ...shellRunStore().get(key)!,
            terminalId: `run-${randomUUID()}`,
          });
      });
      await answer("Run again").click();
      await expect
        .poll(() => view.getByRole("alert").element().textContent)
        .toContain("changed while you were deciding. No command was sent.");
      expect(state.open).toHaveBeenCalledTimes(1);
      expect(state.write).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    [fence(), { streaming: true }],
    [fence(undefined, "pwd", false), {}],
    [fence(undefined, "pwd\nwhoami"), {}],
    [fence(undefined, "echo\u200bbad"), {}],
    [fence(undefined, "echo \\"), {}],
    [fence(), { backed: false }],
  ])("does not run incomplete, unsafe, or non-project blocks", async (text, options) => {
    using harness = setupFixture();
    const { render } = harness;
    const callback = vi.fn();
    await using view = await render(message(text, { ...options, callback }));
    const { container } = view;
    expect(play(container).disabled).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    expect(state.open).not.toHaveBeenCalled();
  });
  it("keeps legacy Run in terminal and blocks destination metadata on plain shell fences", async () => {
    using harness = setupFixture();
    const { render } = harness;
    const callback = vi.fn();
    await using view = await render(message("```bash\npwd\n```", { callback }));
    const { container, rerender } = view;
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Run in terminal"]',
    )!;
    await act(async () => button.click());
    expect(callback).toHaveBeenCalledExactlyOnceWith("pwd");
    await rerender(message("```bash environment=mini\npwd\n```", { callback }));
    expect(container.querySelector('button[aria-label="Run in terminal"]')).toBeNull();
    expect(container.textContent).toContain("Use a jones-shell fence");
  });
});

describe("browser cross-context run coordination", () => {
  it("uses native Web Locks across browsing contexts and observes shared storage updates", async () => {
    using _harness = setupFixture();
    await using screen = await renderScreen(<iframe sandbox="allow-same-origin" />, {
      router: false,
    });
    const frame = screen.container.querySelector("iframe")!;
    const otherWindow = frame.contentWindow!;
    const locks = otherWindow.navigator.locks;
    expect(locks).toBeDefined();
    const aStore = shellRunStore();
    const bStore = new ShellRunStore(otherWindow.localStorage, Date.now, {
      exclusive: (name, work) => locks.request(name, work),
      tryExclusive: (name, work) =>
        locks.request(name, { ifAvailable: true }, (lock) => (lock ? work() : undefined)),
    });
    const a = new ShellRunController(aStore, randomUUID);
    const b = new ShellRunController(bStore, randomUUID);
    const destination: ShellDestination = {
      status: "ready",
      environmentId: "mini",
      label: "Mini",
      cwd: "/destination-only",
      reason: null,
    };
    const terminal = {
      open: vi.fn(async () => true),
      write: vi.fn(async () => false),
      close: vi.fn(async () => true),
    };
    const key = shellRunKey("source", `native-locks-${++fixture}`, 0, "mini", "pwd\n", "message");
    const input = { key, code: "pwd\n", complete: true, destination: () => destination, terminal };
    await Promise.all([a.run(input), b.run(input)]);
    expect(terminal.open).toHaveBeenCalledTimes(1);
    expect(terminal.write).toHaveBeenCalledTimes(1);
    const otherKey = shellRunKey(
      "source",
      `native-locks-${fixture}`,
      1,
      "mini",
      "pwd\n",
      "message",
    );
    await b.run({ ...input, key: otherKey });
    // This notification is a real storage event from the other browsing context.
    await expect.poll(() => aStore.get(otherKey)?.phase).toBe("writeUnknown");
    const restored = new ShellRunStore(localStorage);
    expect(restored.get(key)?.phase).toBe("writeUnknown");
    expect(restored.get(otherKey)?.phase).toBe("writeUnknown");
    await new ShellRunController(restored, randomUUID).run(input);
    expect(terminal.write).toHaveBeenCalledTimes(2);
  });
});
