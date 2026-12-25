import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createDeviceStreamClient } from "../../device/stream.ts";
import { createSimulatorPaste } from "./simulatorPaste.ts";

const INPUT_ADMITTED = 0x83;
const PASTE_DONE = 0x92;

const decode = (payload: Uint8Array) => ({
  tag: payload[0],
  ...(JSON.parse(new TextDecoder().decode(payload.subarray(1))) as Record<string, unknown>),
});

function setup(target: { platform?: "ios" | "android"; serveSimOnly?: boolean } = {}) {
  const sockets: Socket[] = [];
  const urls: string[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    constructor(url: string) {
      urls.push(url);
      sockets.push(this);
    }
    receive(tag: number, body?: unknown) {
      const json = new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body));
      this.onmessage?.({ data: Uint8Array.of(tag, ...json).buffer });
    }
    sent() {
      return this.send.mock.calls.map(([payload]) => decode(payload as Uint8Array));
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  if (target.platform === "android") {
    // Android opens its socket only where it can decode video.
    vi.stubGlobal("VideoDecoder", vi.fn());
    vi.stubGlobal("EncodedVideoChunk", vi.fn());
  }
  const fetch = vi.fn(async (_url: string) => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const client = createDeviceStreamClient(
    {
      platform: target.platform ?? "ios",
      deviceId: "phone",
      access: { httpBase: "https://test", wsBase: "wss://test", credentials: false, query: {} },
      ...(target.serveSimOnly ? { serveSimOnly: true } : {}),
    },
    { present: () => true },
    {
      onStatus() {},
      onScreen() {},
      onUnauthorized() {},
      onMjpegFallback() {},
      onInputConnected() {},
    },
  );
  return { client, sockets, urls, fetch };
}

async function connected() {
  const run = setup();
  run.client.start();
  await vi.advanceTimersByTimeAsync(0);
  const socket = run.sockets[0]!;
  socket.receive(INPUT_ADMITTED);
  return { ...run, socket };
}

const key = (code: string) => ({ code, key: code }) as KeyboardEvent;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("pastes into an iOS simulator over its input socket, in order with typing", async () => {
  const { client, socket, urls, fetch } = await connected();
  client.sendTouch("begin", 0.1, 0.1);
  client.sendTouch("move", 0.2, 0.2);
  client.sendTouch("move", 0.3, 0.3);
  client.sendKey(key("KeyA"), "down");
  const pasted = client.sendText("héllo\n🙂");
  client.sendKey(key("KeyB"), "down");
  expect(socket.sent()).toEqual([
    { tag: 0x03, type: "begin", x: 0.1, y: 0.1 },
    { tag: 0x03, type: "move", x: 0.2, y: 0.2 },
    { tag: 0x03, type: "move", x: 0.3, y: 0.3 },
    { tag: 0x06, type: "down", usage: 0x04 },
    { tag: 0x12, requestId: 1, text: "héllo\n🙂" },
    { tag: 0x06, type: "down", usage: 0x05 },
  ]);
  socket.receive(PASTE_DONE, { requestId: 1, ok: true });
  expect(await pasted).toBeNull();
  // The text travels only in the socket message, never in a URL.
  expect([...urls, ...fetch.mock.calls.map(([url]) => url)].join()).not.toMatch(/h%C3%A9llo|héllo/);
  client.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("matches each answer to its own paste", async () => {
  const { client, socket } = await connected();
  const first = client.sendText("first");
  const second = client.sendText("second");
  socket.receive(PASTE_DONE, { requestId: 2, ok: true });
  socket.receive(PASTE_DONE, { requestId: 9, ok: true });
  socket.receive(PASTE_DONE, { requestId: 1, ok: false, error: "Simulator clipboard is busy." });
  expect(await first).toBe("rejected");
  expect(await second).toBeNull();
  client.stop();
});

it("says when the simulator never answers, and ignores a late answer", async () => {
  const paste = createSimulatorPaste({ encode: () => new Uint8Array(1), send: () => true });
  const pasted = paste.send("slow");
  await vi.advanceTimersByTimeAsync(35_000);
  expect(await pasted).toBe("unanswered");
  paste.receive({ requestId: 1, ok: true });
  expect(vi.getTimerCount()).toBe(0);
});

it("reports a paste the connection lost, and does not repeat it on the next socket", async () => {
  const { client, sockets, socket } = await connected();
  const pasted = client.sendText("lost");
  socket.onclose?.({ code: 1006, reason: "" });
  expect(await pasted).toBe("disconnected");
  expect(await client.sendText("still away")).toBe("disconnected");
  await vi.advanceTimersByTimeAsync(1_000);
  sockets[1]!.receive(INPUT_ADMITTED);
  expect(sockets[1]!.send).not.toHaveBeenCalled();
  const stopped = client.sendText("closing");
  client.stop();
  expect(await stopped).toBe("disconnected");
  expect(vi.getTimerCount()).toBe(0);
});

it("sends nothing before the hub admits input, as for a session that may only watch", async () => {
  const run = setup();
  run.client.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(await run.client.sendText("early")).toBe("disconnected");
  expect(run.sockets[0]!.send).not.toHaveBeenCalled();
  run.client.stop();
});

it("bounds the encoded message, which quotes and control characters make longer", async () => {
  const { client, socket } = await connected();
  expect(await client.sendText("é".repeat(256 * 1024))).toBe("too-long");
  expect(await client.sendText('"'.repeat(256 * 1024))).toBe("too-long");
  expect(socket.send).not.toHaveBeenCalled();
  void client.sendText("a".repeat(500_000));
  expect((socket.send.mock.calls[0]![0] as Uint8Array).byteLength).toBeLessThanOrEqual(512 * 1024);
  client.stop();
});

it("does not send a paste to a host that serves only serve-sim's older input", async () => {
  const run = setup({ serveSimOnly: true });
  expect(await run.client.sendText("text")).toBe("unsupported");
});

it("still sends Android text as typed input", async () => {
  const { client, sockets } = setup({ platform: "android" });
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(await client.sendText("text")).toBeNull();
  expect(sockets[0]!.send.mock.calls).toEqual([['{"type":"text","text":"text"}']]);
  client.stop();
});

it("reports when an Android paste cannot be sent", async () => {
  const { client, sockets } = setup({ platform: "android" });
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  const socket = sockets[0]!;
  try {
    expect(await client.sendText("🙂".repeat(75 * 64 + 1))).toBe("too-long");
    expect(socket.send).not.toHaveBeenCalled();
    socket.send.mockImplementationOnce(() => {
      socket.readyState = 3;
    });
    expect(await client.sendText("🙂".repeat(76))).toBe("disconnected");
    expect(socket.send).toHaveBeenCalledOnce();
    expect(await client.sendText("text")).toBe("disconnected");
  } finally {
    client.stop();
  }
});
