import * as NodeCrypto from "node:crypto";

const A = "http://127.0.0.1:43773";
const B = "http://127.0.0.1:43774";
const REQUEST_CLASSES = new Set([
  "document",
  "stylesheet",
  "image",
  "media",
  "font",
  "script",
  "texttrack",
  "xhr",
  "fetch",
  "eventsource",
  "websocket",
  "manifest",
  "other",
]);
// Only constant templates escape into diagnostics; IDs, queries and unknown paths never do.
const PATH_TEMPLATES = [
  [/^\/$/, "/"],
  [/^\/ws$/, "/ws"],
  [/^\/oauth\/token$/, "/oauth/token"],
  [/^\/api\/auth\/websocket-ticket$/, "/api/auth/websocket-ticket"],
  [/^\/api\/orchestration\/shell$/, "/api/orchestration/shell"],
  [/^\/api\/orchestration\/dispatch$/, "/api/orchestration/dispatch"],
  [/^\/api\/projects\/mutate$/, "/api/projects/mutate"],
  [/^\/api\/orchestration\/threads\/[^/]+$/, "/api/orchestration/threads/:threadId"],
  [
    /^\/api\/orchestration\/threads\/[^/]+\/commands\/[^/]+$/,
    "/api/orchestration/threads/:threadId/commands/:commandId",
  ],
  [
    /^\/api\/orchestration\/threads\/[^/]+\/provider-goal-state$/,
    "/api/orchestration/threads/:threadId/provider-goal-state",
  ],
  [
    /^\/api\/orchestration\/threads\/[^/]+\/attention$/,
    "/api/orchestration/threads/:threadId/attention",
  ],
  [
    /^\/api\/orchestration\/threads\/[^/]+\/transcript$/,
    "/api/orchestration/threads/:threadId/transcript",
  ],
  [
    /^\/api\/orchestration\/threads\/[^/]+\/bounded$/,
    "/api/orchestration/threads/:threadId/bounded",
  ],
  [
    /^\/api\/orchestration\/threads\/[^/]+\/history$/,
    "/api/orchestration/threads/:threadId/history",
  ],
];
// A serialization bound, never a wait or a qualification deadline.
const RELOAD_DIAGNOSTIC_BOUND_MS = 3_600_000;

function endpoint(value) {
  const url = new URL(value);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  return url;
}

function originClass(url) {
  if (["file:", "data:", "blob:"].includes(url.protocol)) return url.protocol.slice(0, -1);
  if (url.origin === A) return "A";
  if (url.origin === B) return "B";
  if (url.protocol === "t3code:" && url.hostname === "app") return "packaged";
  return "other";
}

function requestClass(request) {
  try {
    const value = request.resourceType();
    return REQUEST_CLASSES.has(value) ? value : "unavailable";
  } catch {
    return "unavailable";
  }
}

function endpointPathTemplate(url) {
  if (!["A", "B"].includes(originClass(url))) return "not-endpoint";
  for (const [pattern, template] of PATH_TEMPLATES) if (pattern.test(url.pathname)) return template;
  return "other";
}

export function assertCrossover(entries, expectedByGeneration) {
  const tickets = new Map();
  for (const entry of entries) {
    if (![A, B].includes(entry.origin)) throw new Error("renderer-unexpected-origin");
    const expected = expectedByGeneration[entry.generation];
    if (!expected?.a || !expected?.b || expected.a === expected.b)
      throw new Error("renderer-fingerprints-unbound");
    if (entry.authFp && entry.authFp !== expected[entry.origin === A ? "a" : "b"])
      throw new Error("renderer-credential-crossover");
    if (entry.ticketFp) {
      const previous = tickets.get(entry.ticketFp);
      if (previous && previous !== entry.origin) throw new Error("renderer-ticket-crossover");
      tickets.set(entry.ticketFp, entry.origin);
    }
  }
  return { ok: true };
}

export function assertPinRouting(entries, from, through, generation) {
  const pins = entries.filter(
    (entry) =>
      entry.sequence >= from &&
      entry.sequence < through &&
      entry.generation === generation &&
      entry.kind === "frame" &&
      entry.direction === "sent" &&
      entry.tag === "orchestration.dispatchCommand" &&
      entry.commandType === "thread.pin",
  );
  if (pins.length !== 1 || pins[0].origin !== B || !pins[0].threadMatch)
    throw new Error("pin-endpoint-mismatch");
  return { ok: true, count: pins.length, origin: B };
}

