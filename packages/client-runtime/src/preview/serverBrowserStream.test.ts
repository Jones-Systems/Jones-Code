import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE } from "@t3tools/contracts/preview";

import {
  createPreviewStreamClient,
  type PreviewStreamControl,
  type PreviewFrameTicket,
} from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.current = this;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  control(value: PreviewStreamControl) {
    this.message(JSON.stringify({ type: "control", ...value }));
  }
}

const target = {
  access: {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    query: {},
    credentials: true,
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};

describe("preview stream control", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());
  const connect = () => {
    const onFrame = vi.fn();
    const onControl = vi.fn();
    const onViewport = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame,
      onControl,
      onViewport,
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    return { client, socket: FakeSocket.current, onFrame, onControl, onViewport };
  };
  it("keeps resize feedback when provided and accepts legacy viewports", () => {
    const { client, socket, onViewport } = connect();
    for (const status of [{}, { inputPending: true }, { inputPending: false }]) {
      const viewport = { width: 800, height: 600, ...status };
      socket.message(JSON.stringify({ type: "viewport", ...viewport }));
      expect(onViewport).toHaveBeenLastCalledWith(viewport);
    }
    client.stop();
  });

  const agent: PreviewStreamControl = {
    canOperate: true,
    controller: "agent",
    generation: 1,
    dialog: null,
  };

  it("orders interactive input, keeps the legacy controller gate and ignores malformed extensions", () => {
    const { client, socket, onControl } = connect();
    const you = { ...agent, controller: "you" } as const;
    const control = (fields: object) =>
      socket.message(JSON.stringify({ type: "control", ...you, ...fields }));
    control({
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
    control({ controller: "unknown" });
    expect(onControl).toHaveBeenCalledOnce();
    const details = {
      phase: "idle",
      handoffOutcome: "settled",
      lastInputSeq: 12,
      droppedInputs: 2,
      privateReleaseFailed: true,
      holdRemainingMs: 0,
    };
    control(details);
    expect(onControl).toHaveBeenLastCalledWith(expect.objectContaining(details));
    client.send({ type: "text", text: "hello" });
    client.send({ type: "reload" });
    client.send({ type: "releaseControl" });
    control({ phase: "releasing-input" });
    expect(client.send({ type: "text", text: "too late" })).toBe(false);
    expect(client.send({ type: "cancelRelease" })).toBe(true);
    control({ phase: "idle" });
    expect(client.send({ type: "endPrivateSignIn" })).toBe(true);
    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      { type: "text", text: "hello", seq: 13 },
      { type: "reload", seq: 14 },
      { type: "releaseControl", seq: 15 },
      { type: "cancelRelease" },
      { type: "endPrivateSignIn" },
    ]);
    control({ controller: "another-viewer" });
    expect(client.send({ type: "cancelRelease" })).toBe(false);
    expect(client.send({ type: "endPrivateSignIn" })).toBe(false);
    client.stop();
  });

  it("starts a new input sequence on reconnect and honors the new socket's counter", () => {
    vi.useFakeTimers();
    const { client, socket } = connect();
    try {
      const you = { ...agent, controller: "you" } as const;
      socket.control({ ...you, lastInputSeq: 40 });
      client.send({ type: "reload" });
      expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
        { type: "reload", seq: 41 },
      ]);
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      const replacement = FakeSocket.current;
      expect(replacement).not.toBe(socket);
      replacement.control(you);
      client.send({ type: "text", text: "after reconnect" });
      replacement.control({ ...you, lastInputSeq: 3 });
      client.send({ type: "releaseControl" });
      expect(replacement.sent.map((message) => JSON.parse(message))).toEqual([
        { type: "text", text: "after reconnect", seq: 1 },
        { type: "releaseControl", seq: 4 },
      ]);
    } finally {
      client.stop();
      vi.useRealTimers();
    }
  });

  it("pauses and resumes frame streaming regardless of control and syncs pause across open/reconnect", () => {
    vi.useFakeTimers();
    try {
      const onFrame = vi.fn();
      const client = createPreviewStreamClient(
        { ...target, paused: true },
        {
          onFrame,
          onControl: vi.fn(),
          onViewport: vi.fn(),
          onConnectedChange: vi.fn(),
          onUnauthorized: vi.fn(),
        },
      );
      const firstSocket = FakeSocket.current;
      expect(new URL(firstSocket.url).searchParams.get("paused")).toBe("true");
      firstSocket.readyState = 0; // CONNECTING
      client.setPaused(false);
      expect(firstSocket.sent).toEqual([]);
      firstSocket.readyState = FakeSocket.OPEN;
      firstSocket.dispatchEvent(new Event("open"));
      expect(firstSocket.sent).toEqual(['{"type":"resume"}']);

      // Read-only / non-controlling viewers can pause and resume their own stream.
      firstSocket.control({ ...agent, canOperate: false });
      client.setPaused(true);
      expect(firstSocket.sent).toEqual(['{"type":"resume"}', '{"type":"pause"}']);

      // In-flight binary frames arriving while paused are acked without painting.
      firstSocket.message(new ArrayBuffer(4));
      expect(onFrame).not.toHaveBeenCalled();
      expect(firstSocket.sent).toEqual(['{"type":"resume"}', '{"type":"pause"}', '{"type":"ack"}']);

      // Reconnecting while paused includes paused=true on the new WebSocket URL.
      firstSocket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      expect(FakeSocket.current).not.toBe(firstSocket);
      expect(new URL(FakeSocket.current.url).searchParams.get("paused")).toBe("true");
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("changes the frame cap in place only on a server that supports it", () => {
    vi.useFakeTimers();
    try {
      const { client, socket } = connect();
      socket.control(agent);
      // An older server never says it supports the message, so the caller must reconnect.
      expect(client.setFrameCap(1200, 900)).toBe(false);
      expect(socket.sent).toEqual([]);

      socket.message(JSON.stringify({ type: "frameCapSupported" }));
      expect(client.setFrameCap(1600, 1200)).toBe(true);
      expect(socket.sent).toEqual(['{"type":"frameCap","maxWidth":1600,"maxHeight":1200}']);
      expect(client.setFrameCap(1600, 1200)).toBe(true);
      expect(socket.sent).toHaveLength(1);

      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      const params = new URL(FakeSocket.current.url).searchParams;
      expect([params.get("maxWidth"), params.get("maxHeight")]).toEqual(["1600", "1200"]);
      // Support is per connection.
      expect(client.setFrameCap(1800, 1300)).toBe(false);
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("paints the latest frame an older server sent while paused on resume, never across reconnects", () => {
    vi.useFakeTimers();
    try {
      const { client, socket, onFrame } = connect();
      const frame = (value: number) => new Uint8Array([value]).buffer;
      const first = frame(1);
      socket.message(first);
      client.setPaused(true);
      // An older server ignores pause and keeps streaming; every frame is still acked.
      socket.message(frame(9));
      const second = frame(2);
      socket.message(second);
      expect(onFrame).toHaveBeenCalledTimes(1);
      expect(socket.sent.filter((sent) => sent === '{"type":"ack"}')).toHaveLength(3);
      client.setPaused(false);
      expect(onFrame).toHaveBeenNthCalledWith(2, second);
      client.setPaused(true);
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);

      client.setPaused(true);
      socket.message(frame(3));
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
      vi.advanceTimersByTime(500);
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);

      client.setPaused(true);
      FakeSocket.current.message(frame(4));
      client.stop();
      client.setPaused(false);
      expect(onFrame).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never aims input at retired pixels and recovers after randomized stream transitions", () => {
    vi.useFakeTimers();
    try {
      let seed = 2186;
      const pick = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed / 2 ** 32) * n);
      };
      const sizes = [
        [768, 1024],
        [540, 720],
        [477, 659],
        [503, 659],
      ] as const;
      for (let run = 0; run < 64; run++) {
        const { client, onFrame } = connect();
        let socket = FakeSocket.current;
        expect(new URL(socket.url).searchParams.get("viewportIds")).toBe("1");
        let viewportId = 0;
        let paused = false;
        let size = 0;
        let painted = 0;
        let unlocked = 0;
        const late: Array<() => void> = [];
        let acknowledge = () => {};
        const announce = (next: number) => {
          size = next;
          const [width, height] = sizes[size]!;
          const page = { type: "viewport", width, height, viewportId: ++viewportId };
          socket.message(JSON.stringify({ ...page, inputPending: true }));
          const source = socket;
          const ack = () => {
            source.message(JSON.stringify({ ...page, inputPending: false }));
            if (
              source === socket &&
              page.viewportId === viewportId &&
              painted === viewportId &&
              !paused
            )
              unlocked = viewportId;
          };
          acknowledge = ack;
          late.push(ack);
          return ack;
        };
        const reconnect = () => {
          if (viewportId) {
            socket.dispatchEvent(Object.assign(new Event("close"), { code: 1012 }));
            vi.advanceTimersByTime(10_000);
            socket = FakeSocket.current;
          }
          socket.control({ ...agent, controller: "you" });
          viewportId = painted = unlocked = 0;
          announce(size);
        };
        const frame = (id = viewportId) => {
          const [width, height] = sizes[size]!;
          const source = socket;
          const before = onFrame.mock.calls.length;
          socket.message(JSON.stringify({ type: "image", viewportId: id, width, height }));
          socket.message(new ArrayBuffer(5));
          if (onFrame.mock.calls.length === before) return;
          const ticket = onFrame.mock.calls.at(-1)![1] as PreviewFrameTicket;
          expect(ticket.current({ width: width + 1, height })).toBe(false);
          const draw = () => {
            const valid = source === socket && id === viewportId && !paused;
            expect(ticket.current({ width, height })).toBe(valid);
            if (valid) {
              ticket.painted();
              painted = id;
            }
          };
          late.push(draw);
          return draw;
        };
        const check = () => {
          const ready = !paused && painted === viewportId && unlocked === viewportId;
          expect(
            client.send({
              type: "mouse",
              action: "down",
              x: 445,
              y: 40,
              buttons: 1,
              button: "left",
              clickCount: 1,
              modifiers: 0,
            }),
          ).toBe(ready);
          if (ready) expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ viewportId, x: 445 });
          expect(client.send({ type: "text", text: "x" })).toBe(ready);
          expect(
            client.send({ type: "key", action: "down", code: "KeyX", key: "x", modifiers: 0 }),
          ).toBe(ready);
        };
        reconnect();
        for (let step = 0; step < 32; step++) {
          switch (pick(9)) {
            case 0:
              announce(pick(sizes.length));
              break;
            case 1:
              announce(size);
              break; // privacy changes keep the same dimensions
            case 2:
              paused = true;
              client.setPaused(true);
              break;
            case 3:
              if (paused) {
                paused = false;
                client.setPaused(false);
                announce(size);
              }
              break;
            case 4:
              reconnect();
              break;
            case 5:
              frame(viewportId - 1);
              break;
            case 6:
              frame();
              break;
            case 7:
              late[pick(late.length)]!();
              break;
            case 8:
              if (!paused) {
                const ack = announce(size);
                frame()?.();
                ack();
              }
              break;
          }
          check();
        }
        // Recover the outstanding target itself. A new resize could mask a stuck one.
        if (paused) {
          paused = false;
          client.setPaused(false);
          announce(size);
        }
        frame()?.();
        acknowledge();
        expect(unlocked).toBe(viewportId);
        check();
        client.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a viewport immutable across late notices and repeats paint on a recovery still", () => {
    const { client, socket, onFrame, onViewport } = connect();
    socket.control({ ...agent, controller: "you" });
    const page = { width: 503, height: 659, viewportId: 2 };
    const notice = (inputPending: boolean, width = page.width) =>
      socket.message(JSON.stringify({ type: "viewport", ...page, inputPending, width }));
    const draw = () => {
      socket.message(JSON.stringify({ type: "image", ...page }));
      socket.message(new ArrayBuffer(10));
      const ticket = onFrame.mock.calls.at(-1)![1] as PreviewFrameTicket;
      expect(ticket.current(page)).toBe(true);
      ticket.painted();
    };
    notice(true);
    draw();
    draw();
    expect(socket.sent.filter((message) => JSON.parse(message).type === "painted")).toHaveLength(2);
    notice(false, 477);
    socket.message(JSON.stringify({ type: "viewport", ...page }));
    expect(client.send({ type: "text", text: "early" })).toBe(false);
    notice(false);
    notice(true);
    expect(onViewport).toHaveBeenLastCalledWith({ ...page, inputPending: false });
    expect(client.send({ type: "text", text: "ready" })).toBe(true);
    client.stop();
  });

  it("discards a paused legacy frame when the next viewport has the same proportions", () => {
    const { client, socket, onFrame } = connect();
    socket.message(JSON.stringify({ type: "viewport", width: 768, height: 1024 }));
    client.setPaused(true);
    socket.message(new ArrayBuffer(8));
    socket.message(
      JSON.stringify({ type: "viewport", width: 540, height: 720, inputPending: true }),
    );
    client.setPaused(false);
    expect(onFrame).not.toHaveBeenCalled();
    socket.control({ ...agent, controller: "you" });
    const key = { type: "key", code: "KeyA", key: "a", modifiers: 0 } as const;
    expect(client.send({ ...key, action: "down" })).toBe(false);
    expect(client.send({ ...key, action: "up" })).toBe(true);
    expect(
      client.send({
        type: "mouse",
        action: "up",
        button: "left",
        buttons: 0,
        x: 1,
        y: 2,
        clickCount: 1,
        modifiers: 0,
      }),
    ).toBe(true);
    client.stop();
  });

  it("keeps read-only frames flowing while refusing takeover and every mutation", () => {
    const { client, socket, onFrame } = connect();
    socket.control({ ...agent, canOperate: false });
    const frame = new ArrayBuffer(3);
    socket.message(frame);
    expect(onFrame).toHaveBeenCalledWith(frame);
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "reload" })).toBe(false);
    expect(socket.sent).toEqual(['{"type":"ack"}']);
    client.stop();
  });

  it("revokes input immediately on release and exposes pending dialog state", () => {
    const { client, socket, onControl } = connect();
    const owned = {
      ...agent,
      controller: "you" as const,
      dialog: { type: "prompt", message: "Name?", defaultValue: "initial" },
    };
    socket.control(owned);
    expect(onControl).toHaveBeenLastCalledWith(owned);
    expect(client.send({ type: "dialog", accept: true, promptText: "answer" })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...agent, generation: 2 });
    expect(client.send({ type: "text", text: "late input" })).toBe(false);
    expect(client.send({ type: "dialog", accept: false })).toBe(false);
    client.stop();
  });
});

