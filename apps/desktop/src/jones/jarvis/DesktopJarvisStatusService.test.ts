// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary Unix control socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DESKTOP_JARVIS_STATUS_CHANNELS,
  resolveJarvisPillState,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts/jones/jarvisStatus";
import * as Effect from "effect/Effect";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeDesktopJarvisStatusService } from "./DesktopJarvisStatusService.ts";
import {
  OFFLINE_JARVIS_STATUS,
  UNSUPPORTED_JARVIS_STATUS,
  parseJarvisStatusFrame,
  probeJarvisControlSocket,
  readJarvisControlStatus,
  resolveJarvisSocketPath,
  sendJarvisControlCommand,
} from "./jarvisSocketClient.ts";
import { createJarvisStatusBridge } from "./preloadBridge.ts";

const tempDirs: string[] = [];
const captureId = "c78fef68-7ed0-43e1-95b5-0ef032f86146";
const nextCaptureId = "648c6fec-3e5a-46f4-9021-030822e1dd17";
const lastDelivery = { captureId, code: "transcript_held", retryAllowed: false } as const;
const dispatcherTarget = {
  environmentId: EnvironmentId.make("env-dispatcher-a"),
  threadId: ThreadId.make("thread-dispatcher-a"),
};
const rawDispatcherTarget = {
  environment_id: "env-dispatcher-a",
  thread_id: "thread-dispatcher-a",
};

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

  it("accepts optional capture and delivery fields independently of the old status contract", () => {
    const parse = (fields: Record<string, unknown>) =>
      parseJarvisStatusFrame(JSON.stringify({ ok: true, capture_state: "recording", ...fields }));
    const recording = { availability: "connected", captureState: "recording" };
    const rawDelivery = {
      capture_id: captureId,
      code: "transcript_held",
      retry_allowed: false,
    };
    expect(parse({})).toEqual(recording);
    expect(parse({ active_capture_id: captureId, last_delivery: rawDelivery })).toEqual({
      ...recording,
      activeCaptureId: captureId,
      lastDelivery,
    });
    expect(parse({ active_capture_id: "invalid", last_delivery: rawDelivery })).toEqual({
      ...recording,
      activeCaptureId: null,
      lastDelivery,
    });
    expect(
      parse({ active_capture_id: captureId, last_delivery: { ...rawDelivery, code: "new-code" } }),
    ).toEqual({ ...recording, activeCaptureId: captureId });
    expect(parse({ last_delivery: { ...rawDelivery, retry_allowed: 1 } })).toEqual(recording);
    expect(
      parse({ capture_state: "ready", active_capture_id: captureId, last_delivery: null }),
    ).toEqual({
      availability: "connected",
      captureState: "ready",
      activeCaptureId: null,
      lastDelivery: null,
    });
  });
});

describe("missed report availability", () => {
  it("passes a reported boolean through and omits a missing or malformed one", () => {
    const parse = (fields: Record<string, unknown>) =>
      parseJarvisStatusFrame(JSON.stringify({ ok: true, capture_state: "muted", ...fields }));
    const muted = { availability: "connected", captureState: "muted" };
    expect(parse({ missed_report_available: true })).toEqual({
      ...muted,
      missedReportAvailable: true,
    });
    expect(parse({ missed_report_available: false })).toEqual({
      ...muted,
      missedReportAvailable: false,
    });
    for (const fields of [
      {},
      { missed_report_available: null },
      { missed_report_available: "true" },
      { missed_report_available: 1 },
    ]) {
      expect(parse(fields)).toEqual(muted);
    }
  });
});

