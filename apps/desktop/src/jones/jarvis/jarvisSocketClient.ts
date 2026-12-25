// oxlint-disable effecttsgo/node-builtin-import -- Local socket and app launch require Node APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  JARVIS_CAPTURE_STATES,
  JarvisDeliverySnapshotSchema,
  JarvisDispatcherTargetSchema,
  JarvisMissedReasonSchema,
  JarvisMissedReportSchema,
  type JarvisCaptureState,
  type JarvisControlOutcome,
  type JarvisControlRequest,
  type JarvisControlResult,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts/jones/jarvisStatus";
import * as Schema from "effect/Schema";

const FRAME_LIMIT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 450;
const CONTROL_TIMEOUT_MS = 2_000;
const OFF_TIMEOUT_MS = 7_000; // The supervisor waits up to five seconds for its child.
const CAPTURE_STATE_SET: ReadonlySet<string> = new Set(JARVIS_CAPTURE_STATES);
const CAPTURE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isDeliverySnapshot = Schema.is(JarvisDeliverySnapshotSchema);
const isDispatcherTarget = Schema.is(JarvisDispatcherTargetSchema);
const isMissedReport = Schema.is(JarvisMissedReportSchema);
const isMissedReason = Schema.is(JarvisMissedReasonSchema);
// After an older supervisor refuses the delivery-target opt-in, poll it with the plain status
// request and ask again only after this interval, so an upgraded supervisor is picked up.
const LEGACY_STATUS_RECHECK_MS = 60_000;
const legacyStatusUntilBySocket = new Map<string, number>();

interface SocketOptions {
  readonly socketPath: string;
  readonly timeoutMs?: number;
  readonly expectedUid?: number | null;
  readonly now?: () => number;
}

type SocketCommand = "status" | "mute" | "unmute" | "cancel" | "off" | "on" | "report_missed";

interface SocketResponse {
  readonly frame: Record<string, unknown> | null;
  readonly offline: boolean;
}

const NO_RESPONSE: SocketResponse = { frame: null, offline: false };
const OFFLINE_RESPONSE: SocketResponse = { frame: null, offline: true };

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

interface JarvisDirectoryOptions {
  readonly homeDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly expectedUid?: number | null;
}

async function resolveJarvisStateDirectory(options: JarvisDirectoryOptions): Promise<string> {
  const overrideDir = trimNonEmpty(options.env?.VOICE_PILOT_JARVIS_DIRECTORY);
  if (overrideDir !== null) return overrideDir;
  const uid = options.expectedUid === undefined ? currentUid() : options.expectedUid;
  const configuredDir = await readConfiguredStateDirectory(options.homeDir, uid);
  return (
    configuredDir ??
    NodePath.join(options.homeDir, ".local", "share", "voice-control-plane", "jarvis")
  );
}

export async function resolveJarvisSocketPath(options: JarvisDirectoryOptions): Promise<string> {
  return NodePath.join(await resolveJarvisStateDirectory(options), "runtime", "control.sock");
}

/**
 * Whether Jarvis transcribes long Superwhisper recordings again. Its control socket does not say,
 * so this reads the preference file: on while the file is absent, off when Jarvis would reject it.
 */
export async function readJarvisAutoRetranscribeEnabled(
  options: JarvisDirectoryOptions,
): Promise<boolean> {
  const settingsPath = NodePath.join(
    await resolveJarvisStateDirectory(options),
    "auto-retranscribe-settings.json",
  );
  try {
    const stats = await NodeFSP.lstat(settingsPath);
    if (!stats.isFile() || stats.size > 512) return false;
    const settings = parseFrame(await NodeFSP.readFile(settingsPath, "utf8"));
    return settings?.version === 1 && settings.auto_retranscribe_enabled === true;
  } catch (error) {
    return asRecord(error)?.code === "ENOENT";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseFrame(rawLine: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(rawLine));
  } catch {
    return null;
  }
}

function isCaptureId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && CAPTURE_ID_PATTERN.test(value);
}

