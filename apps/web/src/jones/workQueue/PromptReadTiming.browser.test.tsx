// Run real Prompts reads against one connected environment with scripted HTTP latency.
import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentNotRegisteredError,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  threadRegistrySnapshotFixture,
  threadRegistryWorkstreamsFixture,
  voiceReviewRecentFixture,
} from "@t3tools/client-runtime/voice-review/fixtures";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceReviewDraft, VoiceReviewRecentList } from "@t3tools/contracts/voiceReview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render as renderScreen, type Screen } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import "../../index.css";
import { environmentPresentations } from "../../state/presentation";
import { UnifiedQueuePage } from "./UnifiedQueuePage";

type Mode = "ok" | "hang" | "forbidden" | "unavailable";

const script = {
  latency: { list: 1_000, recent: 2_000, labels: 500 },
  registry: "ok" as Mode,
  recentMode: "ok" as Mode,
  workstreams: "ok" as Mode,
  drafts: [] as VoiceReviewDraft[],
  recent: null as VoiceReviewRecentList | null,
  calls: new Map<string, number>(),
};

const environmentId = EnvironmentId.make("prompt-timing");
const origin = "https://prompt-timing.invalid";
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Timing fixture",
  httpBaseUrl: origin,
  wsBaseUrl: "wss://prompt-timing.invalid",
});
const entry = { target, profile: Option.none(), enabled: true };
const entries = new Map([[environmentId, entry]]);
const presentation: EnvironmentPresentation = {
  entry,
  connection: { phase: "connected", error: null, traceId: null },
  serverConfig: null,
  refusedRouteIds: [],
};

function after(ms: number, answer: () => Response): Promise<Response> {
  return new Promise((resolve) =>
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests -- Scripted source latency on the test's fake clock.
    setTimeout(() => resolve(answer()), ms),
  );
}

function count(name: string) {
  script.calls.set(name, (script.calls.get(name) ?? 0) + 1);
}

function labelResponse(mode: Mode, value: unknown): Promise<Response> {
  switch (mode) {
    case "hang":
      return new Promise(() => undefined);
    case "forbidden":
      return after(200, () =>
        Response.json({ _tag: "VoiceReviewForbiddenError" }, { status: 403 }),
      );
    case "unavailable":
      return after(200, () =>
        Response.json({ _tag: "VoiceReviewUnavailableError" }, { status: 502 }),
      );
    case "ok":
      return after(script.latency.labels, () => Response.json(value));
  }
}

const fetchPromptSource: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.origin !== origin) throw new Error("Unexpected fixture origin");
  if (method === "POST" && url.pathname === `/api/voice-review/drafts/${held.id}/delete`) {
    count("delete");
    script.drafts = [];
    return Response.json({
      draft: { ...held, state: "deleted", revision: held.revision + 1, text: null },
      edit_handle: null,
    });
  }
  if (method !== "GET") throw new Error("Unexpected fixture request");
  switch (url.pathname) {
    case "/api/voice-review/drafts":
      count("list");
      return after(script.latency.list, () =>
        Response.json({
          server_now: voiceReviewRecentFixture.server_now,
          drafts: script.drafts,
        }),
      );
    case "/api/voice-review/recent":
      count("recent");
      if (script.recentMode !== "ok") return labelResponse(script.recentMode, null);
      return after(script.latency.recent, () =>
        script.recent === null
          ? Response.json({ _tag: "VoiceReviewUnavailableError" }, { status: 502 })
          : Response.json(script.recent),
      );
    case "/api/voice-review/registry/snapshot":
      count("registry");
      return labelResponse(script.registry, {
        ...threadRegistrySnapshotFixture,
        threads: [],
        partial: false,
        unavailable: [],
      });
    case "/api/voice-review/registry/workstreams":
      count("workstreams");
      return labelResponse(script.workstreams, {
        ...threadRegistryWorkstreamsFixture,
        workstreams: [],
      });
    case "/api/voice-review/settings":
      return after(300, () => new Response(null, { status: 404 }));
    default:
      if (url.pathname.endsWith("/send-options")) {
        return after(300, () => new Response(null, { status: 404 }));
      }
      throw new Error(`Unexpected fixture endpoint: ${url.pathname}`);
  }
};

const timingFixtureContext = Effect.gen(function* () {
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.none()),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId,
        label: target.label,
        httpBaseUrl: origin,
        target,
        socketUrl: target.wsBaseUrl,
        httpAuthorization: null,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  type RegistryService = EnvironmentRegistry.EnvironmentRegistry["Service"];
  const run: RegistryService["run"] = (id, effect) =>
    id === environmentId
      ? Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor)
      : Effect.fail(new EnvironmentNotRegisteredError({ environmentId: id }));
  // The connected fixture only serves commands. Catalog and presentation values are seeded below.
  const environmentRegistry = { run } as RegistryService;
  const http = yield* Layer.build(
    FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchPromptSource)),
    ),
  );
  return Context.add(http, EnvironmentRegistry.EnvironmentRegistry, environmentRegistry);
});

