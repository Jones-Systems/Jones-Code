import { recordServerClock } from "@t3tools/client-runtime/clock";
import { act, fakeTimers, render as renderScreen, type Screen } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkQueueMetadata,
  WorkQueueMetadataResult,
} from "@t3tools/contracts/jones/workQueueMetadata";
import {
  QUEUE_REFRESH_LEAD_MS,
  QUEUE_RETRY_MS,
  WorkQueueMetadataPanel,
  type WorkQueueMetadataLoader,
} from "./WorkQueueMetadataPanel";

const environmentId = EnvironmentId.make("environment");
const TEST_NOW = Date.parse("2026-10-21T12:00:00Z");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("submitted work metadata", () => {
  let root: Screen;
  let renderDisposables: AsyncDisposableStack;
  let container: HTMLDivElement;
  const sample = (): WorkQueueMetadata => ({
    schema: "codex.t3-work-queue-metadata/v1",
    source: {
      queue_id: "queue",
      host_id: "host",
      environment_ref: "environment",
      exporter_instance_id: "worker",
    },
    observed_at_ms: vi.getMockedSystemTime()!.getTime(),
    snapshot_token: "a".repeat(64),
    coverage: "complete",
    authority_effect: "none",
    items: [
      {
        request_id: "request-legacy",
        workstream_id: "raw-legacy-id",
        canonical_binding: null,
        entry_kind: "ordinary",
        request_kind: "initial",
        lane: "normal",
        queue_state: "unknown",
        submitted_at_ms: null,
        target: null,
        dispatch_status: "unknown",
        native_command_status: null,
        finish_line: "not_tracked",
      },
      {
        request_id: "request-canonical",
        workstream_id: "exact-canonical-id",
        canonical_binding: {
          owner_id: "owner",
          server_generation: 1,
          registry_version: 2,
          membership_id: "membership",
          native_reference_id: "reference",
          source_instance_id: "instance",
          native_thread_id: "thread",
          authority_namespace: "namespace",
          store_generation: 1,
          expires_at: "2099-01-01T00:00:00Z",
        },
        entry_kind: "flexible",
        request_kind: "owner_followup",
        lane: "high",
        queue_state: "observed_terminal",
        submitted_at_ms: null,
        target: { host_id: "host", environment_ref: "environment", thread_id: "thread" },
        dispatch_status: "accepted",
        native_command_status: "accepted",
        finish_line: "not_tracked",
      },
    ],
  });
  async function setupFixture1() {
    const stack = new AsyncDisposableStack();
    renderDisposables = stack;
    stack.defer(async () => {
      await act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    try {
      stack.use(fakeTimers({ now: TEST_NOW }));
      container = document.createElement("div");
      document.body.append(container);
      root = renderDisposables.use(await renderScreen(null, { container, router: false }));

      return stack;
    } catch (error) {
      await stack.disposeAsync();
      throw error;
    }
  }

  /** Text a sighted user sees: the screen-reader-only announcement is excluded. */
  function visibleText() {
    const copy = container.cloneNode(true) as HTMLElement;
    for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
    return copy.textContent;
  }

  async function render(load: WorkQueueMetadataLoader, key = "environment-a") {
    await act(() =>
      root.rerender(<WorkQueueMetadataPanel environmentId={environmentId} key={key} load={load} />),
    );
  }
  const ready = (): WorkQueueMetadataResult => ({
    status: "ready",
    snapshot: sample(),
    expires_at_ms: vi.getMockedSystemTime()!.getTime() + 60_000,
  });
  it("states provenance in a closed disclosure and offers only a refresh", async () => {
    await using _fixture = await setupFixture1();
    await render(async () => ready());
    const details = [...container.querySelectorAll("details")];
    expect(details).toHaveLength(1);
    expect(details[0]!.open).toBe(false);
    await act(() => details[0]!.querySelector("summary")!.click());
    expect(details[0]!.open).toBe(true);
    const text = container.textContent;
    for (const value of [
      "Ready sample",
      "does not prove a handoff or completed work",
      "Coverage: complete",
      "2 requests in this sample",
      "Source: queue",
      "Host: host",
      "Environment: environment",
      "Exporter: worker",
      "Sampled",
    ]) {
      expect(text).toContain(value);
    }
    expect(container.querySelector("textarea,input,select,table")).toBeNull();
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Refresh queue",
    ]);
  });
  it("renders the caller's rows and publishes each committed result", async () => {
    await using _fixture = await setupFixture1();
    const onResult = vi.fn();
    const result = ready();
    await act(() =>
      root.rerender(
        <WorkQueueMetadataPanel
          environmentId={environmentId}
          load={async () => result}
          onResult={onResult}
        >
          <p>Supplied queue rows</p>
        </WorkQueueMetadataPanel>,
      ),
    );
    expect(container.textContent).toContain("Supplied queue rows");
    expect(onResult).toHaveBeenLastCalledWith(result, {
      wallMs: TEST_NOW + 60_000,
      monotonicMs: expect.any(Number),
    });
  });
  it.each(["partial", "stale"] as const)(
    "keeps %s rows visible with their sample status",
    async (status) => {
      await using _fixture = await setupFixture1();
      await render(async () => ({
        status,
        snapshot: { ...sample(), coverage: "partial" },
        expires_at_ms: vi.getMockedSystemTime()!.getTime() + 60_000,
      }));
      expect(container.textContent).toContain(
        status === "stale" ? "Stale sample" : "Partial sample",
      );
      expect(container.textContent).toContain("Coverage: partial");
      expect(visibleText()).toContain("Current queue may differ.");
      expect(container.textContent).toContain("2 requests in this sample");
    },
  );
  it.each([
    { status: "unconfigured", reason: "not_configured" },
    { status: "unavailable", reason: "future_sample" },
    { status: "unavailable", reason: "source_unavailable" },
  ] satisfies WorkQueueMetadataResult[])(
    "does not turn $reason into an empty queue",
    async (result) => {
      await using _fixture = await setupFixture1();
      await render(async () => result);
      expect(container.textContent).toContain(
        result.status === "unconfigured"
          ? "not configured"
          : result.reason === "future_sample"
            ? "the sample timestamp is in the future"
            : "the source cannot be read",
      );
      expect(container.textContent).not.toContain("requests in this sample");
      expect(container.textContent).not.toContain("Nothing in the queue");
    },
  );
  it("reads again shortly before the sample expires while visible", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const load = vi.fn(async () => ready());
    await render(load);
    expect(container.textContent).toContain("Ready sample");
    // A 60s sample is read again 5s early.
    await act(() => vi.advanceTimersByTimeAsync(QUEUE_REFRESH_LEAD_MS * 11 - 1));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Ready sample");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(load).toHaveBeenCalledTimes(3);
  });
  it.each([-3_600_000, 3_600_000])(
    "calibrates a server skew of %s ms before refreshing or expiring a sample",
    async (offset) => {
      await using _fixture = await setupFixture1();
      using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      recordServerClock(environmentId, {
        serverTimeMs: TEST_NOW + offset,
        requestedAtMs: TEST_NOW,
        receivedAtMs: TEST_NOW,
      });
      try {
        const cached: WorkQueueMetadataResult = {
          status: "ready",
          snapshot: { ...sample(), observed_at_ms: TEST_NOW + offset },
          expires_at_ms: TEST_NOW + offset + 60_000,
        };
        const load = vi.fn<WorkQueueMetadataLoader>().mockResolvedValue(cached);
        await render(load);
        expect(visibleText()).toContain("Ready sample");
        await act(() => vi.advanceTimersByTimeAsync(55_000));
        expect(load).toHaveBeenCalledTimes(2);
        expect(visibleText()).toContain("Ready sample");
        await act(() => vi.advanceTimersByTimeAsync(5_000));
        expect(visibleText()).toContain("Stale sample");
      } finally {
        recordServerClock(environmentId, {
          serverTimeMs: undefined,
          requestedAtMs: TEST_NOW,
          receivedAtMs: TEST_NOW,
        });
      }
    },
  );

  it("bounds an uncalibrated sample by its TTL and never renews the same sample", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const cached: WorkQueueMetadataResult = {
      status: "ready",
      snapshot: { ...sample(), observed_at_ms: TEST_NOW + 3_600_000 },
      expires_at_ms: TEST_NOW + 3_660_000,
    };
    const load = vi.fn<WorkQueueMetadataLoader>().mockResolvedValue(cached);
    await render(load);
    await act(() => vi.advanceTimersByTimeAsync(55_000));
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(visibleText()).toContain("Stale sample");
  });

  it("reads a quarter of a short sample's lifetime early", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const load = vi.fn<WorkQueueMetadataLoader>(async () => ({
      ...ready(),
      expires_at_ms: vi.getMockedSystemTime()!.getTime() + 8_000,
    }));
    await render(load);
    await act(() => vi.advanceTimersByTimeAsync(5_999));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("waits for expiry after an early read returns the same sample", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const cached = ready();
    const load = vi.fn<WorkQueueMetadataLoader>(async () => ({ ...cached }));
    await render(load);
    await act(() => vi.advanceTimersByTimeAsync(55_000));
    expect(load).toHaveBeenCalledTimes(2);
    // No read loop while the cached sample is still current.
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(load).toHaveBeenCalledTimes(2);
    expect(visibleText()).toContain("Ready sample");
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(3);
  });
  it("keeps the sample current while the early read is in flight and stale at expiry", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const slow = deferred<WorkQueueMetadataResult>();
    const load = vi
      .fn<WorkQueueMetadataLoader>()
      .mockResolvedValueOnce(ready())
      .mockReturnValueOnce(slow.promise);
    await render(load);
    await act(() => vi.advanceTimersByTimeAsync(55_000));
    expect(visibleText()).toContain("Ready sample");
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(visibleText()).toContain("Ready sample");
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(visibleText()).toContain("Stale sample");
    await act(() => slow.resolve(ready()));
    expect(visibleText()).toContain("Ready sample");
  });
  it("does not read while hidden and reads on return", async () => {
    await using _fixture = await setupFixture1();
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const load = vi.fn(async () => ready());
    await render(load);
    visibility.mockReturnValue("hidden");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(load).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Stale sample");
    visibility.mockReturnValue("visible");
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Ready sample");
    // A current sample is not read again on return.
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("resumes a missed early read when the page returns before expiry", async () => {
    await using _fixture = await setupFixture1();
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const load = vi.fn(async () => ready());
    await render(load);

    visibility.mockReturnValue("hidden");
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(55_000));
    expect(load).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(visibleText()).toContain("Ready sample");
    visibility.mockReturnValue("visible");
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    const readsOnReturn = load.mock.calls.length;

    await act(() => vi.advanceTimersByTimeAsync(3_001));
    expect(visibleText()).toContain("Ready sample");
    expect(load).toHaveBeenCalledTimes(2);
    expect(readsOnReturn).toBe(2);
  });
  it.each(["rejection", "source_unavailable"] as const)(
    "retries 30s after an immediate %s on tab return",
    async (failure) => {
      await using _fixture = await setupFixture1();
      using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const load = vi
        .fn<WorkQueueMetadataLoader>(async () => ready())
        .mockResolvedValueOnce(ready());
      if (failure === "rejection") {
        load
          .mockRejectedValueOnce(new Error("offline"))
          .mockRejectedValueOnce(new Error("offline"));
      } else {
        const unavailable = { status: "unavailable", reason: failure } as const;
        load.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(unavailable);
      }
      await render(load);
      await act(() => vi.advanceTimersByTimeAsync(55_000));
      expect(load).toHaveBeenCalledTimes(2);
      expect(visibleText()).toContain("Stale sample");

      visibility.mockReturnValue("hidden");
      await act(() => document.dispatchEvent(new Event("visibilitychange")));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(load).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue("visible");
      await act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(load).toHaveBeenCalledTimes(3);
      expect(visibleText()).toContain("Stale sample");

      await act(() => vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS - 1));
      expect(load).toHaveBeenCalledTimes(3);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(load).toHaveBeenCalledTimes(4);
      expect(visibleText()).toContain("Ready sample");
    },
  );
  it("does not loop on an already-stale sample", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const load = vi.fn<WorkQueueMetadataLoader>(async () => ({
      status: "stale",
      snapshot: sample(),
      expires_at_ms: vi.getMockedSystemTime()!.getTime() - 1_000,
    }));
    await render(load);
    expect(container.textContent).toContain("Stale sample");
    await act(() => vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS - 1));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS - 1));
    expect(load).toHaveBeenCalledTimes(2);
    // A failed or unavailable read waits the same fixed delay.
    load.mockRejectedValue(new Error("offline"));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(3);
    await act(() => vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS - 1));
    expect(load).toHaveBeenCalledTimes(3);
    load.mockResolvedValue({ status: "unconfigured", reason: "not_configured" });
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(4);
    // An unconfigured queue is not polled.
    await act(() => vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 4));
    expect(load).toHaveBeenCalledTimes(4);
  });
  it("does not start an automatic read while one is in flight", async () => {
    await using _fixture = await setupFixture1();
    using _visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const slow = deferred<WorkQueueMetadataResult>();
    const load = vi
      .fn<WorkQueueMetadataLoader>()
      .mockResolvedValueOnce(ready())
      .mockReturnValueOnce(slow.promise);
    await render(load);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Refreshing the queue sample");
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(QUEUE_RETRY_MS * 2));
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => slow.resolve(ready()));
    expect(container.textContent).toContain("Ready sample");
  });
  it("clears old data, aborts the old environment read and ignores its late result", async () => {
    await using _fixture = await setupFixture1();
    const oldRead = deferred<WorkQueueMetadataResult>();
    let oldSignal: AbortSignal | undefined;
    await render((signal) => {
      oldSignal = signal;
      return oldRead.promise;
    });
    await render(
      async () => ({ status: "unconfigured", reason: "not_configured" }),
      "environment-b",
    );
    expect(oldSignal?.aborted).toBe(true);
    await act(() => oldRead.resolve(ready()));
    expect(container.textContent).toContain("not configured");
    expect(container.textContent).not.toContain("requests in this sample");
  });
  it.each(["rejection", "source_unavailable"] as const)(
    "keeps the earlier sample and marks it stale after a %s refresh",
    async (failure) => {
      await using _fixture = await setupFixture1();
      const onFailedChange = vi.fn();
      const load = vi.fn<WorkQueueMetadataLoader>().mockResolvedValueOnce(ready());
      if (failure === "rejection") load.mockRejectedValueOnce(new Error("offline"));
      else load.mockResolvedValueOnce({ status: "unavailable", reason: failure });
      await act(() =>
        root.rerender(
          <WorkQueueMetadataPanel
            environmentId={environmentId}
            load={load}
            onFailedChange={onFailedChange}
          />,
        ),
      );
      expect(container.textContent).toContain("Ready sample");
      expect(onFailedChange).toHaveBeenLastCalledWith(false);
      await act(() => container.querySelector<HTMLButtonElement>("button")!.click());
      expect(container.textContent).toContain(
        "Refresh failed. The queue sample below is from an earlier read.",
      );
      expect(container.textContent).toContain("Stale sample");
      expect(container.textContent).not.toContain("Ready sample");
      expect(onFailedChange).toHaveBeenLastCalledWith(true);
    },
  );
  it("does not announce routine refreshes", async () => {
    await using _fixture = await setupFixture1();
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const load = vi.fn<WorkQueueMetadataLoader>(async () => ready());
    await render(load);
    const live = container.querySelectorAll('[role="status"]');
    expect(live).toHaveLength(1);
    const region = live[0]!;
    expect(region.textContent).toBe("");
    expect(container.textContent).toContain("Ready sample");
    const observer = new MutationObserver(() => undefined);
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    // Two automatic reads at expiry and one manual refresh change nothing that is announced.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(load).toHaveBeenCalledTimes(4);
    expect(observer.takeRecords()).toEqual([]);
    expect(region.textContent).toBe("");
    // The move to stale is announced once.
    visibility.mockReturnValue("hidden");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(region.textContent).toBe("The queue sample is stale. Current queue may differ.");
    visibility.mockReturnValue("visible");
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(region.textContent).toBe("");
    // A failed refresh is announced.
    load.mockRejectedValueOnce(new Error("offline"));
    await act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(region.textContent).toBe(
      "Refresh failed. The queue sample below is from an earlier read.",
    );
    observer.disconnect();
  });
  it("reports a failed first read without inventing a sample", async () => {
    await using _fixture = await setupFixture1();
    await render(async () => {
      throw new Error("offline");
    });
    expect(container.textContent).toContain("Queue metadata unavailable. Refresh to try again.");
    expect(container.textContent).not.toContain("sample ·");
  });
  it("distinguishes loading from an observed sample", async () => {
    await using _fixture = await setupFixture1();
    const read = deferred<WorkQueueMetadataResult>();
    await render(() => read.promise);
    expect(container.textContent).toContain("Loading queue metadata");
    expect(container.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
    await act(() =>
      read.resolve({
        status: "ready",
        snapshot: { ...sample(), items: [] },
        expires_at_ms: vi.getMockedSystemTime()!.getTime() + 60_000,
      }),
    );
    expect(container.textContent).not.toContain("Loading queue metadata");
    expect(container.textContent).toContain("Ready sample");
    expect(container.textContent).toContain("0 requests in this sample");
    expect(container.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
  });
  it.each(["partial", "stale"] as const)(
    "never describes an empty %s sample as current",
    async (status) => {
      await using _fixture = await setupFixture1();
      await render(async () => ({
        status,
        snapshot: {
          ...sample(),
          items: [],
          coverage: status === "partial" ? "partial" : "complete",
        },
        expires_at_ms: vi.getMockedSystemTime()!.getTime() + 60_000,
      }));
      expect(container.textContent).toContain(
        status === "stale" ? "Stale sample" : "Partial sample",
      );
      expect(visibleText()).toContain("Current queue may differ.");
    },
  );
});