function parseStatus(record: Record<string, unknown> | null): JarvisStatusSnapshot {
  if (record?.ok !== true || !isJarvisCaptureState(record.capture_state)) {
    return OFFLINE_JARVIS_STATUS;
  }
  const rawDelivery = asRecord(record.last_delivery);
  const rawTarget = asRecord(rawDelivery?.dispatcher_target);
  const dispatcherTarget = {
    environmentId: rawTarget?.environment_id,
    threadId: rawTarget?.thread_id,
  };
  // A missing or malformed target leaves the rest of the delivery intact; the renderer then
  // reports the original Dispatcher as unavailable instead of guessing one.
  const delivery = {
    captureId: rawDelivery?.capture_id,
    code: rawDelivery?.code,
    retryAllowed: rawDelivery?.retry_allowed,
    ...(isDispatcherTarget(dispatcherTarget) ? { dispatcherTarget } : {}),
  };
  return {
    availability: "connected",
    captureState: record.capture_state,
    ...(record.active_capture_id !== undefined
      ? {
          activeCaptureId:
            record.capture_state === "recording" && isCaptureId(record.active_capture_id)
              ? record.active_capture_id
              : null,
        }
      : {}),
    ...(isDeliverySnapshot(delivery)
      ? { lastDelivery: delivery }
      : record.last_delivery === null
        ? { lastDelivery: null }
        : {}),
    ...(typeof record.missed_report_available === "boolean"
      ? { missedReportAvailable: record.missed_report_available }
      : {}),
  };
}

export function parseJarvisStatusFrame(rawLine: string): JarvisStatusSnapshot {
  return parseStatus(parseFrame(rawLine));
}

function socketIsOffline(error: unknown): boolean {
  const code = asRecord(error)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

async function requestSocket(
  options: SocketOptions,
  command: SocketCommand,
  revision = 0,
  captureId: string | null = null,
  includeDeliveryTarget = false,
): Promise<SocketResponse> {
  if (!NodePath.isAbsolute(options.socketPath) || options.socketPath.includes("\0")) {
    return NO_RESPONSE;
  }
  const expectedUid = options.expectedUid === undefined ? currentUid() : options.expectedUid;
  try {
    const stats = await NodeFSP.lstat(options.socketPath);
    if (stats.isSymbolicLink() || !stats.isSocket()) {
      return NO_RESPONSE;
    }
    if (expectedUid !== null && stats.uid !== expectedUid) {
      return NO_RESPONSE;
    }
  } catch (error) {
    return socketIsOffline(error) ? OFFLINE_RESPONSE : NO_RESPONSE;
  }

  const timeoutMs =
    options.timeoutMs ??
    (command === "status"
      ? DEFAULT_TIMEOUT_MS
      : command === "off"
        ? OFF_TIMEOUT_MS
        : CONTROL_TIMEOUT_MS);
  const requestLine =
    JSON.stringify({
      request_id: NodeCrypto.randomUUID(),
      command,
      revision,
      limit: 20,
      capture_id: captureId,
      diagnostic: false,
      ...(includeDeliveryTarget ? { include_delivery_target: true } : {}),
    }) + "\n";

  return await new Promise<SocketResponse>((resolve) => {
    let settled = false;
    let connected = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const finish = (result: SocketResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = NodeNet.createConnection({ path: options.socketPath });
    // oxlint-disable-next-line effecttsgo/global-timers -- Bounded socket timeout ensures a stalled peer cannot block polling.
    const timer = setTimeout(() => finish(NO_RESPONSE), timeoutMs);
    timer.unref();

    socket.once("error", (error) =>
      finish(!connected && socketIsOffline(error) ? OFFLINE_RESPONSE : NO_RESPONSE),
    );
    socket.once("close", () => finish(NO_RESPONSE));

    socket.once("connect", () => {
      connected = true;
      socket.write(requestLine, "utf8");
    });

    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > FRAME_LIMIT_BYTES + 1) {
        finish(NO_RESPONSE);
        return;
      }
      chunks.push(chunk);
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) return;
      const combined = Buffer.concat(chunks, totalBytes);
      const nl = combined.indexOf(0x0a);
      const frame = combined.subarray(0, nl).toString("utf8");
      finish({ frame: parseFrame(frame), offline: false });
    });
  });
}

async function requestStatus(options: SocketOptions): Promise<SocketResponse> {
  const now = options.now ?? Date.now;
  const legacyUntil = legacyStatusUntilBySocket.get(options.socketPath);
  if (legacyUntil !== undefined && now() < legacyUntil) {
    return requestSocket(options, "status");
  }
  const optedIn = await requestSocket(options, "status", 0, null, true);
  if (optedIn.offline || optedIn.frame?.ok === true) {
    legacyStatusUntilBySocket.delete(options.socketPath);
    return optedIn;
  }
  // An older supervisor rejects the unknown field by closing without an answer, or a newer one
  // may answer ok: false. Status is read-only, so asking again without the opt-in is safe.
  const plain = await requestSocket(options, "status");
  if (plain.frame?.ok === true) {
    legacyStatusUntilBySocket.set(options.socketPath, now() + LEGACY_STATUS_RECHECK_MS);
  }
  return plain;
}

