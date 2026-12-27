import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { createRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn<(target: unknown, handlers: PreviewStreamEvents) => unknown>(),
  setPaused: vi.fn<(paused: boolean) => void>(),
  setFrameCap: vi.fn<(maxWidth: number, maxHeight: number) => boolean>(),
  stopClient: vi.fn<() => void>(),
  sent: [] as PreviewStreamInput[],
  access: { url: "ws://preview.test", token: "test" },
  painted: null as (() => void) | null,
}));

vi.mock(import("@t3tools/client-runtime/preview/server-browser-stream"), async (original) => ({
  ...(await original()),
  createPreviewStreamClient: mocks.createClient as never,
  createPreviewFramePainter: (_canvas, onPainted) => {
    mocks.painted = onPainted ?? null;
    return { paint: () => undefined, stop: () => undefined };
  },
}));

vi.mock(import("~/state/previewStream"), async (original) => ({
  ...(await original()),
  usePreviewStreamAccess: () => mocks.access as never,
}));

import { ServerBrowserSurface, type ServerBrowserHandle } from "./ServerBrowserSurface";

function setup() {
  mocks.sent.length = 0;
  mocks.painted = null;
  mocks.setPaused.mockReset();
  mocks.setFrameCap.mockReset().mockReturnValue(true);
  mocks.stopClient.mockReset();
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => {
      mocks.sent.push(input);
      return true;
    },
    setPaused: mocks.setPaused,
    setFrameCap: mocks.setFrameCap,
    stop: mocks.stopClient,
  }));
}

async function renderSurface(
  controller: PreviewStreamControl["controller"],
  followSize = false,
  privateSignIn = false,
) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  await using stack = new AsyncDisposableStack();
  const ref = createRef<ServerBrowserHandle>();
  const screen = stack.use(
    await render(
      <ServerBrowserSurface
        ref={ref}
        environmentId={EnvironmentId.make("environment-copy")}
        threadId="thread-copy"
        tabId="tab-copy"
        visible
        followSize={followSize}
        privateSignIn={privateSignIn}
        className="flex-1"
      />,
      { container },
    ),
  );
  await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() => {
    handlers.onConnectedChange(true);
    mocks.painted?.();
  });
  await act(() =>
    handlers.onControl?.({ canOperate: true, controller, generation: 1, dialog: null }),
  );
  mocks.sent.length = 0;
  const input = container.querySelector("textarea")!;
  const canvas = container.querySelector("canvas")!;
  stack.move();
  return { screen, input, canvas, ref };
}

const keys = () => mocks.sent.filter((input) => input.type === "key");

describe("ServerBrowserSurface clipboard commands", () => {
  it("sends a keyboard Copy or Cut once and leaves menu Copy working after any shortcut", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    await userEvent.click(canvas);
    input.focus();
    const prevented: boolean[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (/^[cx]$/i.test(event.key)) prevented.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", onKeyDown);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

    // An unprevented copy or cut key also makes the browser fire copy or cut: here Chromium's
    // Ctrl key binding, on macOS Electron's menu after the Meta keyup.
    for (const [shortcut, cancels] of [
      ["{Control>}x{/Control}", true],
      ["{Control>}c{/Control}", true],
      ["{Meta>}{x>}{/Meta}{/x}", true],
      ["{Control>}{Shift>}c{/Shift}{/Control}", false],
      ["{Control>}{Alt>}x{/Alt}{/Control}", false],
    ] as const) {
      mocks.sent.length = 0;
      prevented.length = 0;
      await userEvent.keyboard(shortcut);
      expect(prevented, shortcut).toEqual([cancels]);
      expect(keys().filter((key) => /^[cx]$/i.test(key.key)).length, shortcut).toBe(2);
      expect(input.value).toBe("\u200b");

      mocks.sent.length = 0;
      expect(document.execCommand("copy")).toBe(true);
      expect(keys(), shortcut).toEqual([
        { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
        { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      ]);
    }
  });
});

describe("ServerBrowserSurface page copies without the async clipboard", () => {
  it("puts text the page copied on the clipboard over plain http", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    // Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    using _restore = {
      [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "clipboard"),
    };
    const copied: string[] = [];
    using _execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
      copied.push((document.activeElement as HTMLTextAreaElement).value);
      return true;
    });

    await act(() => handlers.onClipboard?.("copied from the page"));
    await vi.waitFor(() => expect(copied).toEqual(["copied from the page"]));
  });
});