const CATALOG_PROBE_FAILURES = new Set(["catalog-credential-unbound", "catalog-unreadable"]);

/**
 * Runs in the renderer through page.evaluate, so it may use only its argument and page globals.
 * A direct link pairs with the device key when its host can renew the session; that credential
 * is stored under directDpopCredentials and sent as `DPoP <accessToken>`. Otherwise it is a
 * bearer credential sent as `Bearer <token>`. Exactly one stored credential may bind the route.
 */
export async function catalogCredentialProbe({ keyBytes, environmentId, origin }) {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const fp = async (text) =>
    Array.from(
      new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))),
    )
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 16);
  const bridge = globalThis.desktopBridge;
  const a = await bridge?.getLocalEnvironmentBearerToken?.();
  const raw = await bridge?.getConnectionCatalogSnapshot?.();
  if (typeof a !== "string" || !a || typeof raw !== "string")
    return { failure: "catalog-credential-unbound" };
  let bound;
  try {
    const document = JSON.parse(raw);
    const id = `bearer:${environmentId}:${origin}`;
    const targets = document.targets.filter(
      (target) =>
        target.connectionId === id &&
        target.environmentId === environmentId &&
        target._tag === "BearerConnectionTarget",
    );
    const profiles = document.profiles.filter(
      (profile) =>
        profile.connectionId === id &&
        profile.environmentId === environmentId &&
        profile._tag === "BearerConnectionProfile" &&
        new URL(profile.httpBaseUrl).origin === origin &&
        new URL(profile.wsBaseUrl).host === new URL(origin).host &&
        new URL(profile.wsBaseUrl).protocol === "ws:",
    );
    const bearer = document.credentials.filter((entry) => entry.connectionId === id);
    const dpop = (document.directDpopCredentials ?? []).filter(
      (entry) => entry.connectionId === id,
    );
    const credential =
      bearer.length + dpop.length === 1 ? (bearer[0] ?? dpop[0]).credential : undefined;
    const authorization =
      bearer.length === 1 &&
      credential?._tag === "BearerConnectionCredential" &&
      typeof credential.token === "string" &&
      credential.token
        ? `Bearer ${credential.token}`
        : dpop.length === 1 &&
            credential?._tag === "DpopConnectionCredential" &&
            typeof credential.accessToken === "string" &&
            credential.accessToken
          ? `DPoP ${credential.accessToken}`
          : null;
    if (targets.length !== 1 || profiles.length !== 1 || authorization === null)
      return { failure: "catalog-credential-unbound" };
    bound = {
      authorization,
      disabled: document.disabledEnvironmentIds.includes(environmentId),
    };
  } catch {
    return { failure: "catalog-unreadable" };
  }
  return {
    a: await fp(`Bearer ${a}`),
    b: await fp(bound.authorization),
    target: true,
    profile: true,
    credential: true,
    disabled: bound.disabled,
  };
}

export class EndpointTrace {
  #key;
  #threadId;
  #entries = [];
  #sequence = 0;
  #generation = -1;
  #detach = [];
  #pending = new Map();
  #failure = null;
  #expected = {};
  #limit;
  #localAssetRequests = 0;
  #drainTimeoutMs;
  #incomplete = false;
  #pendingAtTimeout = null;
  #pendingDiagnosticsAtTimeout = null;
  #closedBeforeHeaders = 0;
  #sealed = false;
  #disposed = false;
  #diagnosticNow;
  #diagnosticLast = null;
  #diagnosticClockFailed = false;
  #lifecycle = null;

  constructor(
    threadId,
    {
      key = NodeCrypto.randomBytes(32),
      limit = 5000,
      drainTimeoutMs = 1000,
      diagnosticNow = () => performance.now(),
    } = {},
  ) {
    if (
      key.length !== 32 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 5000 ||
      !Number.isInteger(drainTimeoutMs) ||
      drainTimeoutMs < 1 ||
      drainTimeoutMs > 1000
    )
      throw new Error("invalid-trace-bounds");
    this.#key = Buffer.from(key);
    this.#threadId = threadId;
    this.#limit = limit;
    this.#drainTimeoutMs = drainTimeoutMs;
    this.#diagnosticNow = diagnosticNow;
  }

