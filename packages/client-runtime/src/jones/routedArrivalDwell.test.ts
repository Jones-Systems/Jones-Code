import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createRoutedArrivalDwell, type ViewingRoutedArrival } from "./routedArrivalDwell.ts";
import { THREAD_READ_DWELL_MS } from "./threadReadDwell.ts";

describe("routed arrival dwell", () => {
  const view = (overrides: Partial<ViewingRoutedArrival> = {}): ViewingRoutedArrival => ({
    arrivalKey: "thread:workstream:1",
    visible: true,
    sessionGeneration: 1,
    onAcknowledge: () => {},
    ...overrides,
  });

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts with a new arrival on an already focused thread and ignores a quick tap", () => {
    const dwell = createRoutedArrivalDwell();
    const onAcknowledge = vi.fn();
    dwell.update(view({ arrivalKey: null, onAcknowledge }));
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS);
    dwell.update(view({ onAcknowledge }));
    vi.advanceTimersByTime(500);
    dwell.setVisible(false);
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS);
    expect(onAcknowledge).not.toHaveBeenCalled();
    dwell.setVisible(true);
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS - 1);
    expect(onAcknowledge).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    dwell.update(null);
    dwell.update(view({ onAcknowledge }));
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS);
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    dwell.dispose();
  });

  it("cancels on a missing arrival, a changed revision, and disposal", () => {
    const dwell = createRoutedArrivalDwell();
    const onAcknowledge = vi.fn();
    dwell.update(view({ onAcknowledge }));
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS - 1);
    dwell.update(view({ arrivalKey: null, onAcknowledge }));
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS);
    dwell.update(view({ onAcknowledge }));
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS - 1);
    const newer = vi.fn();
    dwell.update(view({ arrivalKey: "thread:workstream:2", onAcknowledge: newer }));
    vi.advanceTimersByTime(THREAD_READ_DWELL_MS - 1);
    expect(onAcknowledge).not.toHaveBeenCalled();
    expect(newer).not.toHaveBeenCalled();
    dwell.dispose();
    vi.advanceTimersByTime(1);
    expect(newer).not.toHaveBeenCalled();
  });

  it("retries a rejected acknowledgment on reconnect or reopen without looping on rollback", async () => {
    const dwell = createRoutedArrivalDwell();
    const onAcknowledge = vi
      .fn<() => Promise<{ accepted: boolean }>>()
      .mockImplementationOnce(async () => {
        dwell.update(view({ arrivalKey: null, onAcknowledge }));
        dwell.update(view({ onAcknowledge }));
        return { accepted: false };
      })
      .mockRejectedValueOnce(new Error("session expired"))
      .mockResolvedValue({ accepted: true });
    dwell.update(view({ onAcknowledge }));
    await vi.advanceTimersByTimeAsync(THREAD_READ_DWELL_MS * 2);
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    dwell.update(view({ onAcknowledge, sessionGeneration: 2 }));
    await vi.advanceTimersByTimeAsync(THREAD_READ_DWELL_MS * 2);
    expect(onAcknowledge).toHaveBeenCalledTimes(2);
    dwell.setVisible(false);
    dwell.setVisible(true);
    await vi.advanceTimersByTimeAsync(THREAD_READ_DWELL_MS);
    expect(onAcknowledge).toHaveBeenCalledTimes(3);
    dwell.update(view({ onAcknowledge, sessionGeneration: 3 }));
    await vi.advanceTimersByTimeAsync(THREAD_READ_DWELL_MS);
    expect(onAcknowledge).toHaveBeenCalledTimes(3);
    dwell.dispose();
  });
});