describe("ServerBrowserSurface frames", () => {
  it("waits for a grant to reload a crashed page before paint and preserves its agent viewport", async () => {
    setup();
    const { screen, ref } = await renderSurface("agent");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    const agent = { canOperate: true, controller: "agent", generation: 2, dialog: null } as const;
    await act(() => {
      handlers.onConnectedChange(false);
      handlers.onConnectedChange(true);
      handlers.onViewport({ width: 1280, height: 800 });
      handlers.onControl?.(agent);
    });
    const result = ref.current!.reload();
    expect(mocks.sent).toEqual([{ type: "takeControl" }]);
    await act(() => handlers.onControl?.({ ...agent, controller: "you", generation: 3 }));
    expect(await result).toBe(true);
    expect(mocks.sent).toEqual([{ type: "takeControl" }, { type: "reload" }]);
    expect(ref.current!.endPrivateSignIn()).toBe(false);
    await act(() =>
      handlers.onControl?.({ ...agent, controller: "you", generation: 3, phase: "idle" }),
    );
    expect(ref.current!.endPrivateSignIn()).toBe(true);
    expect(mocks.sent.at(-1)).toEqual({ type: "endPrivateSignIn" });
    await act(() =>
      handlers.onControl?.({
        ...agent,
        controller: "you",
        generation: 3,
        phase: "releasing-navigation",
      }),
    );
    expect(ref.current!.cancelRelease()).toBe(true);
    expect(mocks.sent.at(-1)).toEqual({ type: "cancelRelease" });
  });

  it.each(["auth", "challenge", "pdf"] as const)(
    "suspends first-frame warnings during %s and re-arms after dismissal",
    async (mode) => {
      setup();
      const container = document.createElement("div");
      container.style.cssText = "width: 400px; height: 300px; display: flex;";
      const onStreamState = vi.fn();
      const onNoFrames = vi.fn();
      const view = (pdf: boolean) => (
        <ServerBrowserSurface
          environmentId={EnvironmentId.make("environment-frames")}
          threadId="thread-frames"
          tabId="tab-frames"
          visible
          followSize={false}
          pdfUrl={pdf ? "data:application/pdf," : null}
          onStreamState={onStreamState}
          onNoFrames={onNoFrames}
          className="flex-1"
        />
      );
      await using screen = await render(view(false), { container });
      await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
      const handlers = mocks.createClient.mock.calls.at(-1)![1];
      const control = {
        canOperate: true,
        controller: "agent",
        generation: 1,
        dialog: null,
      } as const;
      using _timers = fakeTimers();
      await act(() => handlers.onConnectedChange(true));
      expect(onStreamState).toHaveBeenLastCalledWith("waiting");
      await act(() => vi.advanceTimersByTime(5_000));
      if (mode === "pdf") await screen.rerender(view(true));
      else
        await act(() =>
          handlers.onControl?.({
            ...control,
            dialog: {
              type: mode === "auth" ? "auth" : "prompt",
              ...(mode === "challenge" ? { authChallengeId: "challenge" } : {}),
              message: "Sign in",
              defaultValue: "",
            },
          }),
        );
      await act(() => vi.advanceTimersByTime(15_000));
      expect(onNoFrames).not.toHaveBeenCalled();
      expect(onStreamState).toHaveBeenLastCalledWith("presenting");
      expect(onStreamState).not.toHaveBeenCalledWith("stale");
      expect(onStreamState).not.toHaveBeenCalledWith("stalled");
      if (mode === "pdf") await screen.rerender(view(false));
      else await act(() => handlers.onControl?.(control));
      await act(() => vi.advanceTimersByTime(9_999));
      expect(onNoFrames).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTime(1));
      expect(onStreamState).toHaveBeenLastCalledWith("stalled");
      expect(onNoFrames).toHaveBeenCalledOnce();
      await act(() => mocks.painted?.());
      expect(onStreamState).toHaveBeenLastCalledWith("fresh");
      const canvas = container.querySelector("canvas")!;
      expect(getComputedStyle(canvas).opacity).toBe("1");
      await act(() => handlers.onConnectedChange(false));
      expect(onStreamState).toHaveBeenLastCalledWith("disconnected");
      expect(Number(getComputedStyle(canvas).opacity)).toBeLessThan(1);
      await act(() => handlers.onConnectedChange(true));
      expect(onStreamState).toHaveBeenLastCalledWith("refreshing");
      await act(() => vi.advanceTimersByTime(10_000));
      expect(onStreamState).toHaveBeenLastCalledWith("stale");
      await act(() => mocks.painted?.());
      expect(getComputedStyle(canvas).opacity).toBe("1");
      expect(mocks.createClient).toHaveBeenCalledOnce();
    },
  );

  it("reports a connected stream that never delivers a frame until one arrives", async () => {
    setup();
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId="tab-frames"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(9_999));
    expect(onNoFrames).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    expect(onNoFrames).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not drawing it");

    await act(() => mocks.painted?.());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("blocks stale pixels and typing and re-arms the watchdog after a successful paint", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    using _timers = fakeTimers();
    await act(() => {
      handlers.onConnectedChange(false);
      handlers.onConnectedChange(true);
      handlers.onViewport({ width: 1280, height: 800 });
      handlers.onControl?.({ canOperate: true, controller: "you", generation: 2, dialog: null });
    });
    expect(input.disabled).toBe(true);
    const rect = canvas.getBoundingClientRect();
    canvas.setPointerCapture = () => undefined;
    const press = () =>
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          buttons: 1,
          pointerType: "mouse",
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }),
      );
    press();
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a", code: "KeyA" }));
    expect(mocks.sent).toEqual([]);
    await act(() => vi.advanceTimersByTime(10_000));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    canvas.width = 1280;
    canvas.height = 800;
    await act(() => mocks.painted?.());
    expect(input.disabled).toBe(false);
    press();
    expect(mocks.sent.at(-1)).toMatchObject({ type: "mouse", action: "down" });
  });

  it("pauses frame streaming while document.hidden is true without detaching the viewer", async () => {
    setup();
    let hidden = false;
    using _hidden = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-hidden")}
        threadId="thread-hidden"
        tabId="tab-hidden"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalledTimes(1));
    expect(mocks.createClient.mock.calls[0]?.[0]).toMatchObject({ paused: false });
    expect(mocks.stopClient).not.toHaveBeenCalled();

    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));

    hidden = true;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.stopClient).not.toHaveBeenCalled();
    expect(mocks.setPaused).toHaveBeenLastCalledWith(true);

    // Pausing while hidden must not report stalled frames.
    await act(() => vi.advanceTimersByTime(15_000));
    expect(onNoFrames).not.toHaveBeenCalled();

    hidden = false;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.createClient).toHaveBeenCalledTimes(1);
    expect(mocks.setPaused).toHaveBeenLastCalledWith(false);

    // Once resumed without a painted frame, the no-frame timeout arms again.
    await act(() => vi.advanceTimersByTime(10_000));
    expect(onNoFrames).toHaveBeenCalledOnce();
  });

  it("releases held mouse buttons and keys before pausing when document becomes hidden", async () => {
    setup();
    let hidden = false;
    using _hidden = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    canvas.width = 400;
    canvas.height = 300;
    // Synthetic pointers have no active pointer id to capture.
    canvas.setPointerCapture = () => undefined;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      mocks.painted?.();
      handlers.onViewport({ width: 400, height: 300 });
    });

    const rect = canvas.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const dragX = startX + 20;
    const dragY = startY + 10;

    let sentAtPause: PreviewStreamInput[] = [];
    mocks.setPaused.mockImplementation((paused) => {
      if (paused) sentAtPause = [...mocks.sent];
    });

    canvas.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: startX,
        clientY: startY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    canvas.dispatchEvent(
      new PointerEvent("pointermove", {
        buttons: 1,
        clientX: dragX,
        clientY: dragY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Shift",
        code: "ShiftLeft",
        keyCode: 16,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    const downEvent = mocks.sent.find(
      (entry): entry is Extract<PreviewStreamInput, { type: "mouse" }> =>
        entry.type === "mouse" && entry.action === "down",
    );
    expect(downEvent).toMatchObject({ type: "mouse", action: "down", button: "left", buttons: 1 });

    hidden = true;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(mocks.setPaused).toHaveBeenLastCalledWith(true);
    expect(mocks.sent).toEqual(sentAtPause);
    const moveIndex = sentAtPause.findIndex(
      (entry) => entry.type === "mouse" && entry.action === "move",
    );
    const moveBeforePause = sentAtPause[moveIndex] as
      | Extract<PreviewStreamInput, { type: "mouse" }>
      | undefined;
    expect(moveBeforePause).toBeDefined();
    expect(moveBeforePause?.x).not.toBe(downEvent?.x);
    const mouseUpIndex = sentAtPause.findIndex(
      (entry) =>
        entry.type === "mouse" &&
        entry.action === "up" &&
        entry.x === moveBeforePause?.x &&
        entry.y === moveBeforePause?.y &&
        entry.button === "left" &&
        entry.buttons === 0 &&
        entry.clickCount === 1 &&
        entry.modifiers === 0,
    );
    expect(mouseUpIndex).toBeGreaterThan(moveIndex);
    expect(sentAtPause.filter((entry) => entry.type === "key" && entry.action === "up")).toEqual([
      {
        type: "key",
        action: "up",
        key: "Shift",
        code: "ShiftLeft",
        keyCode: 16,
        modifiers: 0,
      },
    ]);

    // Returning and releasing the physical button after hiding must not emit a duplicate mouse-up.
    mocks.sent.length = 0;
    hidden = false;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    canvas.dispatchEvent(
      new PointerEvent("pointerup", {
        button: 0,
        buttons: 0,
        clientX: dragX,
        clientY: dragY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    expect(mocks.sent).toEqual([]);

    // Chorded presses release every held button before pausing.
    sentAtPause = [];
    canvas.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: startX,
        clientY: startY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    canvas.dispatchEvent(
      new PointerEvent("pointermove", {
        buttons: 3,
        clientX: dragX,
        clientY: dragY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    hidden = true;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.sent).toEqual(sentAtPause);
    expect(sentAtPause.filter((entry) => entry.type === "mouse" && entry.action === "up")).toEqual([
      {
        type: "mouse",
        action: "up",
        x: moveBeforePause!.x,
        y: moveBeforePause!.y,
        button: "left",
        buttons: 2,
        clickCount: 1,
        modifiers: 0,
      },
      {
        type: "mouse",
        action: "up",
        x: moveBeforePause!.x,
        y: moveBeforePause!.y,
        button: "right",
        buttons: 0,
        clickCount: 1,
        modifiers: 0,
      },
    ]);
  });

  it("retains dialog drafts across reconnects only when the dialog instance ID matches", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;

    const authDialog = {
      dialogId: "dialog-auth-1",
      type: "auth",
      message: "Sign in to preview",
      defaultValue: "",
      authChallengeId: "auth-1",
    };
    const emitControl = async (dialog: PreviewStreamControl["dialog"]) => {
      const handlers = mocks.createClient.mock.calls.at(-1)![1];
      await act(() =>
        handlers.onControl?.({ canOperate: true, controller: "you", generation: 1, dialog }),
      );
    };
    const reconnect = async () => {
      const handlers = mocks.createClient.mock.calls.at(-1)![1];
      await act(() => handlers.onConnectedChange(false));
      await act(() => handlers.onConnectedChange(true));
    };

    await emitControl(authDialog);
    await userEvent.fill(screen.getByRole("textbox", { name: "Username" }), "alice");
    await userEvent.fill(screen.getByLabelText("Password"), "s3cr3t");

    // Reconnecting while the same auth challenge is still open keeps the draft.
    await reconnect();
    await emitControl(authDialog);
    await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("alice");
    await expect.element(screen.getByLabelText("Password")).toHaveValue("s3cr3t");

    // A different auth challenge resets both username and password.
    await emitControl({ ...authDialog, dialogId: "dialog-auth-2", authChallengeId: "auth-2" });
    await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("");
    await expect.element(screen.getByLabelText("Password")).toHaveValue("");

    // JS prompt drafts survive reconnects only for the same dialogId.
    const promptDialog = {
      dialogId: "dialog-prompt-1",
      type: "prompt",
      message: "Enter token",
      defaultValue: "initial",
    };
    await emitControl(promptDialog);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("initial");
    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "draft-token");

    await reconnect();
    await emitControl(promptDialog);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("draft-token");

    // A second prompt with identical message/defaultValue but a new dialogId must NOT inherit the old draft.
    await reconnect();
    await emitControl({ ...promptDialog, dialogId: "dialog-prompt-2" });
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("initial");

    // A prompt without a dialog instance ID never inherits an earlier draft across reconnects,
    // but keeps its draft when control state re-emits on the same connection for an older server.
    const legacyPrompt = { type: "prompt", message: "Enter token", defaultValue: "initial" };
    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "draft-two");
    await reconnect();
    await emitControl(legacyPrompt);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("initial");

    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "legacy-draft");
    await emitControl(legacyPrompt);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("legacy-draft");

    await emitControl({ type: "prompt", message: "Enter backup code", defaultValue: "other" });
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("other");

    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "other-draft");
    await reconnect();
    await emitControl({ type: "prompt", message: "Enter backup code", defaultValue: "other" });
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("other");
  });
});

