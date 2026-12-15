// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary Unix control socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DESKTOP_JARVIS_STATUS_CHANNELS,
  resolveJarvisPillState,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeDesktopJarvisStatusService } from "./DesktopJarvisStatusService.ts";
import {
  OFFLINE_JARVIS_STATUS,
  UNSUPPORTED_JARVIS_STATUS,
  parseJarvisStatusFrame,
  probeJarvisControlSocket,
  resolveJarvisSocketPath,
} from "./jarvisSocketClient.ts";
import { createJarvisStatusBridge } from "./preloadBridge.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jc-jarvis-"));
  tempDirs.push(dir);
  return dir;
}

async function startMockJarvisServer(
  socketPath: string,
  responder: (request: Record<string, unknown>) => string,
): Promise<NodeNet.Server> {
  const server = NodeNet.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      socket.end(responder(parsed));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return server;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

describe("jarvisSocketClient", () => {
  it("resolves env override, jarvis.json state_directory, and default path", async () => {
    const home = await makeTempDir();
    expect(
      await resolveJarvisSocketPath({
        homeDir: home,
        env: { VOICE_PILOT_JARVIS_DIRECTORY: "/tmp/custom-jarvis" },
      }),
    ).toBe("/tmp/custom-jarvis/runtime/control.sock");

    expect(await resolveJarvisSocketPath({ homeDir: home, env: {} })).toBe(
      NodePath.join(
        home,
        ".local",
        "share",
        "voice-control-plane",
        "jarvis",
        "runtime",
        "control.sock",
      ),
    );

    const configDir = NodePath.join(home, ".config", "voice-control-plane");
    await NodeFSP.mkdir(configDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(configDir, "jarvis.json"),
      JSON.stringify({ state_directory: "/tmp/configured-jarvis" }),
      "utf8",
    );
    expect(await resolveJarvisSocketPath({ homeDir: home, env: {} })).toBe(
      "/tmp/configured-jarvis/runtime/control.sock",
    );
  });

  it("probes a live Jarvis Unix control socket and parses capture states", async () => {
    const dir = await makeTempDir();
    const socketPath = NodePath.join(dir, "control.sock");

    expect(await probeJarvisControlSocket({ socketPath })).toEqual(OFFLINE_JARVIS_STATUS);

    let captureState = "ready";
    const receivedCommands: string[] = [];
    const server = await startMockJarvisServer(socketPath, (request) => {
      receivedCommands.push(String(request.command));
      return JSON.stringify({ ok: true, capture_state: captureState }) + "\n";
    });
    try {
      const ready = await probeJarvisControlSocket({ socketPath });
      expect(ready).toEqual({ availability: "connected", captureState: "ready" });
      expect(resolveJarvisPillState(ready)).toBe("ready");

      captureState = "recording";
      const recording = await probeJarvisControlSocket({ socketPath });
      expect(recording).toEqual({ availability: "connected", captureState: "recording" });
      expect(resolveJarvisPillState(recording)).toBe("recording");

      captureState = "busy";
      const busy = await probeJarvisControlSocket({ socketPath });
      expect(busy).toEqual({ availability: "connected", captureState: "busy" });
      expect(resolveJarvisPillState(busy)).toBe("ready");

      captureState = "muted";
      const muted = await probeJarvisControlSocket({ socketPath });
      expect(muted).toEqual({ availability: "connected", captureState: "muted" });
      expect(resolveJarvisPillState(muted)).toBe("off");

      expect(receivedCommands).toEqual(["status", "status", "status", "status"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("treats malformed or non-ok frames as offline", () => {
    expect(parseJarvisStatusFrame("not-json")).toEqual(OFFLINE_JARVIS_STATUS);
    expect(parseJarvisStatusFrame(JSON.stringify({ ok: false, capture_state: "ready" }))).toEqual(
      OFFLINE_JARVIS_STATUS,
    );
    expect(parseJarvisStatusFrame(JSON.stringify({ ok: true, capture_state: "unknown" }))).toEqual(
      OFFLINE_JARVIS_STATUS,
    );
  });
});

describe("DesktopJarvisStatusService", () => {
  effectIt.effect("broadcasts only on state transitions and reports unsupported on win32", () =>
    Effect.gen(function* () {
      const unsupported = yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* makeDesktopJarvisStatusService({
            platform: "win32",
            homeDir: "/tmp",
          });
          return yield* service.getStatus;
        }),
      );
      expect(unsupported).toEqual(UNSUPPORTED_JARVIS_STATUS);

      const sequence: JarvisStatusSnapshot[] = [
        { availability: "connected", captureState: "ready" },
        { availability: "connected", captureState: "ready" },
        { availability: "connected", captureState: "recording" },
        { availability: "connected", captureState: "ready" },
        OFFLINE_JARVIS_STATUS,
      ];
      let index = 0;
      const broadcasts: JarvisStatusSnapshot[] = [];

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* makeDesktopJarvisStatusService({
            platform: "darwin",
            homeDir: "/tmp",
            connectedPollIntervalMs: 0,
            offlinePollIntervalMs: 0,
            probe: async () => sequence[Math.min(index++, sequence.length - 1)]!,
            onBroadcast: (status) => broadcasts.push(status),
          });
          expect(yield* service.getStatus).toEqual({
            availability: "connected",
            captureState: "ready",
          });
          expect(yield* service.pollNow).toEqual({
            availability: "connected",
            captureState: "ready",
          });
          expect(yield* service.pollNow).toEqual({
            availability: "connected",
            captureState: "recording",
          });
          expect(yield* service.pollNow).toEqual({
            availability: "connected",
            captureState: "ready",
          });
          expect(yield* service.pollNow).toEqual(OFFLINE_JARVIS_STATUS);
        }),
      );

      expect(broadcasts).toEqual([
        { availability: "connected", captureState: "ready" },
        { availability: "connected", captureState: "recording" },
        { availability: "connected", captureState: "ready" },
        OFFLINE_JARVIS_STATUS,
      ]);
    }),
  );
});

describe("createJarvisStatusBridge", () => {
  it("validates incoming status snapshots and removes listeners on unsubscribe", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const ipc = {
      invoke: vi.fn(async () => ({ availability: "connected", captureState: "ready" })),
      on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        handlers.set(channel, listener);
      }),
      removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        if (handlers.get(channel) === listener) handlers.delete(channel);
      }),
    };

    const bridge = createJarvisStatusBridge(ipc as never);
    expect(await bridge.getStatus()).toEqual({ availability: "connected", captureState: "ready" });
    expect(ipc.invoke).toHaveBeenCalledWith(DESKTOP_JARVIS_STATUS_CHANNELS.getStatus);

    const seen: JarvisStatusSnapshot[] = [];
    const unsubscribe = bridge.onStatusChanged((status) => seen.push(status));
    const listener = handlers.get(DESKTOP_JARVIS_STATUS_CHANNELS.statusChanged);
    expect(listener).toBeTypeOf("function");

    listener?.({}, { availability: "connected", captureState: "recording" });
    listener?.({}, { availability: "bogus", captureState: "recording" });
    listener?.({}, { availability: "connected", captureState: "not-a-state" });
    listener?.({}, { availability: "offline", captureState: null });

    expect(seen).toEqual([
      { availability: "connected", captureState: "recording" },
      { availability: "offline", captureState: null },
    ]);

    unsubscribe();
    expect(handlers.size).toBe(0);
  });
});
