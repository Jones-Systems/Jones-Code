import { expect, it, vi } from "vite-plus/test";
import { createPreviewStreamClient } from "../../preview/serverBrowserStream.ts";

class Socket extends EventTarget {
  static readonly OPEN = 1;
  static current: Socket;
  readyState = 1;
  sent: unknown[] = [];
  constructor() {
    super();
    Socket.current = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  control(fields: object) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "control",
          canOperate: true,
          controller: "you",
          generation: 1,
          dialog: null,
          ...fields,
        }),
      }),
    );
  }
}

it("orders interactive input, keeps the legacy controller gate and ignores malformed extensions", () => {
  vi.stubGlobal("WebSocket", Socket);
  const onControl = vi.fn();
  try {
    const client = createPreviewStreamClient(
      {
        access: { httpBase: "http://host", wsBase: "ws://host", query: {}, credentials: true },
        threadId: "thread",
        tabId: "tab",
        maxWidth: 800,
        maxHeight: 600,
      },
      {
        onControl,
        onFrame: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    const socket = Socket.current;
    socket.control({
      phase: "invalid",
      handoffOutcome: 42,
      holdRemainingMs: -1,
      droppedInputs: 1.2,
      lastInputSeq: "late",
    });
    expect(onControl).toHaveBeenLastCalledWith({
      controller: "you",
      canOperate: true,
      generation: 1,
      dialog: null,
    });
    socket.control({ controller: "unknown" });
    expect(onControl).toHaveBeenCalledOnce();
    const details = {
      phase: "idle",
      handoffOutcome: "settled",
      lastInputSeq: 12,
      droppedInputs: 2,
      holdRemainingMs: 0,
    };
    socket.control(details);
    expect(onControl).toHaveBeenLastCalledWith(expect.objectContaining(details));
    client.send({ type: "text", text: "hello" });
    client.send({ type: "reload" });
    client.send({ type: "releaseControl" });
    socket.control({ phase: "releasing-input" });
    expect(client.send({ type: "text", text: "too late" })).toBe(false);
    expect(client.send({ type: "cancelRelease" })).toBe(true);
    socket.control({ phase: "idle" });
    expect(client.send({ type: "endPrivateSignIn" })).toBe(true);
    expect(socket.sent).toEqual([
      { type: "text", text: "hello", seq: 13 },
      { type: "reload", seq: 14 },
      { type: "releaseControl", seq: 15 },
      { type: "cancelRelease" },
      { type: "endPrivateSignIn" },
    ]);
    socket.control({ controller: "another-viewer" });
    expect(client.send({ type: "cancelRelease" })).toBe(false);
    expect(client.send({ type: "endPrivateSignIn" })).toBe(false);
    client.stop();
  } finally {
    vi.unstubAllGlobals();
  }
});