async function growPanel(screen: Awaited<ReturnType<typeof renderSurface>>["screen"]) {
  // Created after the surface's observer, so it is told of the new size after the surface.
  let observed = 0;
  const observer = new ResizeObserver(() => observed++);
  observer.observe(screen.container.querySelector("canvas")!.parentElement!);
  await vi.waitFor(() => expect(observed).toBe(1));
  screen.container.style.width = "800px";
  screen.container.style.height = "600px";
  await vi.waitFor(() => expect(observed).toBe(2));
  observer.disconnect();
  await act(() => vi.advanceTimersByTime(1_000));
}

describe("ServerBrowserSurface frame cap", () => {
  it("keeps its stream connection, and the control it holds, when the panel grows", async () => {
    setup();
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.createClient).toHaveBeenCalledOnce();

    await growPanel(screen);

    expect(mocks.stopClient).not.toHaveBeenCalled();
    expect(mocks.createClient).toHaveBeenCalledOnce();
    expect(mocks.setFrameCap).toHaveBeenCalledOnce();
  });

  it("reconnects with the larger cap when the server cannot change it in place", async () => {
    setup();
    mocks.setFrameCap.mockReturnValue(false);
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.createClient).toHaveBeenCalledOnce();

    await growPanel(screen);

    expect(mocks.stopClient).toHaveBeenCalledOnce();
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
    const [[first], [second]] = mocks.createClient.mock.calls as unknown as [
      [{ maxWidth: number; maxHeight: number }],
      [{ maxWidth: number; maxHeight: number }],
    ];
    expect(second.maxWidth).toBeGreaterThan(first.maxWidth);
    expect(second.maxHeight).toBeGreaterThan(first.maxHeight);
  });
});

