// oxlint-disable effecttsgo/global-timers -- Framework-free browser transport.
import { type DeviceHubAccess, withDeviceHubQuery } from "../../device/hubAccess.ts";
import { DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS } from "./decodeOverload.ts";

export interface DeviceMediaTunnelBridge {
  openDeviceMediaTunnel(input: {
    target: string;
    gatewayPort: number;
    owner: string;
    generation: string;
  }): Promise<{ id: string; httpBase: string }>;
  closeDeviceMediaTunnel(id: string): Promise<void>;
}

export interface DeviceMediaRoute {
  readonly access: DeviceHubAccess | null;
  readonly kind: "direct" | "proxy";
  readonly phase: "connecting" | "connected" | "denied";
  readonly reason?: string;
  readonly generation: string;
}

interface DirectGrant {
  target: string;
  gatewayPort: number;
  owner: string;
  generation: string;
  grant: string;
  expiresAt: number;
}

interface DirectConnection {
  readonly access: DeviceHubAccess;
  readonly grant: DirectGrant;
  readonly tunnel: { id: string; httpBase: string };
}

const CONNECTION_TIMEOUT_MS = 5_000;
const STARTUP_TIMEOUT_MS = 6_000;
const RENEWAL_CONNECTION_TIMEOUT_MS = 9_000;
// Allow time for renewal setup, WebRTC refusal, and the first MJPEG frame.
const IOS_RENEWAL_LEAD_MS = 45_000;