const held: VoiceReviewDraft = {
  ...voiceReviewRecentFixture.entries[1]!.draft,
  id: "timing-held",
  state: "held",
  remaining_ms: 180_000,
  routing_target: "Timing fixture",
  command_id: null,
};
const releasedEntry = (id: string) => {
  const base = voiceReviewRecentFixture.entries[0]!;
  return { ...base, command_id: id, draft: { ...base.draft, id, command_id: id } };
};
const recentList = (ids: readonly string[]): VoiceReviewRecentList => ({
  schema: "voice.recent-prompts/v1",
  server_now: voiceReviewRecentFixture.server_now,
  partial: false,
  unavailable: [],
  entries: ids.map(releasedEntry),
});

describe("Prompts read timing (synthetic latencies)", () => {
  let root: Screen;
  let container: HTMLElement;
  // Each test is one app session: shared reads live with its own atom registry.
  let registry: AtomRegistry.AtomRegistry;

  async function setup() {
    script.latency = { list: 1_000, recent: 2_000, labels: 500 };
    script.registry = "ok";
    script.recentMode = "ok";
    script.workstreams = "ok";
    script.drafts = [held];
    script.recent = recentList(["timing-sent"]);
    script.calls.clear();
    const seeded = { skipInitialRun: true };
    const fixtureRegistry = AtomRegistry.make({
      initialValues: [
        [connectionAtomRuntime.layer, Layer.effectContext(timingFixtureContext), seeded],
        [environmentCatalog.catalogValueAtom, { isReady: true, entries }, seeded],
        [environmentCatalog.networkStatusValueAtom, "online", seeded],
        [
          environmentPresentations.presentationsAtom,
          new Map([[environmentId, presentation]]),
          seeded,
        ],
      ],
    });
    registry = fixtureRegistry;
    // Hold the seeded values while the page closes and reopens during a test.
    registry.mount(connectionAtomRuntime);
    registry.mount(environmentCatalog.catalogValueAtom);
    registry.mount(environmentCatalog.networkStatusValueAtom);
    registry.mount(environmentPresentations.presentationsAtom);
    try {
      root = await renderScreen(null);
      container = root.container;
    } catch (error) {
      fixtureRegistry.dispose();
      throw error;
    }
    return {
      [Symbol.asyncDispose]: async () => {
        try {
          await root[Symbol.asyncDispose]();
        } finally {
          fixtureRegistry.dispose();
        }
      },
    };
  }
  const calls = (name: string) => script.calls.get(name) ?? 0;
  const pendingShown = () =>
    [...container.querySelectorAll('ul[aria-label^="Pending prompts:"] li')].some((row) =>
      row.textContent?.includes("Timing fixture"),
    );
  const queuedCount = () => {
    const match = / · (\d+)/.exec(container.querySelector("#queue-queued-tab")?.textContent ?? "");
    return match ? Number(match[1]) : null;
  };
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  /** Fake milliseconds until `predicate` holds, in 50 ms steps; Infinity past the limit. */
  async function timeUntil(predicate: () => boolean, limitMs = 60_000) {
    let elapsed = 0;
    while (!predicate()) {
      if (elapsed >= limitMs) return Infinity;
      await advance(50);
      elapsed += 50;
    }
    return elapsed;
  }
  const open = () =>
    act(async () =>
      root.rerender(
        <RegistryContext.Provider value={registry}>
          <UnifiedQueuePage />
        </RegistryContext.Provider>,
      ),
    );
  const close = () => act(async () => root.rerender(<p>Elsewhere</p>));
  const report = (scenario: string, values: Record<string, number>) =>
    console.info(`[prompt-read-timing] ${scenario} ${JSON.stringify(values)}`);

  /** Fake milliseconds from now until each predicate first holds; Infinity past the limit. */
  async function firstTimes(predicates: Record<string, () => boolean>, limitMs = 60_000) {
    const times: Record<string, number> = {};
    const names = Object.keys(predicates);
    let elapsed = 0;
    for (;;) {
      for (const name of names)
        if (times[name] === undefined && predicates[name]!()) times[name] = elapsed;
      if (names.every((name) => times[name] !== undefined) || elapsed >= limitMs) break;
      await advance(50);
      elapsed += 50;
    }
    for (const name of names) times[name] ??= Infinity;
    return times;
  }

  it("opens with one pending read and reopens from the last reads", async () => {
    await using _screen = await setup();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    const shown = { rows: pendingShown, queued: () => queuedCount() === 1 };
    await open();
    const cold = await firstTimes(shown);
    const coldListReads = calls("list");
    await close();
    await advance(20_000);
    const before = calls("list");
    await open();
    const reopen = await firstTimes(shown);
    const reopenListReads = calls("list") - before;
    report("open", {
      coldRows: cold.rows!,
      coldQueued: cold.queued!,
      coldListReads,
      reopenRows: reopen.rows!,
      reopenQueued: reopen.queued!,
      reopenListReads,
    });
    // One round trip to rows: the source check's read is the Pending view's first read.
    expect(cold.rows).toBeLessThanOrEqual(1_100);
    expect(coldListReads).toBe(1);
    // A reopened tab shows the last Queued read at once and reads Pending once.
    expect(reopen.queued).toBe(0);
    expect(reopen.rows).toBeLessThanOrEqual(1_100);
    expect(reopenListReads).toBe(1);
  });

  it("does not restore a confirmed deletion on immediate reopen while the next list is delayed", async () => {
    await using _screen = await setup();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    await open();
    expect(await timeUntil(pendingShown, 2_000)).toBeLessThan(2_000);
    const remove = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete prompt to Timing fixture before send"]',
      );
    expect(container.textContent).toContain(held.text);
    await act(() =>
      container
        .querySelector<HTMLButtonElement>('ul[aria-label^="Pending prompts:"] li button')!
        .click(),
    );
    script.latency.list = 10_000;
    await act(() => remove()!.click());
    await advance(50);
    expect(calls("delete")).toBe(1);
    expect(container.textContent).toContain("Deleted before send");
    await close();
    await open();
    for (const delay of [50, 3_000]) {
      await advance(delay);
      expect(pendingShown()).toBe(false);
      expect(container.textContent).not.toContain(held.text);
      expect(remove()).toBeNull();
      expect(container.querySelector('button[aria-label^="Send now"]')).toBeNull();
    }
    expect(calls("list")).toBeGreaterThan(1);
  });

  it("keeps Recent withdrawn through a timeout after a refusal until a successful read", async () => {
    await using _screen = await setup();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    await open();
    expect(await timeUntil(() => queuedCount() === 1, 5_000)).toBeLessThan(5_000);
    await act(() => container.querySelector<HTMLElement>("#queue-queued-tab")!.click());
    const text = "Keep the recent prompts readable.";
    const openPrompt = () => container.querySelector('ul[aria-label^="Queued prompts:"] li button');
    expect(container.textContent).toContain(text);
    expect(openPrompt()).not.toBeNull();
    script.recentMode = "forbidden";
    await advance(10_000);
    expect(container.textContent).not.toContain(text);
    expect(openPrompt()).toBeNull();
    script.recentMode = "hang";
    await advance(45_000);
    expect(calls("recent")).toBe(3);
    expect(container.textContent).not.toContain(text);
    expect(openPrompt()).toBeNull();
    script.recentMode = "ok";
    await advance(15_000);
    expect(container.textContent).toContain(text);
    expect(openPrompt()).not.toBeNull();
  });

  it("keeps recent prompts and release follow-up moving while the registry hangs", async () => {
    await using _screen = await setup();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    script.registry = "hang";
    await open();
    await timeUntil(pendingShown);
    await advance(30_000);
    const recentReadsIn30s = calls("recent");
    // The prompt leaves Pending (released elsewhere) and the source lists it as released.
    script.drafts = [];
    script.recent = recentList(["timing-sent", "timing-held"]);
    const releaseToQueued = await timeUntil(() => queuedCount() === 2, 30_000);
    report("hung-registry", { recentReadsIn30s, releaseToQueued });
    expect(recentReadsIn30s).toBeGreaterThanOrEqual(3);
    // The next Pending read (within 3 s, 1 s long) sees the release; one recent read (2 s)
    // shows it in Queued.
    expect(releaseToQueued).toBeLessThanOrEqual(6_500);
  });

  it.each(["forbidden", "unavailable"] as const)(
    "does not hammer a registry that answers %s",
    async (mode) => {
      await using _screen = await setup();
      using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      using _timers = fakeTimers();
      script.registry = mode;
      script.workstreams = mode;
      await open();
      await timeUntil(pendingShown);
      await advance(120_000);
      const registryReadsIn2min = calls("registry");
      const workstreamReadsIn2min = calls("workstreams");
      const recentReadsIn2min = calls("recent");
      report(`registry-${mode}`, {
        registryReadsIn2min,
        workstreamReadsIn2min,
        recentReadsIn2min,
      });
      // Refused: one read, then a five-minute hold. Transient: backoff up to 60 s.
      expect(registryReadsIn2min).toBe(mode === "forbidden" ? 1 : 4);
      expect(workstreamReadsIn2min).toBe(registryReadsIn2min);
      // Recent prompts keep their 10 s cadence regardless.
      expect(recentReadsIn2min).toBeGreaterThanOrEqual(12);
      expect(pendingShown()).toBe(true);
    },
  );
});
