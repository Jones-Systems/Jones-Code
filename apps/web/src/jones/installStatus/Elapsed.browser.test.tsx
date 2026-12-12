import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import "../../index.css";
import { Elapsed } from "./Elapsed";

const epoch = Date.parse("2026-11-10T12:00:00Z");
const text = (container: HTMLElement) => container.querySelector("[data-elapsed]")?.textContent;

describe("Elapsed", () => {
  it("counts host time with the host clock's skew and ticks each second", async () => {
    using _clock = fakeTimers({ now: epoch });
    // The host clock runs 5 minutes ahead of this client. A step that started 90 host-seconds
    // ago reads 1:30 here, not 6:30 and not a negative time.
    const skewMs = 5 * 60_000;
    await using screen = await render(<Elapsed since={epoch + skewMs - 90_000} skewMs={skewMs} />, {
      router: false,
    });
    expect(text(screen.container)).toBe("1:30");
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(text(screen.container)).toBe("1:31");
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(text(screen.container)).toBe("1:32");
    // A delayed tick must catch up to wall time even when the browser misses a second.
    vi.setSystemTime(epoch + 3_000);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(text(screen.container)).toBe("1:34");
  });

  it("switches to hours after an hour", async () => {
    using _clock = fakeTimers({ now: epoch });
    await using screen = await render(
      <Elapsed since={epoch - (2 * 3600 + 5 * 60 + 7) * 1000} skewMs={0} />,
      { router: false },
    );
    expect(text(screen.container)).toBe("2:05:07");
  });
});