describe("Dispatcher delivery target", () => {
  const unknownDelivery = {
    capture_id: captureId,
    code: "dispatch_outcome_unknown",
    retry_allowed: false,
  };
  const heldDelivery = {
    captureId,
    code: "dispatch_outcome_unknown",
    retryAllowed: false,
  } as const;

  it("parses a valid target and omits a missing or malformed one without losing the delivery", () => {
    const parse = (target: unknown) =>
      parseJarvisStatusFrame(
        JSON.stringify({
          ok: true,
          capture_state: "ready",
          last_delivery: { ...unknownDelivery, dispatcher_target: target },
        }),
      );
    const withoutTarget = {
      availability: "connected",
      captureState: "ready",
      lastDelivery: heldDelivery,
    };
    expect(parse(rawDispatcherTarget)).toEqual({
      ...withoutTarget,
      lastDelivery: { ...heldDelivery, dispatcherTarget },
    });
    expect(
      parseJarvisStatusFrame(
        JSON.stringify({ ok: true, capture_state: "ready", last_delivery: unknownDelivery }),
      ),
    ).toEqual(withoutTarget);
    for (const malformed of [
      null,
      "env-dispatcher-a",
      [rawDispatcherTarget],
      { thread_id: "thread-dispatcher-a" },
      { environment_id: "env-dispatcher-a" },
      { ...rawDispatcherTarget, environment_id: "" },
      { ...rawDispatcherTarget, thread_id: "   " },
      { ...rawDispatcherTarget, thread_id: " thread-dispatcher-a" },
      { ...rawDispatcherTarget, environment_id: "env\u0000a" },
      { ...rawDispatcherTarget, thread_id: "thread\na" },
      { ...rawDispatcherTarget, thread_id: "t".repeat(257) },
      { ...rawDispatcherTarget, environment_id: 7 },
    ]) {
      expect(parse(malformed)).toEqual(withoutTarget);
    }
    expect(parse({ ...rawDispatcherTarget, thread_id: "t".repeat(256) })).toMatchObject({
      lastDelivery: { dispatcherTarget: { threadId: "t".repeat(256) } },
    });
  });

  async function startStatusFixture(
    respond: (request: Record<string, unknown>) => Record<string, unknown> | null,
  ) {
    const dir = await makeTempDir();
    const socketPath = NodePath.join(dir, "control.sock");
    const requests: Record<string, unknown>[] = [];
    const server = await startMockJarvisServer(socketPath, (request) => {
      requests.push(request);
      const response = respond(request);
      return response ? JSON.stringify(response) + "\n" : "";
    });
    return {
      socketPath,
      requests,
      get optIns() {
        return requests.map((request) => request.include_delivery_target ?? null);
      },
      async [Symbol.asyncDispose]() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it("opts in to the delivery target on every status request to a current supervisor", async () => {
    await using socket = await startStatusFixture(() => ({
      ok: true,
      capture_state: "ready",
      last_delivery: { ...unknownDelivery, dispatcher_target: rawDispatcherTarget },
    }));
    expect(await probeJarvisControlSocket(socket)).toEqual({
      availability: "connected",
      captureState: "ready",
      lastDelivery: { ...heldDelivery, dispatcherTarget },
    });
    await probeJarvisControlSocket(socket);
    expect(socket.requests).toHaveLength(2);
    for (const request of socket.requests) {
      expect(request).toMatchObject({
        command: "status",
        revision: 0,
        limit: 20,
        capture_id: null,
        diagnostic: false,
        include_delivery_target: true,
      });
    }
  });

  it("falls back to plain status when an older supervisor refuses the opt-in field", async () => {
    let now = 1_000;
    let upgraded = false;
    // An older supervisor's strict decoder drops the connection on an unknown field.
    await using socket = await startStatusFixture((request) =>
      request.include_delivery_target === true && !upgraded
        ? null
        : {
            ok: true,
            capture_state: "ready",
            last_delivery: upgraded
              ? { ...unknownDelivery, dispatcher_target: rawDispatcherTarget }
              : unknownDelivery,
          },
    );
    const options = { socketPath: socket.socketPath, now: () => now };
    const legacy = {
      availability: "connected",
      captureState: "ready",
      lastDelivery: heldDelivery,
    } as const;
    expect(await probeJarvisControlSocket(options)).toEqual(legacy);
    expect(socket.optIns).toEqual([true, null]);
    // Later polls skip the opt-in instead of paying for a refused request each time.
    now += 59_999;
    expect(await probeJarvisControlSocket(options)).toEqual(legacy);
    expect(socket.optIns).toEqual([true, null, null]);
    // After the recheck interval an upgraded supervisor is asked again.
    now += 1;
    upgraded = true;
    expect(await probeJarvisControlSocket(options)).toEqual({
      ...legacy,
      lastDelivery: { ...heldDelivery, dispatcherTarget },
    });
    expect(socket.optIns).toEqual([true, null, null, true]);
  });

  it("retries a non-ok opt-in answer as plain status and stays offline when both fail", async () => {
    await using rejecting = await startStatusFixture((request) =>
      request.include_delivery_target === true
        ? { ok: false }
        : { ok: true, capture_state: "muted" },
    );
    expect(await probeJarvisControlSocket(rejecting)).toEqual({
      availability: "connected",
      captureState: "muted",
    });
    expect(rejecting.optIns).toEqual([true, null]);

    await using silent = await startStatusFixture(() => null);
    expect(await probeJarvisControlSocket(silent)).toEqual(OFFLINE_JARVIS_STATUS);
    expect(await probeJarvisControlSocket(silent)).toEqual(OFFLINE_JARVIS_STATUS);
    // Without a plain success the supervisor is not marked as an older one.
    expect(silent.optIns).toEqual([true, null, true, null]);
  });
});

describe("sendJarvisControlCommand", () => {
  async function startControlFixture(
    respond: (request: Record<string, unknown>) => Record<string, unknown> | null,
  ) {
    const homeDir = await makeTempDir();
    const socketPath = NodePath.join(homeDir, "control.sock");
    const requests: Record<string, unknown>[] = [];
    const server = await startMockJarvisServer(socketPath, (request) => {
      requests.push(request);
      const response = respond(request);
      return response ? JSON.stringify(response) + "\n" : "";
    });
    return {
      homeDir,
      socketPath,
      platform: "darwin",
      requests,
      get commands() {
        return requests.map(({ command, revision }) => [command, revision]);
      },
      async [Symbol.asyncDispose]() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  function status(revision: number, captureState = "ready", extra: Record<string, unknown> = {}) {
    return { ok: true, intent: { revision }, capture_state: captureState, ...extra };
  }

  it("retries pause once after a definite revision rejection", async () => {
    let revision = 7;
    await using socket = await startControlFixture((request) => {
      if (request.command === "status") return status(revision);
      if (revision++ === 7) return { ok: false, control_outcome: "rejected" };
      return status(revision, "muted");
    });
    expect(await sendJarvisControlCommand(socket, { action: "pause" })).toEqual({
      ok: true,
      outcome: "applied",
    });
    expect(socket.commands).toEqual([
      ["status", 0],
      ["mute", 7],
      ["status", 0],
      ["mute", 8],
    ]);
  });

  it("does not resend a pause with an unknown outcome or after a second rejection", async () => {
    await using lost = await startControlFixture((request) =>
      request.command === "status" ? status(7) : null,
    );
    expect(await sendJarvisControlCommand(lost, { action: "pause" })).toEqual({
      ok: false,
      outcome: "unknown",
    });
    expect(lost.commands).toEqual([
      ["status", 0],
      ["mute", 7],
    ]);

    await using rejected = await startControlFixture((request) =>
      request.command === "status" ? status(7) : { ok: false, control_outcome: "rejected" },
    );
    expect(await sendJarvisControlCommand(rejected, { action: "pause" })).toEqual({
      ok: false,
      outcome: "rejected",
    });
    expect(rejected.commands).toEqual([
      ["status", 0],
      ["mute", 7],
      ["status", 0],
      ["mute", 7],
    ]);
  });

  it("recovers a stopped child before resuming with a fresh revision and retries only unmute", async () => {
    let revision = 3;
    await using socket = await startControlFixture((request) => {
      if (request.command === "status") {
        return revision === 3
          ? status(revision, "held", { state: "degraded", child_stopped: true })
          : status(revision, "starting", { state: "starting", child_stopped: false });
      }
      ++revision;
      return revision === 5 ? { ok: false, control_outcome: "rejected" } : status(revision);
    });
    expect(await readJarvisControlStatus(socket)).toMatchObject({
      revision: 3,
      state: "degraded",
      childStopped: true,
      activeCaptureId: null,
    });
    expect(await sendJarvisControlCommand(socket, { action: "resume" })).toEqual({
      ok: true,
      outcome: "applied",
    });
    expect(socket.commands).toEqual([
      ["status", 0],
      ["status", 0],
      ["on", 3],
      ["status", 0],
      ["unmute", 4],
      ["status", 0],
      ["unmute", 5],
    ]);
  });

  it("cancels only the requested or freshly identified recording", async () => {
    await using socket = await startControlFixture((request) =>
      request.command === "status"
        ? status(4, "recording", { active_capture_id: captureId })
        : { ok: true, control_outcome: "applied" },
    );
    expect(
      await sendJarvisControlCommand(socket, { action: "cancel", captureId: nextCaptureId }),
    ).toMatchObject({ ok: true });
    expect(await sendJarvisControlCommand(socket, { action: "cancel" })).toMatchObject({
      ok: true,
    });
    expect(
      await sendJarvisControlCommand(socket, { action: "cancel", captureId: "wrong" }),
    ).toEqual({ ok: false, outcome: "rejected" });
    expect(socket.commands).toEqual([
      ["cancel", 0],
      ["status", 0],
      ["cancel", 0],
    ]);
    expect(socket.requests.map((request) => request.capture_id)).toEqual([
      nextCaptureId,
      null,
      captureId,
    ]);
  });

  it("turns Jarvis off with the current revision", async () => {
    await using socket = await startControlFixture((request) =>
      request.command === "status" ? status(7) : status(8, "off", { child_stopped: true }),
    );
    expect(await sendJarvisControlCommand(socket, { action: "off" })).toEqual({
      ok: true,
      outcome: "applied",
    });
    expect(socket.commands).toEqual([
      ["status", 0],
      ["off", 7],
    ]);
  });

  const missedReport = { id: captureId, seconds: 120, heard: ["hey chase", "a jace"] };
  const unknownReply = { ok: false, outcome: "unknown" };

  it("reports a missed phrase with one request in the existing envelope", async () => {
    await using socket = await startControlFixture(() => ({
      ok: true,
      control_outcome: "applied",
      missed_report: { ...missedReport, future_field: "dropped" },
    }));
    expect(await sendJarvisControlCommand(socket, { action: "report_missed" })).toEqual({
      ok: true,
      outcome: "applied",
      missedReport,
    });
    expect(socket.requests).toEqual([
      {
        request_id: expect.any(String),
        command: "report_missed",
        revision: 0,
        limit: 20,
        capture_id: null,
        diagnostic: false,
      },
    ]);
  });

  it("returns each missed report refusal without retrying", async () => {
    for (const reason of ["history_off", "nothing_recorded", "storage_full"]) {
      await using socket = await startControlFixture(() => ({
        ok: false,
        control_outcome: "rejected",
        missed_reason: reason,
      }));
      expect(await sendJarvisControlCommand(socket, { action: "report_missed" })).toEqual({
        ok: false,
        outcome: "rejected",
        missedReason: reason,
      });
      expect(socket.commands).toEqual([["report_missed", 0]]);
    }
  });

  it("treats unknown, malformed and oversized missed report answers as unconfirmed", async () => {
    const applied = { ok: true, control_outcome: "applied" };
    const rejected = { ok: false, control_outcome: "rejected" };
    for (const response of [
      null,
      { ok: false, control_outcome: "unknown" },
      applied,
      { ok: true, missed_report: missedReport },
      { ...applied, ok: false, missed_report: missedReport },
      { ...applied, missed_report: [missedReport] },
      { ...applied, missed_report: { ...missedReport, id: "nope" } },
      { ...applied, missed_report: { ...missedReport, seconds: 121 } },
      { ...applied, missed_report: { ...missedReport, heard: Array(6).fill("hey") } },
      { ...applied, missed_report: { ...missedReport, heard: ["h".repeat(65)] } },
      // Past the 16 KiB frame limit, so the answer is dropped before it is parsed.
      { ...applied, missed_report: missedReport, padding: "x".repeat(17 * 1024) },
      rejected,
      { ...rejected, missed_reason: "new_reason" },
    ]) {
      await using socket = await startControlFixture(() => response);
      expect(await sendJarvisControlCommand(socket, { action: "report_missed" })).toEqual(
        unknownReply,
      );
      expect(socket.commands).toEqual([["report_missed", 0]]);
    }
  });

  it("does not resend a missed report that times out or finds no Jarvis", async () => {
    const homeDir = await makeTempDir();
    const socketPath = NodePath.join(homeDir, "control.sock");
    const options = { homeDir, socketPath, platform: "darwin", timeoutMs: 50 };
    expect(await sendJarvisControlCommand(options, { action: "report_missed" })).toEqual(
      unknownReply,
    );
    let received = 0;
    const server = NodeNet.createServer((socket) => socket.on("data", () => received++));
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    try {
      expect(await sendJarvisControlCommand(options, { action: "report_missed" })).toEqual(
        unknownReply,
      );
      expect(received).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reuses connected Jarvis for Start and does not launch a second app", async () => {
    let captureState = "busy";
    const openApplication = vi.fn(async () => {});
    await using socket = await startControlFixture((request) =>
      request.command === "status" ? status(2, captureState) : status(3),
    );
    expect(
      await sendJarvisControlCommand({ ...socket, openApplication }, { action: "start" }),
    ).toEqual({ ok: true, outcome: "applied" });
    captureState = "muted";
    expect(
      await sendJarvisControlCommand({ ...socket, openApplication }, { action: "start" }),
    ).toEqual({ ok: true, outcome: "applied" });
    expect(socket.commands).toEqual([
      ["status", 0],
      ["status", 0],
      ["unmute", 2],
    ]);
    expect(openApplication).not.toHaveBeenCalled();
  });

  it("launches a user-installed Mac app only when the socket is offline", async () => {
    const homeDir = await makeTempDir();
    const app = NodePath.join(homeDir, "Applications", "Jarvis Listener.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(app, "Contents", "Info.plist"), "<plist/>");
    const socketPath = NodePath.join(homeDir, "control.sock");
    const openApplication = vi.fn(async () => {});
    const options = { homeDir, socketPath, platform: "darwin", openApplication };
    expect(await sendJarvisControlCommand(options, { action: "start" })).toEqual({
      ok: true,
      outcome: "applied",
    });
    expect(openApplication).toHaveBeenCalledExactlyOnceWith(app);
    expect(
      await sendJarvisControlCommand({ ...options, platform: "linux" }, { action: "start" }),
    ).toEqual({ ok: false, outcome: "unsupported" });
    await NodeFSP.symlink(NodePath.join(homeDir, "missing.sock"), socketPath);
    expect(await sendJarvisControlCommand(options, { action: "start" })).toEqual({
      ok: false,
      outcome: "unknown",
    });
    expect(openApplication).toHaveBeenCalledTimes(1);
  });
});

describe("DesktopJarvisStatusService", () => {
  effectIt.live("refreshes and broadcasts capture ID and delivery changes after a control", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.promise(makeTempDir);
      const runtime = NodePath.join(homeDir, "runtime");
      yield* Effect.promise(() => NodeFSP.mkdir(runtime));
      let recording = captureId;
      let retryAllowed = false;
      const broadcasts: JarvisStatusSnapshot[] = [];
      yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockJarvisServer(NodePath.join(runtime, "control.sock"), (request) => {
            if (request.command === "mute") {
              recording = nextCaptureId;
              retryAllowed = true;
            }
            return (
              JSON.stringify({
                ok: true,
                capture_state: "recording",
                intent: { revision: 1 },
                active_capture_id: recording,
                last_delivery: {
                  capture_id: captureId,
                  code: "no_dispatcher_reachable",
                  retry_allowed: retryAllowed,
                },
              }) + "\n"
            );
          }),
        ),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const service = yield* makeDesktopJarvisStatusService({
        platform: "darwin",
        homeDir,
        env: { VOICE_PILOT_JARVIS_DIRECTORY: homeDir },
        connectedPollIntervalMs: 0,
        offlinePollIntervalMs: 0,
        onBroadcast: (status) => broadcasts.push(status),
      });
      yield* service.getStatus;
      const result = yield* service.control({ action: "pause" });
      expect(result).toMatchObject({
        ok: true,
        outcome: "applied",
        status: { activeCaptureId: nextCaptureId, lastDelivery: { retryAllowed: true } },
      });
      yield* service.pollNow;
      retryAllowed = false;
      yield* service.pollNow;
      expect(
        broadcasts.map((status) => [status.activeCaptureId, status.lastDelivery?.retryAllowed]),
      ).toEqual([
        [captureId, false],
        [nextCaptureId, true],
        [nextCaptureId, false],
      ]);
    }),
  );

  effectIt.live("reports whether Jarvis would transcribe a long recording again", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.promise(makeTempDir);
      let status: JarvisStatusSnapshot = { availability: "connected", captureState: "ready" };
      const service = yield* makeDesktopJarvisStatusService({
        platform: "darwin",
        homeDir,
        env: { VOICE_PILOT_JARVIS_DIRECTORY: homeDir },
        connectedPollIntervalMs: 0,
        offlinePollIntervalMs: 0,
        probe: async () => status,
        onBroadcast: () => undefined,
      });
      const save = (text: string) =>
        Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(homeDir, "auto-retranscribe-settings.json"), text),
        );
      // Jarvis writes the file only once the owner changes the setting.
      expect(yield* service.autoRetranscribe).toBe("ready");
      yield* save('{"version": 1, "auto_retranscribe_enabled": false}');
      expect(yield* service.autoRetranscribe).toBe("off");
      yield* save("damaged");
      expect(yield* service.autoRetranscribe).toBe("off");
      yield* save('{"version": 1, "auto_retranscribe_enabled": true}');
      for (const [next, expected] of [
        [{ availability: "connected", captureState: "recording" }, "busy"],
        [{ availability: "connected", captureState: "muted" }, "ready"],
        [{ availability: "connected", captureState: "off" }, "off"],
        [OFFLINE_JARVIS_STATUS, "off"],
      ] as const) {
        status = next;
        yield* service.pollNow;
        expect(yield* service.autoRetranscribe).toBe(expected);
      }
    }),
  );

  effectIt.live("returns heard text to the caller only and broadcasts availability changes", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.promise(makeTempDir);
      const runtime = NodePath.join(homeDir, "runtime");
      yield* Effect.promise(() => NodeFSP.mkdir(runtime));
      const commands: unknown[] = [];
      let available = true;
      const broadcasts: JarvisStatusSnapshot[] = [];
      yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockJarvisServer(NodePath.join(runtime, "control.sock"), (request) => {
            commands.push(request.command);
            if (request.command === "report_missed") {
              available = false;
              return (
                JSON.stringify({
                  ok: true,
                  control_outcome: "applied",
                  missed_report: { id: captureId, seconds: 90, heard: ["hey chase"] },
                }) + "\n"
              );
            }
            return (
              JSON.stringify({
                ok: true,
                capture_state: "ready",
                missed_report_available: available,
              }) + "\n"
            );
          }),
        ),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const service = yield* makeDesktopJarvisStatusService({
        platform: "darwin",
        homeDir,
        env: { VOICE_PILOT_JARVIS_DIRECTORY: homeDir },
        connectedPollIntervalMs: 0,
        offlinePollIntervalMs: 0,
        onBroadcast: (status) => broadcasts.push(status),
      });
      yield* service.getStatus;
      const ready = { availability: "connected", captureState: "ready" } as const;
      expect(yield* service.control({ action: "report_missed" })).toEqual({
        ok: true,
        outcome: "applied",
        missedReport: { id: captureId, seconds: 90, heard: ["hey chase"] },
        status: { ...ready, missedReportAvailable: false },
      });
      expect(commands).toEqual(["status", "report_missed", "status"]);
      expect(broadcasts).toEqual([
        { ...ready, missedReportAvailable: true },
        { ...ready, missedReportAvailable: false },
      ]);
    }),
  );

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

