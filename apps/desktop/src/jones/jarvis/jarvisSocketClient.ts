// oxlint-disable effecttsgo/node-builtin-import -- Local Unix socket inspection requires Node fs and net APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  JARVIS_CAPTURE_STATES,
  type JarvisCaptureState,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts";

const FRAME_LIMIT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 450;
const CAPTURE_STATE_SET: ReadonlySet<string> = new Set(JARVIS_CAPTURE_STATES);

export const OFFLINE_JARVIS_STATUS: JarvisStatusSnapshot = {
  availability: "offline",
  captureState: null,
};

export const UNSUPPORTED_JARVIS_STATUS: JarvisStatusSnapshot = {
  availability: "unsupported",
  captureState: null,
};

function currentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function isJarvisCaptureState(value: unknown): value is JarvisCaptureState {
  return typeof value === "string" && CAPTURE_STATE_SET.has(value);
}

function trimNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function readConfiguredStateDirectory(
  homeDir: string,
  expectedUid: number | null,
): Promise<string | null> {
  const configPath = NodePath.join(homeDir, ".config", "voice-control-plane", "jarvis.json");
  try {
    const stats = await NodeFSP.lstat(configPath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > FRAME_LIMIT_BYTES) {
      return null;
    }
    if (expectedUid !== null && stats.uid !== expectedUid) {
      return null;
    }
    const raw = await NodeFSP.readFile(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const stateDir = trimNonEmpty((parsed as Record<string, unknown>).state_directory);
    return stateDir !== null && NodePath.isAbsolute(stateDir) ? stateDir : null;
  } catch {
    return null;
  }
}

export async function resolveJarvisSocketPath(options: {
  readonly homeDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly expectedUid?: number | null;
}): Promise<string> {
  const overrideDir = trimNonEmpty(options.env?.VOICE_PILOT_JARVIS_DIRECTORY);
  if (overrideDir !== null) {
    return NodePath.join(overrideDir, "runtime", "control.sock");
  }
  const uid = options.expectedUid === undefined ? currentUid() : options.expectedUid;
  const configuredDir = await readConfiguredStateDirectory(options.homeDir, uid);
  const stateDir =
    configuredDir ??
    NodePath.join(options.homeDir, ".local", "share", "voice-control-plane", "jarvis");
  return NodePath.join(stateDir, "runtime", "control.sock");
}

export function parseJarvisStatusFrame(rawLine: string): JarvisStatusSnapshot {
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (typeof parsed !== "object" || parsed === null) return OFFLINE_JARVIS_STATUS;
    const record = parsed as Record<string, unknown>;
    if (record.ok !== true) return OFFLINE_JARVIS_STATUS;
    if (!isJarvisCaptureState(record.capture_state)) return OFFLINE_JARVIS_STATUS;
    return {
      availability: "connected",
      captureState: record.capture_state,
    };
  } catch {
    return OFFLINE_JARVIS_STATUS;
  }
}

export async function probeJarvisControlSocket(options: {
  readonly socketPath: string;
  readonly timeoutMs?: number;
  readonly expectedUid?: number | null;
}): Promise<JarvisStatusSnapshot> {
  const expectedUid = options.expectedUid === undefined ? currentUid() : options.expectedUid;
  try {
    const stats = await NodeFSP.lstat(options.socketPath);
    if (stats.isSymbolicLink() || !stats.isSocket()) {
      return OFFLINE_JARVIS_STATUS;
    }
    if (expectedUid !== null && stats.uid !== expectedUid) {
      return OFFLINE_JARVIS_STATUS;
    }
  } catch {
    return OFFLINE_JARVIS_STATUS;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestLine =
    JSON.stringify({
      request_id: NodeCrypto.randomUUID(),
      command: "status",
      revision: 0,
      limit: 20,
      capture_id: null,
      diagnostic: false,
    }) + "\n";

  return await new Promise<JarvisStatusSnapshot>((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const finish = (result: JarvisStatusSnapshot, socket?: NodeNet.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket && !socket.destroyed) {
        socket.destroy();
      }
      resolve(result);
    };

    const socket = NodeNet.createConnection({ path: options.socketPath });
    // oxlint-disable-next-line effecttsgo/global-timers -- Bounded socket timeout ensures a stalled peer cannot block polling.
    const timer = setTimeout(() => finish(OFFLINE_JARVIS_STATUS, socket), timeoutMs);
    timer.unref();

    socket.once("error", () => finish(OFFLINE_JARVIS_STATUS, socket));
    socket.once("close", () => finish(OFFLINE_JARVIS_STATUS, socket));

    socket.once("connect", () => {
      socket.write(requestLine, "utf8");
    });

    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > FRAME_LIMIT_BYTES + 1) {
        finish(OFFLINE_JARVIS_STATUS, socket);
        return;
      }
      chunks.push(chunk);
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) return;
      const combined = Buffer.concat(chunks, totalBytes);
      const nl = combined.indexOf(0x0a);
      const frame = combined.subarray(0, nl).toString("utf8");
      finish(parseJarvisStatusFrame(frame), socket);
    });
  });
}