describe("ServerBrowserSurface taking control", () => {
  const actions = () =>
    mocks.sent
      .filter((input) => input.type !== "resize")
      .map((input) => (input.type === "mouse" ? input.action : input.type));
  const watch = async (
    controller: PreviewStreamControl["controller"],
    wider = 0,
    privateSignIn = false,
  ) => {
    setup();
    const surface = await renderSurface(controller, true, privateSignIn);
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    // The control bar has just changed the panel's size; wait until that is measured.
    const panel = surface.canvas.parentElement!.getBoundingClientRect();
    const size = { width: Math.round(panel.width), height: Math.round(panel.height) };
    await vi.waitFor(() => expect(mocks.sent.at(-1)).toEqual({ type: "resize", ...size }));
    await act(() => {
      surface.canvas.width = size.width + wider;
      surface.canvas.height = size.height;
      handlers.onViewport({ ...size, width: size.width + wider } as never);
      mocks.painted?.();
    });
    const control = (next: PreviewStreamControl["controller"]) =>
      act(() =>
        handlers.onControl?.({ canOperate: true, controller: next, generation: 2, dialog: null }),
      );
    return { ...surface, control };
  };

  it("releases a held press and key before invalidating the legacy mapping", async () => {
    const { screen, canvas, input } = await watch("you");
    await using _cleanup = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    const rect = canvas.getBoundingClientRect();
    await act(() => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerType: "mouse",
          pointerId: 1,
          button: 0,
          buttons: 1,
          clientX: rect.left + 20,
          clientY: rect.top + 20,
        }),
      );
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a", code: "KeyA" }));
      handlers.onViewport({ width: 503, height: 659, inputPending: true });
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "b", code: "KeyB" }));
    });
    expect(
      mocks.sent.filter((message) => message.type === "mouse").map((message) => message.action),
    ).toContain("up");
    expect(keys().map((message) => [message.key, message.action])).toEqual([
      ["a", "down"],
      ["a", "up"],
    ]);
  });

  it("requires another paint and confirmation after a same-size viewport change", async () => {
    const { screen, canvas, input } = await watch("you");
    await using _cleanup = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    const viewport = { width: canvas.width, height: canvas.height, viewportId: 2 };
    const key = () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "b", code: "KeyB" }));
    mocks.sent.length = 0;
    await act(() => {
      input.focus();
      handlers.onViewport({ ...viewport, inputPending: true });
      key();
      mocks.painted?.();
      key();
    });
    expect(keys()).toHaveLength(0);
    expect(input.ownerDocument.activeElement).toBe(input);
    await act(() => {
      handlers.onViewport({ ...viewport, inputPending: false });
      key();
      handlers.onViewport({ ...viewport, viewportId: 3, inputPending: true });
      key();
    });
    expect(keys().map((event) => event.action)).toEqual(["down"]);
  });

  it("shows when clicks must wait for the resized page", async () => {
    const { screen, canvas } = await watch("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    const viewport = { width: 540, height: 720 };
    await act(() => handlers.onViewport({ ...viewport, inputPending: true } as never));
    await expect.element(screen.getByText(/Wait for the new frame/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect stream" }).query()).not.toBeNull();
    await act(() => handlers.onViewport({ ...viewport, inputPending: false } as never));
    // A transport acknowledgement arrives before bitmap decoding completes.
    await userEvent.click(canvas);
    expect(actions()).toEqual([]);
    await act(() => {
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      mocks.painted?.();
    });
    await expect.element(screen.getByText(/Wait for the new frame/)).not.toBeInTheDocument();
  });

  it("remeasures the frame cap on reconnect and blocks a stale bitmap", async () => {
    const { screen, canvas, ref } = await watch("you");
    await using _cleanup = screen;
    canvas.parentElement!.style.width = "503px";
    canvas.parentElement!.style.height = "659px";
    const rect = canvas.parentElement!.getBoundingClientRect();
    await act(() => ref.current!.reconnect());
    const [cap, handlers] = mocks.createClient.mock.calls.at(-1)!;
    expect(cap).toMatchObject({
      maxWidth: Math.round(rect.width * devicePixelRatio),
      maxHeight: Math.round(rect.height * devicePixelRatio),
    });
    await act(() => {
      handlers.onConnectedChange(true);
      handlers.onControl?.({ controller: "you", canOperate: true, dialog: null, generation: 1 });
      handlers.onViewport({ width: 503, height: 659 });
      canvas.width = 477;
      canvas.height = 659;
      mocks.painted?.();
    });
    mocks.sent.length = 0;
    await userEvent.click(canvas);
    expect(actions()).toEqual([]);
    await act(() => {
      canvas.width = 503;
      mocks.painted?.();
    });
    await userEvent.click(canvas);
    expect(actions()).toContain("down");
  });

  it("does not take control while a person only looks", async () => {
    const { screen, canvas } = await watch("agent");
    await using _screen = screen;
    await userEvent.hover(canvas);
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
    expect(actions()).toEqual([]);
  });

  it("a press takes over an agent's tab without clicking its page", async () => {
    const { screen, canvas, input, control } = await watch("agent");
    await using _screen = screen;
    await userEvent.click(canvas);
    expect(actions()).toEqual(["takeControl"]);
    await control("you");
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    expect(actions()).toEqual(["takeControl"]);
    await userEvent.click(canvas);
    expect(actions()).toEqual(expect.arrayContaining(["down", "up"]));
  });

  it("a press in a tab no agent owns takes control and then clicks the page once", async () => {
    const { screen, canvas, control } = await watch("unclaimed");
    await using _screen = screen;
    await userEvent.click(canvas);
    expect(actions()).toEqual(["takeControl"]);
    await control("you");
    expect(actions()).toEqual(["takeControl", "move", "down", "up"]);
  });

  it("captures the pointer while control changes so the canvas receives its release", async () => {
    const { screen, canvas, control } = await watch("unclaimed");
    await using _screen = screen;
    using capture = vi.spyOn(canvas, "setPointerCapture");
    await userEvent.click(canvas);
    await control("you");
    expect(capture).toHaveBeenCalledOnce();
    expect(actions()).toEqual(["takeControl", "move", "down", "up"]);
  });

  it("a press that will resize the page only takes control", async () => {
    const { screen, canvas, control } = await watch("unclaimed", 200);
    await using _screen = screen;
    await userEvent.click(canvas);
    await control("you");
    expect(actions()).not.toContain("down");
  });

  it("a press never takes a tab from another viewer", async () => {
    const { screen, canvas } = await watch("another-viewer");
    await using _screen = screen;
    await userEvent.click(canvas);
    expect(actions()).toEqual([]);
  });

  /** A chat box that has focus, as when a person was just writing to the agent. */
  const focusChatBox = () => {
    const chatBox = document.createElement("textarea");
    document.body.append(chatBox);
    chatBox.focus();
    return Object.assign(chatBox, { [Symbol.dispose]: () => chatBox.remove() });
  };
  const typed = () =>
    keys().flatMap((input) => (input.type === "key" && input.action === "down" ? input.key : []));

  it("a press in a private tab takes typing from the chat box and sends it after the click", async () => {
    const { screen, canvas, input, control } = await watch("unclaimed", 0, true);
    await using _screen = screen;
    using chatBox = focusChatBox();
    await userEvent.click(canvas);
    await userEvent.keyboard("ab");
    expect(chatBox.value).toBe("");
    expect(actions()).toEqual(["takeControl"]);
    await control("you");
    await userEvent.keyboard("c");
    expect(document.activeElement).toBe(input);
    expect(actions().slice(0, 4)).toEqual(["takeControl", "move", "down", "up"]);
    expect(typed()).toEqual(["a", "b", "c"]);
  });

  it("a press in a private tab leaves a person who goes back to the chat box there", async () => {
    const { screen, canvas, control } = await watch("unclaimed", 0, true);
    await using _screen = screen;
    using chatBox = focusChatBox();
    await userEvent.click(canvas);
    await userEvent.click(chatBox);
    await control("you");
    await userEvent.keyboard("hi");
    expect(chatBox.value).toBe("hi");
    expect(typed()).toEqual([]);
  });

  it("a press in a private tab that cannot take control still leaves the chat box", async () => {
    const { screen, canvas } = await watch("another-viewer", 0, true);
    await using _screen = screen;
    using chatBox = focusChatBox();
    await userEvent.click(canvas);
    await userEvent.keyboard("ab");
    expect(chatBox.value).toBe("");
    expect(actions()).toEqual([]);
  });

  it("a press in a tab that is not private leaves focus alone until control arrives", async () => {
    const { screen, canvas, input, control } = await watch("unclaimed");
    await using _screen = screen;
    using chatBox = focusChatBox();
    await userEvent.click(canvas);
    expect(document.activeElement).toBe(chatBox);
    await control("you");
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
  });
});
