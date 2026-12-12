import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import { sendPageCommand } from "../preview/GuestInput.ts";

const makeWindow = () => {
  const document = { activeElement: {} as object };
  const composer = {
    tagName: "TEXTAREA",
    isConnected: true,
    focus: vi.fn(() => {
      document.activeElement = composer;
    }),
  };
  document.activeElement = composer;
  const context = NodeVM.createContext({ document });
  const host = {
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async (script: string) => NodeVM.runInContext(script, context)),
  };
  const guest = (id: number) => ({
    view: { tagName: "WEBVIEW", getWebContentsId: () => id },
    contents: { id, focusedFrame: null, hostWebContents: host } as unknown as Electron.WebContents,
  });
  return { document, composer, context, host, guest };
};

describe("Preview pointer focus isolation", () => {
  it.each(["sibling", "first"] as const)(
    "finishes a sibling press while the first is pending and the %s guest has focus",
    async (focused) => {
      const { document, composer, context, guest } = makeWindow();
      const first = guest(7);
      const sibling = guest(8);
      const dispatched = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const press = (contents: Electron.WebContents, sendCommand: () => Promise<void>) =>
        sendPageCommand(
          contents,
          { sendCommand } as unknown as Electron.Debugger,
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: 10, y: 10, button: "left" },
        );

      const pending = press(first.contents, async () => {
        document.activeElement = first.view;
        dispatched.resolve();
        await finish.promise;
      });
      await dispatched.promise;
      const otherField = { tagName: "INPUT" };
      try {
        await press(sibling.contents, async () => {
          document.activeElement = sibling.view;
          if (focused === "first") document.activeElement = first.view;
        });
        expect(document.activeElement).toBe(focused === "first" ? first.view : composer);
        document.activeElement = otherField;
      } finally {
        finish.resolve();
        await pending;
      }
      expect(document.activeElement).toBe(otherField);
      expect(Object.keys(context)).toEqual(["document"]);
    },
  );

  it.each([
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      fail: true,
    },
    { method: "Input.dispatchTouchEvent", press: "touchStart", release: "touchEnd", fail: false },
  ])(
    "queues $release until $press restores host focus (failure: $fail)",
    async ({ method, press, release, fail }) => {
      const { document, composer, context, host, guest } = makeWindow();
      const { contents, view } = guest(7);
      const captured = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      host.executeJavaScript.mockImplementationOnce(async (script) => {
        NodeVM.runInContext(script, context);
        captured.resolve();
        await resume.promise;
      });
      const events: Array<unknown> = [];
      const debuggee = {
        sendCommand: async (_method: string, params: Record<string, unknown>) => {
          events.push(params["type"]);
          if (params["type"] === press) {
            document.activeElement = view;
            if (fail) throw new Error("Press failed");
          } else {
            expect(document.activeElement).toBe(composer);
          }
        },
      } as unknown as Electron.Debugger;
      const send = (type: string) => sendPageCommand(contents, debuggee, method, { type });
      const pressed = send(press);
      await captured.promise;
      const released = send(release);
      resume.resolve();
      await Promise.all([
        fail ? expect(pressed).rejects.toThrow("Press failed") : pressed,
        released,
      ]);
      expect(events).toEqual([press, release]);
      expect(Object.keys(context)).toEqual(["document"]);
    },
  );

  it("leaves a disconnected composer alone when the press completes", async () => {
    const { document, composer, context, guest } = makeWindow();
    const { contents, view } = guest(7);
    const debuggee = {
      sendCommand: async () => {
        document.activeElement = view;
        composer.isConnected = false;
      },
    } as unknown as Electron.Debugger;
    await sendPageCommand(contents, debuggee, "Input.dispatchMouseEvent", { type: "mousePressed" });
    expect(composer.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(view);
    expect(Object.keys(context)).toEqual(["document"]);
  });
});
