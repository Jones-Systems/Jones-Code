import PreviewImageContent from "../files/PreviewImageContent";
import "~/index.css";
import { act, render as renderTest, type Screen } from "../../../test/render";
import { createRef, type KeyboardEventHandler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { ZoomableImage, type ZoomableImageHandle } from "./ZoomableImage";

describe("image zoom interactions", () => {
  let gallery = vi.fn<KeyboardEventHandler<HTMLDivElement>>();
  let root: Screen;
  let container: HTMLDivElement;
  let resize: (entries: { contentRect: { width: number; height: number } }[]) => void;
  const handle = createRef<ZoomableImageHandle>();
  const region = () => container.querySelector<HTMLElement>('[role="region"]')!;
  const input = () => container.querySelector<HTMLInputElement>("input")!;
  const percent = () => container.querySelector('[aria-live="polite"]')!.textContent;
  const image = () => container.querySelector<HTMLImageElement>("img")!;
  const dispatch = async (target: Element, event: Event) =>
    await act(() => {
      target.dispatchEvent(event);
    });
  const click = async (target: Element, detail = 1) =>
    await dispatch(
      target,
      new MouseEvent("click", { bubbles: true, detail, clientX: 100, clientY: 50 }),
    );
  const key = async (target: Element, key: string) =>
    await dispatch(target, new KeyboardEvent("keydown", { bubbles: true, key }));
  const edit = async (value: string, commit = "Enter") => {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input(),
        value,
      );
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (commit === "blur") await dispatch(input(), new FocusEvent("focusout", { bubbles: true }));
    else await key(input(), commit);
  };
  const render = async (layout: "dialog" | "panel" = "dialog", src = "fixture.png") => {
    await act(
      async () =>
        await root.rerender(
          <div onKeyDown={gallery} data-zoom-fixture>
            <style>{`
              [data-zoom-fixture] [role="region"] {
                position: fixed !important;
                left: 0;
                top: 0;
                width: var(--fixture-width, 400px) !important;
                height: var(--fixture-height, 200px) !important;
                max-height: none !important;
                overflow: auto;
                scrollbar-width: none;
              }
              [data-zoom-fixture] img { display: block; max-width: none; }
            `}</style>
            <ZoomableImage
              key={src}
              ref={handle}
              src={src}
              name="Fixture"
              layout={layout}
              onError={() => {}}
            />
          </div>,
        ),
    );
    Object.defineProperties(image(), {
      naturalWidth: { value: 1000 },
      naturalHeight: { value: 500 },
    });
    await dispatch(image(), new Event("load"));
    if (layout === "panel") {
      await act(() => resize([{ contentRect: { width: 400, height: 200 } }]));
    }
  };

  async function setupTest(): Promise<AsyncDisposable> {
    let initialized = false;
    let ownedContainer: HTMLDivElement | undefined;
    async function cleanup() {
      const screen = initialized ? root : undefined;
      try {
        await act(() => screen?.unmount());
      } finally {
        try {
          await screen?.[Symbol.asyncDispose]();
        } finally {
          ownedContainer?.remove();
          vi.restoreAllMocks();
          vi.unstubAllGlobals();
        }
      }
    }
    try {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(
            private readonly callback: (
              entries: { target: Element; contentRect: { width: number; height: number } }[],
            ) => void,
          ) {}
          observe(target: Element) {
            resize = (entries) => {
              const size = entries[0]?.contentRect;
              if (size) {
                region().style.setProperty("--fixture-width", `${size.width}px`);
                region().style.setProperty("--fixture-height", `${size.height}px`);
              }
              this.callback(entries.map((entry) => ({ ...entry, target })));
            };
          }
          unobserve() {}
          disconnect() {}
        },
      );
      gallery = vi.fn<KeyboardEventHandler<HTMLDivElement>>();
      ownedContainer = container = document.createElement("div");
      document.body.append(container);
      root = await renderTest(null, { container: container, router: false });
      initialized = true;

      return { [Symbol.asyncDispose]: cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  it("counts rapid clicks, changes cursor, cycles with Enter and space, and resets on a new image", async () => {
    await using _fixture = await setupTest();
    await render("panel");
    for (const [index, percent] of [110, 120, 130, 140, 150, 100].entries()) {
      await click(image(), index + 1);
      expect(container.querySelector('[aria-live="polite"]')!.textContent).toBe(`${percent}% zoom`);
      expect(region().style.cursor).toBe(percent >= 150 ? "zoom-out" : "zoom-in");
    }
    await key(region(), "Enter");
    await key(region(), " ");
    expect(input().value).toBe("120");
    await render("dialog", "next.png");
    expect(percent()).toBe("100% zoom");
    expect(input()).toBeNull();
  });

  it("commits valid percentages, restores invalid entries, steps by ten points and resets", async () => {
    await using _fixture = await setupTest();
    await render("panel");
    await edit("245");
    expect(input().value).toBe("245");
    await edit("60", "blur");
    expect(input().value).toBe("60");
    for (const value of ["", "bad", "59", "801"]) {
      await edit(value);
      expect(input().value).toBe("60");
    }
    await click(container.querySelector('[aria-label="Zoom out"]')!);
    expect(input().value).toBe("60");
    await click(container.querySelector('[aria-label="Zoom in"]')!);
    expect(input().value).toBe("70");
    await key(region(), "+");
    expect(input().value).toBe("80");
    await key(region(), "-");
    expect(input().value).toBe("70");
    await key(region(), "0");
    expect(input().value).toBe("100");
    await edit("800");
    await click(container.querySelector('[aria-label="Zoom in"]')!);
    expect(input().value).toBe("800");
    await click(container.querySelector('[aria-label="Reset zoom to 100%"]')!);
    expect(input().value).toBe("100");
    gallery.mockClear();
    await key(input(), "ArrowRight");
    expect(gallery).not.toHaveBeenCalled();
  });

  it("hides dialog controls while wheel zoom stops at sixty percent and can zoom back in", async () => {
    // Pinch and Ctrl+scroll arrive as ctrlKey wheels and zoom; plain wheels pan natively.
    await using _fixture = await setupTest();
    await render("dialog");
    const fittedWidth = Number.parseFloat(image().style.width);
    expect(container.querySelector('[role="toolbar"]')).toBeNull();
    await dispatch(
      region(),
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: 10000,
        clientX: 100,
        clientY: 50,
      }),
    );
    expect(percent()).toBe("60% zoom");
    expect(Number.parseFloat(image().style.width)).toBeCloseTo(fittedWidth * 0.6);
    await dispatch(
      region(),
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: 10000,
      }),
    );
    expect(percent()).toBe("60% zoom");
    await dispatch(
      region(),
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -100,
      }),
    );
    expect(Number.parseFloat(image().style.width)).toBeGreaterThan(fittedWidth * 0.6);
    await key(region(), "0");
    expect(percent()).toBe("100% zoom");
  });

  it("fits the constrained panel, refits on resize, and keeps pointer-anchored wheel zoom and keyboard pan", async () => {
    await using _fixture = await setupTest();
    await render("panel");
    await act(() => resize([{ contentRect: { width: 400, height: 200 } }]));
    expect(image().style.width).toBe("400px");
    expect(image().style.height).toBe("200px");
    await click(image());
    expect(Number.parseFloat(image().style.width)).toBeCloseTo(440);
    expect(region().scrollLeft).toBeCloseTo(10);
    await act(() => resize([{ contentRect: { width: 400, height: 200 } }]));
    expect(input().value).toBe("110");
    expect(region().scrollLeft).toBeCloseTo(10);
    await dispatch(
      region(),
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -100,
        clientX: 100,
        clientY: 50,
      }),
    );
    expect(Number(input().value)).toBeGreaterThan(110);
    const before = region().scrollLeft;
    expect(handle.current!.pan("ArrowRight")).toBe(true);
    expect(region().scrollLeft).toBe(before + 40);
    await act(() => resize([{ contentRect: { width: 200, height: 120 } }]));
    expect(input().value).toBe("100");
    expect(image().style.width).toBe("200px");
    expect(image().style.height).toBe("100px");
  });

  it("fits actual size above eight times zoom and keeps imperative zoom and fit current", async () => {
    await using _fixture = await setupTest();
    await render("panel");
    await act(() => resize([{ contentRect: { width: 40, height: 20 } }]));
    await act(() => handle.current!.actualSize());
    expect(input().value).toBe("2500");
    expect(image().style.width).toBe("1000px");
    expect(handle.current!.pan("ArrowRight")).toBe(true);
    await act(() => handle.current!.zoomTo(1));
    expect(input().value).toBe("100");
    expect(handle.current!.pan("ArrowRight")).toBe(false);
    await act(() => resize([{ contentRect: { width: 200, height: 100 } }]));
    await act(() => handle.current!.actualSize());
    expect(input().value).toBe("500");
    expect(image().style.width).toBe("1000px");
  });

  it("leaves gallery arrows available without horizontal overflow and pans only while zoomed", async () => {
    await using _fixture = await setupTest();
    await render("dialog");
    await key(region(), "Enter");
    region().style.setProperty("--fixture-width", `${image().getBoundingClientRect().width}px`);
    const left = region().scrollLeft;
    expect(handle.current!.pan("ArrowRight")).toBe(false);
    expect(region().scrollLeft).toBe(left);
    region().style.setProperty("--fixture-height", "100px");
    const top = region().scrollTop;
    expect(handle.current!.pan("ArrowDown")).toBe(true);
    expect(region().scrollTop).toBe(top + 40);
    region().style.setProperty("--fixture-width", "200px");
    expect(handle.current!.pan("ArrowRight")).toBe(true);
    expect(region().scrollLeft).toBe(left + 40);
    await key(region(), "0");
    expect(handle.current!.pan("ArrowDown")).toBe(false);
  });

  it("suppresses the release click after a drag and shows grabbing only after movement", async () => {
    await using _fixture = await setupTest();
    await render("panel");
    await edit("150");
    region().setPointerCapture = vi.fn();
    region().hasPointerCapture = () => true;
    region().releasePointerCapture = vi.fn();
    const pointer = (type: string, x: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 50 });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "mouse" } });
      return event;
    };
    await dispatch(region(), pointer("pointerdown", 100));
    expect(region().style.cursor).toBe("zoom-out");
    const before = region().scrollLeft;
    await dispatch(region(), pointer("pointermove", 80));
    expect(region().style.cursor).toBe("grabbing");
    expect(region().scrollLeft).toBe(before + 20);
    await dispatch(region(), pointer("pointerup", 80));
    await click(image());
    expect(input().value).toBe("150");
    expect(region().style.cursor).toBe("zoom-out");
    await dispatch(region(), pointer("pointerdown", 100));
    await dispatch(region(), pointer("pointerup", 100));
    await click(image());
    expect(input().value).toBe("100");
  });
  it("derives the actual file-panel toolbar from the viewer across zoom and panel resize", async () => {
    await using _fixture = await setupTest();
    await act(() =>
      root.rerender(
        <div style={{ width: 432, height: 300, display: "flex", flexDirection: "column" }}>
          <PreviewImageContent
            src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1000' height='500'%3E%3C/svg%3E"
            name="Panel fixture"
          />
        </div>,
      ),
    );
    Object.defineProperties(image(), {
      naturalWidth: { value: 1000 },
      naturalHeight: { value: 500 },
    });
    await dispatch(image(), new Event("load"));
    await act(() => resize([{ contentRect: { width: 400, height: 200 } }]));
    expect(container.textContent).toContain("1,000 × 500");
    expect(input().value).toBe("100");
    expect(image().style.width).toBe("400px");
    await click(container.querySelector('[aria-label="Actual image size"]')!);
    expect(input().value).toBe("250");
    expect(image().style.width).toBe("1000px");
    await edit("150");
    expect(input().value).toBe("150");
    expect(image().style.width).toBe("600px");
    await act(() => resize([{ contentRect: { width: 200, height: 100 } }]));
    expect(input().value).toBe("100");
    expect(image().style.width).toBe("200px");
    await edit("invalid");
    expect(input().value).toBe("100");
    await edit("150junk");
    expect(input().value).toBe("100");
    await edit("");
    expect(input().value).toBe("100");
    await edit("9999");
    expect(input().value).toBe("800");
    expect(image().style.width).toBe("1600px");
    await edit("9999");
    expect(input().value).toBe("800");
    // Focusing the zoom input can scroll the image all the way to the right.
    region().scrollLeft = 0;
    const beforePan = region().scrollLeft;
    await key(region(), "ArrowRight");
    expect(region().scrollLeft).toBe(beforePan + 40);
    await click(container.querySelector('[aria-label="Fit image"]')!);
    await click(container.querySelector('[aria-label="Zoom in"]')!);
    expect(input().value).toBe("110");
    await click(container.querySelector('[aria-label="Fit image"]')!);
    expect(input().value).toBe("100");
  });

  it("keeps pinch zoom applied before the first panel measurement and resets on later resizes", async () => {
    await using _fixture = await setupTest();
    await act(() =>
      root.rerender(
        <div style={{ width: 500, height: 600, display: "flex", flexDirection: "column" }}>
          <PreviewImageContent
            src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1600' height='900'%3E%3C/svg%3E"
            name="Pinch before resize"
          />
        </div>,
      ),
    );
    Object.defineProperties(image(), {
      naturalWidth: { value: 1600 },
      naturalHeight: { value: 900 },
    });
    await dispatch(image(), new Event("load"));

    for (let step = 0; step < 2; step++) {
      const pinch = new WheelEvent("wheel", {
        deltaY: -25,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await dispatch(image(), pinch);
      expect(pinch.defaultPrevented).toBe(true);
    }

    // Initial panel measurement completes fit without discarding the user's pinch zoom.
    await act(() => resize([{ contentRect: { width: 468, height: 528 } }]));
    expect(input().value).toBe(String(Math.round(Math.E ** 0.5 * 100)));
    expect(Number.parseFloat(image().style.width)).toBeCloseTo(468 * Math.E ** 0.5, 0);

    // Subsequent panel resizes still refit back to 100%.
    await act(() => resize([{ contentRect: { width: 308, height: 528 } }]));
    expect(input().value).toBe("100");
    expect(Number.parseFloat(image().style.width)).toBeCloseTo(308, 0);
  });
});