  fingerprint(value) {
    if (this.#sealed) throw new Error(this.#failure ?? "renderer-trace-disposed");
    return NodeCrypto.createHmac("sha256", this.#key).update(value).digest("hex").slice(0, 16);
  }
  get generation() {
    return this.#generation;
  }
  get entries() {
    return structuredClone(this.#entries).sort((a, b) => a.sequence - b.sequence);
  }
  mark() {
    return this.#sequence;
  }

  #diagnosticTime() {
    if (this.#diagnosticClockFailed) return null;
    try {
      const value = this.#diagnosticNow();
      if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= Number.MAX_SAFE_INTEGER &&
        (this.#diagnosticLast === null || value >= this.#diagnosticLast)
      ) {
        this.#diagnosticLast = value;
        return value;
      }
    } catch {
      // Unavailable diagnostics must not change header observation or the qualification result.
    }
    this.#diagnosticClockFailed = true;
    return null;
  }

  observeReload(work) {
    // Both endpoints of the delta use this trace's Node clock, not browser or wall-clock time.
    // The marker is the invocation boundary; it is not a browser navigation timestamp.
    if (!this.#sealed && this.#lifecycle && !this.#lifecycle.detached) {
      if (this.#lifecycle.reloadStart !== null) this.#lifecycle.multipleReloads = true;
      else this.#lifecycle.reloadStart = { t: this.#diagnosticTime() };
    }
    return work();
  }

  #reloadTiming(metadata) {
    let state = "reload-unmarked";
    let requestObservedRelativeToReloadStartMs = null;
    const reload = metadata.lifecycle.reloadStart;
    if (metadata.lifecycle.multipleReloads) state = "multiple-reloads";
    else if (reload !== null) {
      if (this.#diagnosticClockFailed || reload.t === null || metadata.observedAt === null)
        state = "clock-unavailable";
      else {
        const delta = metadata.observedAt - reload.t;
        if (Number.isFinite(delta) && Math.abs(delta) <= RELOAD_DIAGNOSTIC_BOUND_MS) {
          state = "observed";
          requestObservedRelativeToReloadStartMs = delta;
        } else state = "out-of-range";
      }
    }
    return Object.freeze({ state, requestObservedRelativeToReloadStartMs });
  }

  #reserve() {
    if (this.#sealed) return null;
    if (this.#sequence >= this.#limit) {
      this.#failure ??= "renderer-trace-overflow";
      return null;
    }
    return { sequence: this.#sequence++, generation: this.#generation, t: performance.now() };
  }

  attach(page) {
    if (this.#sealed) throw new Error(this.#failure ?? "renderer-trace-disposed");
    this.detach();
    this.#generation++;
    const lifecycle = {
      pageClosed: false,
      detached: false,
      reloadStart: null,
      multipleReloads: false,
    };
    this.#lifecycle = lifecycle;
    const requests = new WeakMap();
    this.#detach.push(() => {
      lifecycle.detached = true;
    });
    const listen = (emitter, event, fn) => {
      emitter.on(event, fn);
      this.#detach.push(() => emitter.off(event, fn));
    };
    listen(page, "close", () => {
      if (!this.#sealed) lifecycle.pageClosed = true;
    });
    for (const [event, field] of [
      ["requestfinished", "requestFinished"],
      ["requestfailed", "requestFailed"],
    ]) {
      listen(page, event, (request) => {
        const metadata = requests.get(request);
        if (!this.#sealed && metadata) metadata[field] = true;
      });
    }
    // Chromium reports a request's sent headers only once it has a response, so a held long-poll
    // keeps them pending. A request that answered, finished or failed has them; the drain waits
    // for those alone.
    listen(page, "response", (response) => {
      let request;
      try {
        request = response.request();
      } catch {
        if (!this.#sealed) this.#failure ??= "renderer-network-unobservable";
        return;
      }
      const metadata = requests.get(request);
      if (!this.#sealed && metadata) metadata.responded = true;
    });
    listen(page, "request", (request) => {
      const slot = this.#reserve();
      if (!slot) return;
      const metadata = {
        ...slot,
        originClass: "other",
        observedAt: this.#diagnosticTime(),
        requestClass: requestClass(request),
        pathTemplate: "unavailable",
        headerState: "pending",
        responded: false,
        requestFinished: false,
        requestFailed: false,
        lifecycle,
      };
      requests.set(request, metadata);
      let authFp;
      try {
        const url = endpoint(request.url());
        metadata.originClass = originClass(url);
        metadata.pathTemplate = endpointPathTemplate(url);
        // The headers the page set, available when the request starts. Desktop's main-process
        // header policy removes headers and adds none, so these carry the credential the renderer
        // chose. Every request is fingerprinted here, including one whose answer never arrives.
        const auth = request.headers().authorization;
        authFp = auth ? this.fingerprint(auth) : null;
        // ElectronProtocol.ts serves packaged assets at t3code://app, outside HTTP endpoints.
        const packagedAsset = url.protocol === "t3code:" && url.hostname === "app";
        if ((packagedAsset || ["file:", "data:", "blob:"].includes(url.protocol)) && !auth) {
          this.#localAssetRequests++;
        } else {
          this.#entries.push({
            ...slot,
            kind: "request",
            method: request.method(),
            origin: url.origin,
            pathname: url.pathname,
            authFp,
          });
        }
      } catch {
        metadata.headerState = "rejected";
        requests.delete(request);
        this.#failure ??= "renderer-network-unobservable";
        return;
      }
      const pending = (async () => {
        const headers = await request.allHeaders();
        if (this.#sealed) return;
        metadata.headerState = "resolved";
        const auth = headers.authorization;
        // The sent headers must carry the credential already fingerprinted from the page's.
        if ((auth ? this.fingerprint(auth) : null) !== authFp)
          this.#failure ??= "renderer-header-mismatch";
      })().catch((error) => {
        if (this.#sealed) return;
        if (metadata.headerState === "pending") metadata.headerState = "rejected";
        // A closed page has no sent headers left to read; its page-set credential was checked above.
        if (lifecycle.pageClosed || error?.name === "TargetClosedError") {
          this.#closedBeforeHeaders++;
          return;
        }
        this.#failure ??= "renderer-network-unobservable";
      });
      this.#pending.set(pending, metadata);
      // EventEmitter ignores this receipt; injected observers can await terminal bookkeeping.
      return pending.finally(() => {
        this.#pending.delete(pending);
        requests.delete(request);
      });
    });
    listen(page, "websocket", (socket) => {
      try {
        const url = endpoint(socket.url());
        const origin = url.origin;
        const ticket = url.searchParams.get("wsTicket");
        const slot = this.#reserve();
        if (!slot) return;
        if (!ticket) this.#failure ??= "renderer-network-unobservable";
        this.#entries.push({
          ...slot,
          kind: "websocket",
          origin,
          pathname: url.pathname,
          ticketFp: ticket ? this.fingerprint(ticket) : null,
        });
        for (const [event, direction] of [
          ["framesent", "sent"],
          ["framereceived", "received"],
        ]) {
          listen(socket, event, ({ payload }) => {
            const frameSlot = this.#reserve();
            if (!frameSlot) return;
            const frame = { ...frameSlot, kind: "frame", origin, direction };
            if (direction === "sent") {
              try {
                const value = JSON.parse(
                  typeof payload === "string" ? payload : payload.toString(),
                );
                if (value._tag === "Request") {
                  if (
                    typeof value.tag !== "string" ||
                    !/^[a-zA-Z0-9_.-]{1,128}$/.test(value.tag) ||
                    (value.payload?.type !== undefined &&
                      (typeof value.payload.type !== "string" ||
                        !/^[a-zA-Z0-9_.-]{1,128}$/.test(value.payload.type)))
                  ) {
                    this.#failure ??= "renderer-frame-unreadable";
                  } else {
                    frame.tag = value.tag;
                    frame.commandType = value.payload?.type ?? null;
                  }
                  frame.threadMatch = value.payload?.threadId === this.#threadId;
                }
              } catch {
                this.#failure ??= "renderer-frame-unreadable";
              }
            }
            this.#entries.push(frame);
          });
        }
        listen(socket, "close", () => {
          const closeSlot = this.#reserve();
          if (closeSlot) this.#entries.push({ ...closeSlot, kind: "close", origin });
        });
      } catch {
        if (!this.#sealed) this.#failure ??= "renderer-network-unobservable";
      }
    });
  }

  // Sent headers exist once a request answered, finished or failed; an unanswered one has none yet.
  #drainable() {
    const pending = [];
    for (const [promise, metadata] of this.#pending)
      if (metadata.responded || metadata.requestFinished || metadata.requestFailed)
        pending.push([promise, metadata]);
    return pending;
  }

  async flush() {
    if (this.#sealed) throw new Error(this.#failure ?? "renderer-trace-disposed");
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const drainable = this.#drainable();
          this.#incomplete = true;
          this.#pendingAtTimeout = drainable.length;
          if (this.#pendingDiagnosticsAtTimeout === null) {
            const now = performance.now();
            const samples = [];
            // Capture before timeout cleanup detaches the current page; retain no live references.
            for (const [, metadata] of drainable) {
              if (samples.length === 16) break;
              samples.push(
                Object.freeze({
                  sequence: metadata.sequence,
                  generation: metadata.generation,
                  originClass: metadata.originClass,
                  requestClass: metadata.requestClass,
                  pathTemplate: metadata.pathTemplate,
                  reloadTiming: this.#reloadTiming(metadata),
                  ageMs: Math.max(0, now - metadata.t),
                  headerState: metadata.headerState,
                  responded: metadata.responded,
                  requestFinished: metadata.requestFinished,
                  requestFailed: metadata.requestFailed,
                  pageClosed: metadata.lifecycle.pageClosed,
                  detached: metadata.lifecycle.detached,
                }),
              );
            }
            this.#pendingDiagnosticsAtTimeout = Object.freeze({
              currentGeneration: this.#generation,
              samples: Object.freeze(samples),
              omittedCount: drainable.length - samples.length,
              awaitingResponseCount: this.#pending.size - drainable.length,
            });
          }
          this.#sealed = true;
          this.#failure ??= "renderer-trace-drain-timeout";
          this.detach();
          reject(new Error(this.#failure));
        }, this.#drainTimeoutMs);
      });
      // Include observations answering during the drain without extending its deadline.
      for (let drainable = this.#drainable(); drainable.length; drainable = this.#drainable())
        await Promise.race([Promise.all(drainable.map(([promise]) => promise)), deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (this.#disposed) throw new Error(this.#failure ?? "renderer-trace-disposed");
    if (this.#failure) throw new Error(this.#failure);
  }

  async catalog(page, environmentId) {
    if (this.#sealed) throw new Error(this.#failure ?? "renderer-trace-disposed");
    const generation = this.#generation;
    const value = await page.evaluate(catalogCredentialProbe, {
      keyBytes: [...this.#key],
      environmentId,
      origin: B,
    });
    if (this.#sealed) throw new Error(this.#failure ?? "renderer-trace-disposed");
    // Errors thrown inside page.evaluate reach the scenario only as an opaque step failure.
    if (value?.failure !== undefined)
      throw new Error(
        CATALOG_PROBE_FAILURES.has(value.failure) ? value.failure : "catalog-unreadable",
      );
    if (generation !== this.#generation) throw new Error("catalog-generation-changed");
    const previous = this.#expected[generation];
    if (previous && (previous.a !== value.a || previous.b !== value.b))
      throw new Error("catalog-credential-changed");
    const first = this.#expected[0];
    if (first && first.b !== value.b) throw new Error("catalog-credential-changed");
    this.#expected[generation] = { a: value.a, b: value.b };
    return value;
  }

  async checkpoint() {
    await this.flush();
    return assertCrossover(this.entries, this.#expected);
  }
  summary() {
    const counts = {};
    for (const entry of this.#entries) {
      // Requests are recorded as they start, so another host's origin never reaches evidence.
      const origin = [A, B].includes(entry.origin) ? entry.origin : "other";
      const key = `${entry.generation} ${origin} ${entry.kind} ${entry.tag ?? ""}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return {
      count: this.#entries.length,
      localAssetRequests: this.#localAssetRequests,
      counts,
      fingerprints: structuredClone(this.#expected),
      failure: this.#failure,
      incomplete: this.#incomplete,
      pending: this.#pending.size,
      awaitingResponse: this.#pending.size - this.#drainable().length,
      closedBeforeHeaders: this.#closedBeforeHeaders,
      pendingAtTimeout: this.#pendingAtTimeout,
      drainTimeoutMs: this.#drainTimeoutMs,
      pendingDiagnosticsAtTimeout: structuredClone(this.#pendingDiagnosticsAtTimeout),
    };
  }
  detach() {
    for (const off of this.#detach.splice(0)) off();
  }
  dispose() {
    this.#sealed = true;
    this.#disposed = true;
    if (this.#pending.size) this.#incomplete = true;
    this.detach();
    this.#key.fill(0);
  }
}