describe("DesktopJarvisStatusService dispatcher target", () => {
  effectIt.effect("broadcasts when a delivery's Dispatcher target arrives or changes", () =>
    Effect.gen(function* () {
      const held = {
        availability: "connected",
        captureState: "ready",
        lastDelivery: { captureId, code: "dispatch_outcome_unknown", retryAllowed: false },
      } as const satisfies JarvisStatusSnapshot;
      const targeted = { ...held, lastDelivery: { ...held.lastDelivery, dispatcherTarget } };
      const otherThread = {
        ...held,
        lastDelivery: {
          ...held.lastDelivery,
          dispatcherTarget: { ...dispatcherTarget, threadId: ThreadId.make("thread-dispatcher-b") },
        },
      };
      const otherEnvironment = {
        ...held,
        lastDelivery: {
          ...held.lastDelivery,
          dispatcherTarget: {
            ...dispatcherTarget,
            environmentId: EnvironmentId.make("env-dispatcher-b"),
          },
        },
      };
      const sequence: JarvisStatusSnapshot[] = [
        held,
        targeted,
        { ...targeted, lastDelivery: { ...targeted.lastDelivery } },
        otherThread,
        otherEnvironment,
        held,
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
          yield* service.getStatus;
          for (let poll = 1; poll < sequence.length; poll++) yield* service.pollNow;
        }),
      );
      expect(broadcasts).toEqual([held, targeted, otherThread, otherEnvironment, held]);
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
    await bridge.control?.({ action: "cancel", captureId });
    expect(ipc.invoke).toHaveBeenCalledWith(DESKTOP_JARVIS_STATUS_CHANNELS.control, {
      action: "cancel",
      captureId,
    });

    const seen: JarvisStatusSnapshot[] = [];
    const unsubscribe = bridge.onStatusChanged((status) => seen.push(status));
    const listener = handlers.get(DESKTOP_JARVIS_STATUS_CHANNELS.statusChanged);
    expect(listener).toBeTypeOf("function");

    listener?.({}, { availability: "connected", captureState: "recording" });
    listener?.({}, { availability: "bogus", captureState: "recording" });
    listener?.({}, { availability: "connected", captureState: "not-a-state" });
    listener?.(
      {},
      {
        availability: "connected",
        captureState: "recording",
        activeCaptureId: captureId,
        lastDelivery,
      },
    );
    listener?.({}, { availability: "connected", captureState: "recording", activeCaptureId: 1 });
    listener?.({}, { availability: "connected", captureState: "recording", lastDelivery: {} });
    listener?.(
      {},
      {
        availability: "connected",
        captureState: "ready",
        lastDelivery: { ...lastDelivery, dispatcherTarget },
      },
    );
    for (const malformedTarget of [
      null,
      { environmentId: "env-dispatcher-a" },
      { environmentId: "", threadId: "thread-dispatcher-a" },
      { environmentId: "env-dispatcher-a", threadId: 7 },
    ]) {
      listener?.(
        {},
        {
          availability: "connected",
          captureState: "ready",
          lastDelivery: { ...lastDelivery, dispatcherTarget: malformedTarget },
        },
      );
    }
    listener?.(
      {},
      { availability: "connected", captureState: "muted", missedReportAvailable: true },
    );
    listener?.(
      {},
      { availability: "connected", captureState: "muted", missedReportAvailable: "true" },
    );
    listener?.({}, { availability: "offline", captureState: null });

    expect(seen).toEqual([
      { availability: "connected", captureState: "recording" },
      {
        availability: "connected",
        captureState: "recording",
        activeCaptureId: captureId,
        lastDelivery,
      },
      {
        availability: "connected",
        captureState: "ready",
        lastDelivery: { ...lastDelivery, dispatcherTarget },
      },
      { availability: "connected", captureState: "muted", missedReportAvailable: true },
      { availability: "offline", captureState: null },
    ]);

    unsubscribe();
    expect(handlers.size).toBe(0);
  });
});
