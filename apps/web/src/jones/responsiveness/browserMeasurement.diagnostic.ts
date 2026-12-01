// Test-only entry: ROOT's isolated fixture HTML imports this instead of changing
// production main.tsx. It observes the real app and never creates product UI.
import {
  EnvironmentId,
  ThreadId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

type Observation = { name: string; at: number; data?: Record<string, unknown> };
type VisibleProbe = { name: string; selector: string; text?: string };
const decodeFrameJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export async function startResponsivenessBrowserMeasurement(input: {
  syntheticFixture: "responsiveness-v1";
  fixtureId: string;
  environmentId: string;
  visibleProbes: readonly VisibleProbe[];
}) {
  if (
    input.syntheticFixture !== "responsiveness-v1" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)
  ) {
    throw new Error("Browser measurement requires ROOT's isolated synthetic loopback fixture");
  }
  const proof = await fetch("/__qualification/manifest", {
    cache: "no-store",
    credentials: "omit",
  });
  const manifest: unknown = await proof.json();
  if (
    !proof.ok ||
    typeof manifest !== "object" ||
    manifest === null ||
    !("syntheticFixture" in manifest) ||
    manifest.syntheticFixture !== input.syntheticFixture ||
    !("fixtureId" in manifest) ||
    manifest.fixtureId !== input.fixtureId ||
    !("providerRegistry" in manifest) ||
    manifest.providerRegistry !== "synthetic-only" ||
    !("fullAppRoutes" in manifest) ||
    manifest.fullAppRoutes !== true
  ) {
    throw new Error(
      "Full isolated production-route fixture is a prerequisite for the browser journey",
    );
  }
  const observations: Observation[] = [];
  let overflow = false;
  const record = (name: string, data?: Record<string, unknown>) => {
    if (observations.length === 20_000) {
      overflow = true;
      return;
    }
    observations.push({ name, at: performance.now(), ...(data === undefined ? {} : { data }) });
  };
  const origin = location.origin;
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  const requests = new Set<AbortController>();
  globalThis.fetch = async (request, options) => {
    const destination = new URL(
      request instanceof Request ? request.url : String(request),
      location.href,
    );
    if (destination.origin !== origin)
      throw new Error("Synthetic browser fixture refused external HTTP");
    const controller = new AbortController();
    requests.add(controller);
    const callerSignal =
      options?.signal ?? (request instanceof Request ? request.signal : undefined);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal;
    record("http.request", { path: destination.pathname });
    try {
      const response = await originalFetch(request, { ...options, signal, redirect: "error" });
      record("http.response", { path: destination.pathname, status: response.status });
      return response;
    } finally {
      requests.delete(controller);
    }
  };
  const wireMetadata = (data: unknown) => {
    if (typeof data !== "string" || data.length > 262144) return {};
    try {
      const frame = decodeFrameJson(data);
      if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return {};
      const values = frame as Record<string, unknown>;
      const payload =
        typeof values.payload === "object" && values.payload !== null
          ? (values.payload as Record<string, unknown>)
          : {};
      return {
        id: values.id,
        requestId: values.requestId,
        tag: values.tag ?? values._tag,
        commandId: payload.commandId,
        threadId: payload.threadId,
      };
    } catch {
      return {};
    }
  };
  const connections = new Set<WebSocket>();
  class ObservedWebSocket extends originalWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const destination = new URL(String(url), location.href);
      if (destination.host !== location.host || !["ws:", "wss:"].includes(destination.protocol))
        throw new Error("Synthetic browser fixture refused a non-local WebSocket");
      super(url, protocols);
      connections.add(this);
      record("socket.construct");
      this.addEventListener("open", () => record("socket.open"));
      this.addEventListener("message", (event) => {
        record("socket.frame.received", {
          ...wireMetadata(event.data),
          bytes:
            typeof event.data === "string" ? new TextEncoder().encode(event.data).byteLength : null,
        });
      });
      this.addEventListener("close", () => {
        connections.delete(this);
        record("socket.close");
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]) {
      record("socket.send", {
        ...wireMetadata(data),
        bytes: typeof data === "string" ? new TextEncoder().encode(data).byteLength : null,
      });
      super.send(data);
    }
  }
  globalThis.WebSocket = ObservedWebSocket;
  const stateStops = new Map<string, () => void>();
  const observed = new Set<string>();
  const pendingFrames = new Set<number>();
  const inspectVisible = () => {
    for (const probe of input.visibleProbes) {
      if (observed.has(probe.name)) continue;
      const element = document.querySelector<HTMLElement>(probe.selector);
      if (
        !element ||
        element.getClientRects().length === 0 ||
        (probe.text !== undefined && !element.textContent?.includes(probe.text)) ||
        element.getAttribute("aria-disabled") === "true" ||
        (element instanceof HTMLButtonElement && element.disabled)
      )
        continue;
      record(`dom.observed:${probe.name}`);
      const frame = requestAnimationFrame(() => {
        pendingFrames.delete(frame);
        if (element.isConnected && element.getClientRects().length > 0)
          record(`dom.visible-frame:${probe.name}`);
      });
      pendingFrames.add(frame);
      observed.add(probe.name);
    }
  };
  const mutations = new MutationObserver(inspectVisible);
  mutations.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
  });
  const action = (event: Event) => {
    const element =
      event.target instanceof Element
        ? event.target.closest("button,[role=button],form,[contenteditable],textarea")
        : null;
    record(`browser.action:${event.type}`, {
      label: element?.getAttribute("aria-label")?.slice(0, 80) ?? null,
      tag: element?.tagName ?? null,
    });
  };
  for (const event of ["click", "submit", "keydown"])
    document.addEventListener(event, action, true);
  const performanceEntries: Array<{ name: string; start: number; duration: number }> = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (performanceEntries.length < 4096)
        performanceEntries.push({
          name: entry.entryType,
          start: entry.startTime,
          duration: entry.duration,
        });
    }
  });
  observer.observe({ entryTypes: ["navigation", "resource", "longtask", "paint"] });
  record("main.import.start", { navigationTimeOrigin: performance.timeOrigin });
  try {
    const main = await import("../../main.tsx");
    record("main.import.completed");
    await main.startup;
    record("main.startup.completed");
    inspectVisible();
  } catch (error) {
    stop();
    throw error;
  }

  const [{ appAtomRegistry }, { environmentShell }, { environmentThreadDetails }, Option] =
    await Promise.all([
      import("../../rpc/atomRegistry"),
      import("../../state/shell"),
      import("../../state/threads"),
      import("effect/Option"),
    ]).catch((error: unknown) => {
      stop();
      throw error;
    });
  const environmentId = EnvironmentId.make(input.environmentId);
  stateStops.set(
    "shell",
    appAtomRegistry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (state) => {
        record("state.shell.observed", {
          status: state.status,
          snapshotSequence: Option.isSome(state.snapshot)
            ? state.snapshot.value.snapshotSequence
            : null,
          threads: Option.isSome(state.snapshot) ? state.snapshot.value.threads.length : 0,
        });
      },
      { immediate: true },
    ),
  );
  // Root calls this when it opens/switches the actual UI thread. The added
  // subscription is diagnostic load shared by matched BASE/CANDIDATE runs.
  function observeThread(id: string) {
    stateStops.get("thread")?.();
    stateStops.set(
      "thread",
      appAtomRegistry.subscribe(
        environmentThreadDetails.stateAtom({ environmentId, threadId: ThreadId.make(id) }),
        (state) => {
          const projection = Option.getOrNull(state.data);
          record("state.thread.observed", {
            threadId: id,
            status: state.status,
            history: state.history,
            runIds: projection?.runs.map((run) => ({ id: run.id, status: run.status })) ?? [],
            visibleItems: projection?.visibleTurnItems.length ?? 0,
            messages: projection?.messages.length ?? 0,
          });
        },
        { immediate: true },
      ),
    );
  }

  // Date has one-second precision. These are interval bounds on server minus
  // browser epoch, not a midpoint asserted as truth. All journey durations stay
  // on browser performance.now; ROOT retains RTT and these raw endpoints.
  async function clockOffset() {
    const before = Date.now();
    const beforeMonotonic = performance.now();
    const response = await fetch(`${origin}/api/orchestration/shell`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) },
    });
    await response.arrayBuffer();
    const after = Date.now();
    const date = response.headers.get("date");
    const server = date === null ? Number.NaN : Date.parse(date);
    record("clock.offset-bounds", {
      before,
      after,
      roundTripMilliseconds: performance.now() - beforeMonotonic,
      status: response.status,
      lowerMilliseconds: Number.isFinite(server) ? server - after : null,
      upperMilliseconds: Number.isFinite(server) ? server + 1000 - before : null,
      source:
        "HTTP Date second-resolution response header; application delivery clocks remain separate",
    });
  }
  function stop() {
    mutations.disconnect();
    observer.disconnect();
    for (const stopState of stateStops.values()) stopState();
    stateStops.clear();
    for (const event of ["click", "submit", "keydown"])
      document.removeEventListener(event, action, true);
    for (const frame of pendingFrames) cancelAnimationFrame(frame);
    pendingFrames.clear();
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
    for (const request of requests) request.abort();
    requests.clear();
    for (const socket of connections) socket.close(1000, "qualification finished");
    connections.clear();
  }
  return {
    clockOffset,
    observeThread,
    mark: record,
    readback: async () => (await fetch("/__qualification/readback", { cache: "no-store" })).json(),
    finish: async () => {
      const response = await fetch("/__qualification/finish", { method: "POST" });
      stop();
      return response.ok;
    },
    stop,
    snapshot: () => ({
      observations: [...observations],
      performanceEntries: [...performanceEntries],
      overflow,
      clock: "browser-local performance.now milliseconds",
      evidenceLevel: "actual main startup, DOM and real socket observations",
      unavailable:
        "State observers report runtime atom application separately from DOM/frame observation. No React commit-duration hook or native-provider startup measurement; dispatch/receipt must be correlated with server event/effect evidence.",
    }),
  };
}