function parseGrant(value: unknown, now: number): DirectGrant {
  if (typeof value !== "object" || value === null)
    throw new DirectUnavailable("Invalid direct access");
  const grant = value as Partial<DirectGrant>;
  if (
    typeof grant.target !== "string" ||
    !grant.target ||
    !Number.isInteger(grant.gatewayPort) ||
    grant.gatewayPort! < 1 ||
    grant.gatewayPort! > 65535 ||
    typeof grant.owner !== "string" ||
    !grant.owner ||
    typeof grant.generation !== "string" ||
    !grant.generation ||
    typeof grant.grant !== "string" ||
    !grant.grant ||
    typeof grant.expiresAt !== "number" ||
    !Number.isFinite(grant.expiresAt)
  )
    throw new DirectUnavailable("Invalid direct access");
  if (grant.expiresAt! <= now) throw new AccessDenied();
  // Use at most one grant lifetime on the client clock, even when it lags the server.
  return { ...(grant as DirectGrant), expiresAt: Math.min(grant.expiresAt, now + 300_000) };
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- Jones boundary error with an established instanceof and field contract; migrating it is outside this upstream sync.
class AccessDenied extends Error {}
// oxlint-disable-next-line effecttsgo/extends-native-error -- Jones boundary error with an established instanceof and field contract; migrating it is outside this upstream sync.
class DirectUnavailable extends Error {}

/** Stop the old stream synchronously in retire; no input is retained across routes. */
export function createDeviceMediaRouteManager(input: {
  readonly proxy: DeviceHubAccess;
  readonly hostId: string;
  readonly deviceId: string;
  readonly platform: string;
  readonly clientOrigin: string;
  readonly bridge?: DeviceMediaTunnelBridge;
  readonly fetch: typeof globalThis.fetch;
  readonly retire: () => void;
  readonly onRoute: (route: DeviceMediaRoute) => void;
  /** Attach a standby stream. Its reports use the same access identity as the eventual route. */
  readonly onWarmRoute?: (access: DeviceHubAccess | null) => void;
  /** Resolve a fresh media ticket without changing the credentials of mounted consumers. */
  readonly renewProxyAccess?: (signal: AbortSignal) => Promise<DeviceHubAccess | null>;
  readonly refreshAccess: () => void;
  readonly now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const ios = input.platform === "ios";
  const startupTimeout = ios ? DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS : STARTUP_TIMEOUT_MS;
  const android = input.platform === "android";
  const renewalLead = ios
    ? IOS_RENEWAL_LEAD_MS
    : (android ? DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS : STARTUP_TIMEOUT_MS) +
      RENEWAL_CONNECTION_TIMEOUT_MS;
  let proxy = input.proxy;
  let stopped = false;
  let attempt = 0;
  let direct: DirectConnection | null = null;
  let warming: {
    connection: DirectConnection;
    video: (() => boolean) | null;
    input: (() => boolean) | null;
  } | null = null;
  let pendingLoss: { access: DeviceHubAccess; generation: string } | null = null;
  let active: DeviceMediaRoute = {
    access: null,
    kind: "proxy",
    phase: "connecting",
    generation: "0",
  };
  let video = false;
  let recoveringVideo = false;
  let controls = false;
  let failures = 0;
  let request: AbortController | null = null;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let lossDeadline: ReturnType<typeof setTimeout> | undefined;

  const close = (previous: { id: string } | null | undefined) => {
    if (previous) void input.bridge?.closeDeviceMediaTunnel(previous.id).catch(() => undefined);
  };
  const clearTransportTimers = () => {
    clearTimeout(startup);
    clearTimeout(renewal);
    clearTimeout(expiry);
    clearTimeout(lossDeadline);
  };
  const discardWarmRoute = () => {
    const abandoned = warming;
    warming = null;
    if (!abandoned) return;
    input.onWarmRoute?.(null);
    close(abandoned.connection.tunnel);
  };
  const publish = (route: DeviceMediaRoute) => {
    input.retire();
    video = route.phase === "connected";
    recoveringVideo = false;
    controls = video;
    active = route;
    input.onRoute(route);
  };
  const deny = () => {
    ++attempt;
    request?.abort();
    clearTransportTimers();
    clearTimeout(retry);
    discardWarmRoute();
    const previous = direct;
    direct = null;
    pendingLoss = null;
    publish({
      access: null,
      kind: "proxy",
      phase: "denied",
      reason: "Device access expired or was denied. Refreshing access…",
      generation: String(attempt),
    });
    close(previous?.tunnel);
    input.refreshAccess();
  };
  const useProxy = (reason: string, retryDirect: boolean) => {
    if (stopped) return;
    ++attempt;
    request?.abort();
    clearTransportTimers();
    clearTimeout(retry);
    discardWarmRoute();
    const previous = direct;
    direct = null;
    pendingLoss = null;
    if (active.kind === "proxy" && active.access === proxy) {
      active = { ...active, reason, generation: String(attempt) };
      input.onRoute(active);
    } else {
      publish({
        access: proxy,
        kind: "proxy",
        phase: "connecting",
        reason,
        generation: String(attempt),
      });
    }
    close(previous?.tunnel);
    if (retryDirect) {
      const delay = Math.min(60_000, 5_000 * 2 ** Math.min(failures++, 4));
      retry = setTimeout(() => {
        void connectDirect();
      }, delay);
    }
  };
  const classifyLoss = async (access: DeviceHubAccess, reason: string) => {
    if (stopped || active.access !== access || direct?.access !== access) return;
    const retained = direct;
    const { grant } = retained;
    const current = ++attempt;
    request?.abort();
    discardWarmRoute();
    clearTransportTimers();
    clearTimeout(retry);
    const controller = new AbortController();
    request = controller;
    const loss = { access, generation: grant.generation };
    pendingLoss = loss;
    const isCurrent = () =>
      !stopped &&
      attempt === current &&
      pendingLoss === loss &&
      direct === retained &&
      active.access === null &&
      active.generation === loss.generation;
    // HTTP/MJPEG teardown has no terminal status. Retire input before checking the same grant.
    publish({
      access: null,
      kind: "direct",
      phase: "connecting",
      reason: "Checking direct device access…",
      generation: grant.generation,
    });
    if (!isCurrent()) return;
    if (grant.expiresAt <= now()) {
      deny();
      return;
    }
    const timeout = setTimeout(
      () => {
        if (!isCurrent()) return;
        if (grant.expiresAt <= now()) deny();
        else useProxy(reason, true);
      },
      Math.min(5_000, grant.expiresAt - now()),
    );
    lossDeadline = timeout;
    try {
      const response = await input.fetch(withDeviceHubQuery(`${access.httpBase}/readyz`, access), {
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (grant.expiresAt <= now() || response.status === 401 || response.status === 403)
        throw new AccessDenied();
      if (!response.ok) throw new DirectUnavailable();
      const identity: unknown = await response.json();
      if (!isCurrent()) return;
      if (grant.expiresAt <= now()) throw new AccessDenied();
      if (
        typeof identity !== "object" ||
        identity === null ||
        (identity as { owner?: unknown }).owner !== grant.owner ||
        (identity as { generation?: unknown }).generation !== grant.generation
      )
        throw new DirectUnavailable();
      useProxy(reason, true);
    } catch (error) {
      if (!isCurrent()) return;
      if (grant.expiresAt <= now() || error instanceof AccessDenied) deny();
      else useProxy(reason, true);
    } finally {
      clearTimeout(timeout);
    }
  };
  const useDirect = (connection: DirectConnection, ready: boolean) => {
    clearTransportTimers();
    const previous = direct;
    const { access, grant } = connection;
    direct = connection;
    publish({
      access,
      kind: "direct",
      phase: ready ? "connected" : "connecting",
      generation: grant.generation,
    });
    close(previous?.tunnel);
    const selected = () => !stopped && direct === connection && active.access === access;
    if (!selected()) return;
    if (!ready) {
      startup = setTimeout(() => {
        // The stream owns its recovery deadline. Input still needs to connect on time.
        if (selected() && (!controls || (!video && !recoveringVideo)))
          void classifyLoss(access, "Direct video or input did not connect.");
      }, startupTimeout);
    } else failures = 0;
    const remaining = grant.expiresAt - now();
    expiry = setTimeout(
      () => {
        if (selected()) deny();
      },
      Math.max(0, remaining),
    );
    // Pace renewals even when successive grants arrive near expiry.
    const renewalDelay = Math.max(1_000, remaining - renewalLead);
    if (input.onWarmRoute && renewalDelay < remaining) {
      renewal = setTimeout(() => {
        if (selected()) void connectDirect(connection);
      }, renewalDelay);
    }
  };
  const connectDirect = async (retained?: DirectConnection) => {
    if (stopped) return;
    if (!input.bridge) {
      useProxy("Direct connection is unavailable in this client.", false);
      return;
    }
    const current = ++attempt;
    discardWarmRoute();
    clearTimeout(lossDeadline);
    pendingLoss = null;
    const controller = new AbortController();
    request?.abort();
    request = controller;
    let opened: DirectConnection["tunnel"] | null = null;
    const releaseOpened = () => {
      const abandoned = opened;
      opened = null;
      close(abandoned);
    };
    controller.signal.addEventListener("abort", releaseOpened, { once: true });
    const isCurrent = () => !stopped && attempt === current && !controller.signal.aborted;
    const timeout = setTimeout(
      () => {
        controller.abort();
        if (!retained && !stopped && attempt === current)
          useProxy("Direct connection timed out.", true);
      },
      retained && input.renewProxyAccess ? RENEWAL_CONNECTION_TIMEOUT_MS : CONNECTION_TIMEOUT_MS,
    );
    try {
      if (retained && input.renewProxyAccess) {
        const renewed = await input.renewProxyAccess(controller.signal);
        if (!isCurrent() || !renewed) return;
        proxy = renewed;
      }
      const query = new URLSearchParams({
        ...proxy.query,
        hostId: input.hostId,
        deviceId: input.deviceId,
        platform: input.platform,
        clientOrigin: input.clientOrigin,
      });
      const response = await input.fetch(`${proxy.httpBase}/direct-access?${query}`, {
        credentials: proxy.credentials ? "include" : "omit",
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (response.status === 401 || response.status === 403) throw new AccessDenied();
      if (response.status === 204) {
        if (!retained) useProxy("Direct connection is not configured for this host.", false);
        return;
      }
      if (!response.ok) throw new DirectUnavailable("Direct connection is unavailable.");
      const grant = parseGrant(await response.json(), now());
      if (!isCurrent() || (retained && grant.expiresAt <= retained.grant.expiresAt)) return;
      opened = await input.bridge.openDeviceMediaTunnel({
        target: grant.target,
        gatewayPort: grant.gatewayPort,
        owner: grant.owner,
        generation: grant.generation,
      });
      if (!isCurrent()) return;
      const base = opened.httpBase.replace(/\/$/, "");
      const access: DeviceHubAccess = {
        httpBase: base,
        wsBase: base.replace(/^http/, "ws"),
        query: { grant: grant.grant, hostId: input.hostId, clientOrigin: input.clientOrigin },
        credentials: false,
      };
      const ready = await input.fetch(withDeviceHubQuery(`${base}/readyz`, access), {
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (ready.status === 401 || ready.status === 403) throw new AccessDenied();
      if (!ready.ok) throw new DirectUnavailable("Direct host did not accept the connection.");
      const identity: unknown = await ready.json();
      if (!isCurrent() || !opened) return;
      if (
        typeof identity !== "object" ||
        identity === null ||
        (identity as { owner?: unknown }).owner !== grant.owner ||
        (identity as { generation?: unknown }).generation !== grant.generation
      )
        throw new DirectUnavailable("Direct host changed. Using the server connection.");
      if (grant.expiresAt <= now()) throw new AccessDenied();
      const connection = { access, grant, tunnel: opened };
      opened = null;
      if (retained) {
        if (retained.grant.expiresAt <= now()) {
          close(connection.tunnel);
          deny();
          return;
        }
        // The selected grant's expiry bounds warmup, including fallback and decoder recovery.
        warming = { connection, video: null, input: null };
        input.onWarmRoute?.(access);
      } else useDirect(connection, false);
    } catch (error) {
      if (!isCurrent() || retained) return;
      if (error instanceof AccessDenied) deny();
      else
        useProxy(
          error instanceof DirectUnavailable ? error.message : "Direct connection is unavailable.",
          true,
        );
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", releaseOpened);
      releaseOpened();
    }
  };
  const report = (
    access: DeviceHubAccess,
    channel: "video" | "input",
    connected: boolean,
    detail?: string,
    isReady?: () => boolean,
  ) => {
    if (stopped) return;
    if (warming?.connection.access === access) {
      const wasConnected = warming[channel];
      if (!connected && (wasConnected || detail)) {
        discardWarmRoute();
        return;
      }
      warming[channel] = connected ? (isReady ?? (() => true)) : null;
      if (warming.video && warming.input) {
        if (!direct || direct.grant.expiresAt <= now()) {
          deny();
          return;
        }
        // The image can clear or the input socket can start closing before a loss is reported.
        if (!warming.video() || !warming.input()) {
          discardWarmRoute();
          return;
        }
        const { connection } = warming;
        warming = null;
        useDirect(connection, true);
      }
      return;
    }
    if (active.access !== access || active.phase === "denied") return;
    const wasConnected = channel === "video" ? video : controls;
    if (channel === "video") {
      video = connected;
      recoveringVideo = false;
    } else controls = connected;
    if (active.kind === "direct" && !connected && (wasConnected || detail)) {
      void classifyLoss(
        access,
        channel === "input" ? "Direct input disconnected." : "Direct video disconnected.",
      );
      return;
    }
    const phase = video && controls ? "connected" : "connecting";
    if (phase === "connected") {
      clearTimeout(startup);
      if (active.kind === "direct") failures = 0;
    }
    if (active.phase !== phase) {
      active = { ...active, phase };
      input.onRoute(active);
    }
  };
  return {
    start: () => connectDirect(),
    report,
    videoRecovering: (access: DeviceHubAccess) => {
      if (stopped) return;
      if (warming?.connection.access === access) {
        warming.video = null;
      } else if (active.kind === "direct" && active.access === access) {
        recoveringVideo = true;
      }
    },
    unauthorized: (access: DeviceHubAccess) => {
      if (stopped) return;
      if (warming?.connection.access === access) discardWarmRoute();
      else if (active.access === access || pendingLoss?.access === access) deny();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      ++attempt;
      request?.abort();
      discardWarmRoute();
      clearTransportTimers();
      clearTimeout(retry);
      input.retire();
      close(direct?.tunnel);
      direct = null;
      pendingLoss = null;
    },
  };
}