describe("preview stream downloads", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("reports why the server's browser cannot start and does not reconnect", () => {
    vi.useFakeTimers();
    try {
      const onUnavailable = vi.fn();
      const onUnauthorized = vi.fn();
      createPreviewStreamClient(target, {
        onFrame: vi.fn(),
        onControl: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized,
        onUnavailable,
      });
      const socket = FakeSocket.current;
      const reason = "T3 is installing its headless browser (unpacking). Try again in a minute.";
      socket.message(JSON.stringify({ type: "unavailable", message: reason }));
      socket.dispatchEvent(
        Object.assign(new Event("close"), {
          code: PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
          reason: "truncated",
        }),
      );
      vi.advanceTimersByTime(10_000);
      expect(onUnavailable).toHaveBeenCalledWith(reason);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(FakeSocket.current).toBe(socket);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a download at a URL carrying the stream's ticket", () => {
    const onDownload = vi.fn();
    createPreviewStreamClient(
      {
        ...target,
        access: { ...target.access, query: { wsTicket: "ticket" }, credentials: false },
      },
      {
        onFrame: vi.fn(),
        onDownload,
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "download", id: "d1", fileName: "a b.csv", sizeBytes: 3 }),
    );
    expect(onDownload).toHaveBeenCalledExactlyOnceWith({
      fileName: "a b.csv",
      sizeBytes: 3,
      url: "http://preview.test/api/preview-stream/download?threadId=thread&tabId=tab&id=d1&wsTicket=ticket",
    });
  });
});
