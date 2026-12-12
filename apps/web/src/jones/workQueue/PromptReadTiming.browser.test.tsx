// Prompts read timing against scripted, synthetic source latencies. Only the command runner is
// replaced, so the real voice review hooks, the source probe and the Pending and Queued views run
// as in the app. Each scenario prints its measurements before asserting them.
import { act, fakeTimers, render as renderScreen, type Screen } from "../../../test/render";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import "../../index.css";
import type { VoiceReviewDraft, VoiceReviewRecentList } from "@t3tools/contracts";
import { voiceReviewRecentFixture } from "@t3tools/client-runtime/voice-review/fixtures";

type Mode = "ok" | "hang" | "forbidden" | "unavailable";

const script = vi.hoisted(() => ({
  latency: { list: 1_000, recent: 2_000, labels: 500 },
  registry: "ok" as Mode,
  workstreams: "ok" as Mode,
  drafts: [] as VoiceReviewDraft[],
  recent: null as VoiceReviewRecentList | null,
  calls: new Map<string, number>(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  const { AsyncResult } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const after = <A,>(ms: number, value: () => A) =>
    new Promise<A>((resolve) =>
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests -- Scripted source latency on each test's fake timers; no real time passes.
      setTimeout(() => resolve(value()), ms),
    );
  const ok = (ms: number, value: () => unknown) => after(ms, () => AsyncResult.success(value()));
  const fail = (ms: number, _tag: string) =>
    after(ms, () => AsyncResult.failure(Cause.fail({ _tag })));
  const labels = (mode: Mode, value: unknown) =>
    mode === "hang"
      ? new Promise(() => undefined)
      : mode === "forbidden"
        ? fail(200, "VoiceReviewForbiddenError")
        : mode === "unavailable"
          ? fail(200, "VoiceReviewUnavailableError")
          : ok(script.latency.labels, () => value);
  const answer = (label: string) => {
    switch (label) {
      case "web-voice-review:list":
        return ok(script.latency.list, () => ({
          server_now: script.drafts[0]?.server_now ?? new Date().toISOString(),
          drafts: script.drafts,
        }));
      case "web-voice-review:recent":
        return script.recent === null
          ? fail(script.latency.recent, "VoiceReviewUnavailableError")
          : ok(script.latency.recent, () => script.recent);
      case "web-voice-review:registry":
        return labels(script.registry, { threads: [], partial: false, unavailable: [] });
      case "web-voice-review:workstreams":
        return labels(script.workstreams, { workstreams: [] });
      case "web-voice-review:send-options":
      case "web-voice-review:hold-settings":
        return ok(300, () => null);
      default:
        return undefined;
    }
  };
  return {
    ...actual,
    runAtomCommand: ((registry, command, input, options) => {
      const label = command.label ?? "";
      const result = answer(label);
      if (result === undefined) return actual.runAtomCommand(registry, command, input, options);
      script.calls.set(label, (script.calls.get(label) ?? 0) + 1);
      return result;
    }) as typeof actual.runAtomCommand,
  };
});
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "alpha",
        label: "Alpha",
        entry: { enabled: true },
        connection: { phase: "connected" },
        serverConfig: {
          environment: { environmentId: "alpha", capabilities: { workQueueMetadata: true } },
        },
      },
    ],
  }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useBlocker: () => ({ status: "idle", reset: () => undefined, proceed: () => undefined }),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: false,
}));
vi.mock("../../components/ui/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/ui/sidebar")>()),
  SidebarInset: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("./useWorkQueueMetadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useWorkQueueMetadata")>()),
  useWorkQueueMetadata: () => async () => ({ status: "unconfigured", reason: "not_configured" }),
}));

import { UnifiedQueuePage } from "./UnifiedQueuePage";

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
  let container: HTMLDivElement;
  // Each test is one app session: shared reads live with its own atom registry.
  let registry: AtomRegistry.AtomRegistry;

  async function setup() {
    script.latency = { list: 1_000, recent: 2_000, labels: 500 };
    script.registry = "ok";
    script.workstreams = "ok";
    script.drafts = [held];
    script.recent = recentList(["timing-sent"]);
    script.calls.clear();
    registry = AtomRegistry.make();
    container = document.createElement("div");
    document.body.append(container);
    root = await renderScreen(null, { container, router: false });
    return {
      [Symbol.asyncDispose]: async () => {
        await act(async () => root.unmount());
        await root[Symbol.asyncDispose]();
        container.remove();
      },
    };
  }
  const calls = (name: string) => script.calls.get(`web-voice-review:${name}`) ?? 0;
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
