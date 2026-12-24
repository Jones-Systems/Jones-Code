import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../../test/render";
import "../sidebarAppearance/sidebarAppearance.workstreams.css";
import { createSidebarDragAutoScroll } from "./sidebarDragAutoScroll";

function fixture(options?: { nativeDrag?: boolean }) {
  const viewport = document.createElement("div");
  viewport.dataset.slot = "scroll-area-viewport";
  viewport.style.cssText = "position:fixed;top:100px;left:0;width:240px;height:300px;overflow:auto";
  const source = document.createElement("div");
  source.style.height = "20000px";
  viewport.append(source);
  document.body.append(viewport);
  viewport.scrollTop = 500;
  const onScroll = vi.fn();
  const scroll = createSidebarDragAutoScroll(source, onScroll, options);
  return {
    viewport,
    onScroll,
    scroll,
    [Symbol.dispose]() {
      scroll.dispose();
      viewport.remove();
    },
  };
}

describe("sidebar drag edge scrolling", () => {
  it("keeps scrolling beneath a stationary pointer and refreshes the insertion target", () => {
    using _timers = fakeTimers();
    using f = fixture();
    const point = { x: 120, y: 105 };
    f.scroll.move(point);
    vi.advanceTimersByTime(200);
    expect(f.viewport.scrollTop).toBeLessThan(450);
    expect(f.onScroll).toHaveBeenCalledWith(point);
    const top = f.viewport.scrollTop;
    vi.advanceTimersByTime(200);
    expect(f.viewport.scrollTop).toBeLessThan(top - 40);
    f.scroll.move({ x: 120, y: 395 });
    const bottomStart = f.viewport.scrollTop;
    vi.advanceTimersByTime(200);
    expect(f.viewport.scrollTop).toBeGreaterThan(bottomStart + 40);
  });

  it.each([
    { name: "center", point: { x: 120, y: 250 } },
    { name: "composer", point: { x: 400, y: 105 } },
  ])("stops immediately when the pointer moves to the $name", ({ point }) => {
    using _timers = fakeTimers();
    using f = fixture();
    f.scroll.move({ x: 120, y: 105 });
    vi.advanceTimersByTime(200);
    expect(f.viewport.scrollTop).toBeLessThan(480);
    f.scroll.move(point);
    const top = f.viewport.scrollTop;
    vi.advanceTimersByTime(200);
    expect(f.viewport.scrollTop).toBe(top);
  });

  it.each([
    { name: "above", near: 135, edge: 100, past: 60, far: 0, sign: -1 },
    { name: "below", near: 365, edge: 400, past: 440, far: 600, sign: 1 },
  ])("keeps gaining speed as the pointer goes farther $name the list", (at) => {
    using _timers = fakeTimers();
    using f = fixture();
    const distances = [at.near, at.edge, at.past, at.far].map((y) => {
      f.scroll.dispose();
      f.viewport.scrollTop = 10_000;
      f.scroll.move({ x: 120, y });
      vi.advanceTimersByTime(500);
      return (f.viewport.scrollTop - 10_000) * at.sign;
    });
    expect(distances[0]).toBeGreaterThan(0);
    expect(distances[1]).toBeGreaterThan(distances[0]! * 2);
    expect(distances[2]).toBeGreaterThan(distances[1]! * 1.2);
    expect(distances[3]).toBeGreaterThan(distances[2]! * 1.2);
    // The old limit was 600 pixels a second, or 300 here.
    expect(distances[3]).toBeGreaterThan(1500);
  });

  it("moves in even steps while the browser also scrolls a native drag", () => {
    using _timers = fakeTimers();
    using f = fixture({ nativeDrag: true });
    f.viewport.scrollTop = 10_000;
    f.scroll.move({ x: 120, y: 105 });
    vi.advanceTimersByTime(600);
    const steps = Array.from({ length: 10 }, (_, index) => {
      const before = f.viewport.scrollTop;
      if (index % 2 === 0) f.viewport.scrollTop -= 15;
      vi.advanceTimersToNextFrame();
      return before - f.viewport.scrollTop;
    });
    expect(Math.min(...steps)).toBeGreaterThan(0);
    expect(Math.max(...steps) - Math.min(...steps)).toBeLessThanOrEqual(2);
  });

  it("does not jump when cards above the view are taller than their estimate", async () => {
    using f = fixture();
    const style = document.createElement("style");
    style.textContent = `@layer utilities {
      [data-jones-sidebar-card] { content-visibility: auto; contain-intrinsic-size: auto 78px; }
    }`;
    const cards = Array.from({ length: 300 }, () => {
      const card = document.createElement("div");
      card.dataset.jonesSidebarCard = "";
      const content = document.createElement("div");
      content.style.height = "98px";
      card.append(content);
      return card;
    });
    f.viewport.replaceChildren(style, ...cards);
    f.viewport.scrollTop = 15_000;
    // Offscreen cards take their estimated height once the browser has rendered a frame.
    for (let frame = 0; frame < 3; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const estimated = f.viewport.scrollHeight;
    const top = f.viewport.getBoundingClientRect().top;
    const visible = cards.find((card) => card.getBoundingClientRect().top >= top)!;

    using _timers = fakeTimers();
    f.scroll.move({ x: 120, y: 105 });
    const moves = Array.from({ length: 10 }, () => {
      const before = visible.getBoundingClientRect().top;
      vi.advanceTimersToNextFrame();
      return visible.getBoundingClientRect().top - before;
    });
    expect(f.viewport.scrollHeight).toBeGreaterThan(estimated + 1000);
    expect(Math.min(...moves)).toBeGreaterThan(0);
    expect(Math.max(...moves)).toBeLessThan(40);
    f.scroll.dispose();
    expect(f.viewport.hasAttribute("data-jones-drag-scrolling")).toBe(false);
  });

  it("follows a wheel scroll made during a pointer drag", () => {
    using _timers = fakeTimers();
    using f = fixture();
    f.viewport.scrollTop = 10_000;
    f.scroll.move({ x: 120, y: 105 });
    vi.advanceTimersByTime(200);
    f.viewport.scrollTop = 5000;
    vi.advanceTimersToNextFrame();
    expect(f.viewport.scrollTop).toBeLessThan(5000);
    expect(f.viewport.scrollTop).toBeGreaterThan(4900);
  });

  it("cancels its pending frame on release or cancellation", () => {
    using _timers = fakeTimers();
    using f = fixture();
    f.scroll.move({ x: 120, y: 105 });
    f.scroll.dispose();
    vi.advanceTimersByTime(200);
    expect(f.viewport.scrollTop).toBe(500);
    expect(f.onScroll).not.toHaveBeenCalled();
  });
});