export async function readJarvisControlStatus(options: SocketOptions) {
  const response = await requestStatus(options);
  const status = parseStatus(response.frame);
  const revision = asRecord(response.frame?.intent)?.revision;
  return {
    ...response,
    status,
    revision:
      typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
        ? revision
        : null,
    state: response.frame?.state,
    childStopped: response.frame?.child_stopped === true,
    activeCaptureId: status.activeCaptureId ?? null,
  };
}

export async function probeJarvisControlSocket(
  options: SocketOptions,
): Promise<JarvisStatusSnapshot> {
  return (await readJarvisControlStatus(options)).status;
}

function controlOutcome({ frame }: SocketResponse): JarvisControlOutcome {
  if (frame?.control_outcome === "rejected") return "rejected";
  if (frame?.control_outcome === "unknown") return "unknown";
  return frame?.ok === true ? "applied" : "unknown";
}

type ControlReply = Omit<JarvisControlResult, "status">;

/** Reads a missed-phrase answer strictly: anything outside the contract is unconfirmed. */
function missedReportReply({ frame }: SocketResponse): ControlReply {
  if (frame?.ok === true && frame.control_outcome === "applied") {
    const raw = asRecord(frame.missed_report);
    const missedReport = { id: raw?.id, seconds: raw?.seconds, heard: raw?.heard };
    if (isMissedReport(missedReport)) return { ok: true, outcome: "applied", missedReport };
  }
  if (
    frame?.ok === false &&
    frame.control_outcome === "rejected" &&
    isMissedReason(frame.missed_reason)
  ) {
    return { ok: false, outcome: "rejected", missedReason: frame.missed_reason };
  }
  return { ok: false, outcome: "unknown" };
}

function openApplication(appPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile("/usr/bin/open", [appPath], { timeout: 7_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

interface ControlOptions extends SocketOptions {
  readonly platform: string;
  readonly homeDir: string;
  readonly openApplication?: (appPath: string) => Promise<void>;
}

async function startJarvisApplication(options: ControlOptions): Promise<JarvisControlOutcome> {
  if (options.platform !== "darwin") return "unsupported";

  for (const directory of [NodePath.join(options.homeDir, "Applications"), "/Applications"]) {
    const appPath = NodePath.join(directory, "Jarvis Listener.app");
    try {
      const app = await NodeFSP.lstat(appPath);
      if (!app.isDirectory()) continue;
      const info = await NodeFSP.stat(NodePath.join(appPath, "Contents", "Info.plist"));
      if (!info.isFile()) continue;
    } catch {
      continue;
    }
    try {
      await (options.openApplication ?? openApplication)(appPath);
      return "applied";
    } catch {
      return "unknown";
    }
  }
  return "unsupported";
}

export async function sendJarvisControlCommand(
  options: ControlOptions,
  request: JarvisControlRequest,
): Promise<ControlReply> {
  if (request.action === "report_missed") {
    // One request per click: an unconfirmed report may already be saved.
    return missedReportReply(await requestSocket(options, "report_missed"));
  }
  const run = async (): Promise<JarvisControlOutcome> => {
    const command = request.action;
    if (command === "cancel") {
      const captureId =
        request.captureId ?? (await readJarvisControlStatus(options)).activeCaptureId;
      if (!isCaptureId(captureId)) return "rejected";
      return controlOutcome(await requestSocket(options, "cancel", 0, captureId));
    }

    let current = await readJarvisControlStatus(options);
    if (current.status.availability !== "connected") {
      return command === "start" && current.offline ? startJarvisApplication(options) : "unknown";
    }
    if (
      command === "start" &&
      current.status.captureState !== "muted" &&
      current.status.captureState !== "held" &&
      current.status.captureState !== "off"
    ) {
      return "applied";
    }
    if (current.revision === null) return "unknown";
    if (command === "off") {
      return controlOutcome(await requestSocket(options, "off", current.revision));
    }

    const change = command === "pause" ? "mute" : "unmute";
    if (
      change === "unmute" &&
      current.childStopped &&
      (current.state === "held" || current.state === "degraded" || current.state === "off")
    ) {
      const started = controlOutcome(await requestSocket(options, "on", current.revision));
      if (started !== "applied") return started;
      current = await readJarvisControlStatus(options);
    }
    if (current.status.availability !== "connected" || current.revision === null) return "unknown";
    const outcome = controlOutcome(await requestSocket(options, change, current.revision));
    if (outcome !== "rejected") return outcome;

    // Only a definite rejection can be retried, and only with a fresh revision.
    const fresh = await readJarvisControlStatus(options);
    if (fresh.status.availability !== "connected" || fresh.revision === null) return outcome;
    return controlOutcome(await requestSocket(options, change, fresh.revision));
  };

  const outcome = await run();
  return { ok: outcome === "applied", outcome };
}
