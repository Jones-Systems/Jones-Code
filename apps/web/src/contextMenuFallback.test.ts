import { dismissContextMenu } from "./contextMenuFallback";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { showContextMenuFallback } from "./contextMenuFallback";

type FakeListener = (event: FakeDomEvent) => void;

class FakeDomEvent {
  defaultPrevented = false;

  constructor(
    readonly type: string,
    init: Record<string, unknown> = {},
  ) {
    Object.assign(this, init);
  }

  preventDefault() {
    this.defaultPrevented = true;
  }
}

class FakeElement {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  style: Record<string, string> & { cssText?: string } = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  className = "";
  disabled = false;
  focused = false;
  type = "";
  private textValue = "";
  private readonly listeners = new Map<string, FakeListener[]>();

  constructor(readonly tagName: string) {}

  get isConnected() {
    let current: FakeElement | null = this;
    while (current?.parent) {
      current = current.parent;
    }
    return current?.tagName === "body";
  }

  appendChild(child: FakeElement) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parent) {
      return;
    }
    const index = this.parent.children.indexOf(this);
    if (index >= 0) {
      this.parent.children.splice(index, 1);
    }
    this.parent = null;
  }

  addEventListener(type: string, listener: FakeListener) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const current = part.trim();
      if (current === ":focus-visible") return this.focused;
      if (current === '[contenteditable="true"]')
        return this.attributes.get("contenteditable") === "true";
      return this.tagName.toLowerCase() === current.toLowerCase();
    });
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (selector === "button:not(:disabled)" && child.tagName === "button" && !child.disabled)
        return child;
      const descendant = child.querySelector(selector);
      if (descendant) return descendant;
    }
    return null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  dispatchEvent(event: FakeDomEvent) {
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event);
    }
    return true;
  }

  focus() {
    const fakeDocument = document as unknown as FakeDocument;
    if (fakeDocument.activeElement === this) {
      return;
    }
    fakeDocument.activeElement?.blur();
    fakeDocument.activeElement = this;
    this.focused = true;
    this.dispatchEvent(new FakeDomEvent("focus"));
  }

  blur() {
    const fakeDocument = document as unknown as FakeDocument;
    if (fakeDocument.activeElement === this) {
      fakeDocument.activeElement = null;
    }
    this.focused = false;
    this.dispatchEvent(new FakeDomEvent("blur"));
  }

  set textContent(value: string) {
    this.textValue = value;
  }

  get textContent() {
    return `${this.textValue}${this.children.map((child) => child.textContent).join("")}`;
  }

  querySelectorAll(tagName: string): FakeElement[] {
    const matches: FakeElement[] = [];
    if (this.tagName === tagName) {
      matches.push(this);
    }
    for (const child of this.children) {
      matches.push(...child.querySelectorAll(tagName));
    }
    return matches;
  }

  getBoundingClientRect() {
    const left = Number.parseInt(this.style.left ?? "0", 10) || 0;
    const top = Number.parseInt(this.style.top ?? "0", 10) || 0;
    const width = this.tagName === "div" ? 180 : 140;
    const height = this.tagName === "div" ? 120 : 28;
    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
    };
  }
}

class FakeBody extends FakeElement {
  private html = "";

  constructor() {
    super("body");
  }

  set innerHTML(value: string) {
    this.html = value;
    this.children = [];
  }

  get innerHTML() {
    return this.html;
  }
}

class FakeDocument {
  body = new FakeBody();
  activeElement: FakeElement | null = null;
  private readonly listeners = new Map<string, FakeListener[]>();

  createElement(tagName: string) {
    return new FakeElement(tagName);
  }

  addEventListener(type: string, listener: FakeListener) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: FakeListener) {
    const existing = this.listeners.get(type);
    if (!existing) {
      return;
    }
    const index = existing.indexOf(listener);
    if (index >= 0) {
      existing.splice(index, 1);
    }
  }

  querySelectorAll(tagName: string) {
    return this.body.querySelectorAll(tagName);
  }
}

function findButton(label: string): FakeElement | undefined {
  return (document as unknown as FakeDocument)
    .querySelectorAll("button")
    .find((button) => button.textContent.includes(label));
}

beforeEach(() => {
  vi.stubGlobal("document", new FakeDocument());
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("window", {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal(
    "MouseEvent",
    class extends FakeDomEvent {
      constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init);
      }
    },
  );
  vi.stubGlobal(
    "KeyboardEvent",
    class extends FakeDomEvent {
      constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init);
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("showContextMenuFallback", () => {
  it("selects an enabled Stop and rejects a disabled Stop", async () => {
    const selection = showContextMenuFallback([
      { id: "stop-thread", label: "Stop thread", icon: "square" },
    ]);
    const button = findButton("Stop thread");
    expect(button).toBeTruthy();
    button?.dispatchEvent(new FakeDomEvent("click"));
    await expect(selection).resolves.toBe("stop-thread");

    const disabled = showContextMenuFallback([
      { id: "stop-thread", label: "Stop thread", icon: "square", disabled: true },
    ]);
    expect(findButton("Stop thread")?.disabled).toBe(true);
    findButton("Stop thread")?.dispatchEvent(new FakeDomEvent("click"));
    dismissContextMenu();
    await expect(disabled).resolves.toBeNull();
  });
  it("renders one separator between menu sections", async () => {
    const selectionPromise = showContextMenuFallback([
      { id: "rename", label: "Rename" },
      { id: "archive", label: "Archive", separatorBefore: true },
    ]);
    const separators = (document as unknown as FakeDocument)
      .querySelectorAll("div")
      .filter((element) => element.dataset.contextMenuSeparator === "true");

    expect(separators).toHaveLength(1);
    expect(separators[0]?.attributes.get("role")).toBe("separator");
    dismissContextMenu();
    await expect(selectionPromise).resolves.toBeNull();
  });

  it("resolves a clicked flat menu item", async () => {
    const selectionPromise = showContextMenuFallback([
      { id: "rename", label: "Rename" },
      { id: "delete", label: "Delete", destructive: true },
    ]);

    const renameButton = findButton("Rename");
    expect(renameButton).toBeTruthy();
    renameButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect(selectionPromise).resolves.toBe("rename");
  });

  it("ignores a click from the gesture that opened the menu", async () => {
    let enablePointerSelection: ((time: number) => void) | undefined;
    vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
      enablePointerSelection = callback;
      return 0;
    });

    const selectionPromise = showContextMenuFallback([{ id: "rename", label: "Rename" }]);
    const renameButton = findButton("Rename");

    renameButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    enablePointerSelection?.(0);
    renameButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect(selectionPromise).resolves.toBe("rename");
  });

  it("renders iconImage alongside the checked indicator for radio menu items", () => {
    const iconImage = "data:image/png;base64,iVBORw0KGgo=";
    void showContextMenuFallback([
      { id: "ws:alpha", label: "Alpha", checked: true, iconImage },
      { id: "ws:beta", label: "Beta", checked: false, iconImage },
    ]);

    const alpha = findButton("Alpha");
    const beta = findButton("Beta");
    const hasIconImage = (button: FakeElement | undefined) =>
      button?.children.some(
        (child) =>
          child.tagName.toLowerCase() === "img" &&
          (child as FakeElement & { src?: string }).src === iconImage,
      ) ?? false;
    expect(alpha?.attributes.get("aria-checked")).toBe("true");
    expect(hasIconImage(alpha)).toBe(true);
    expect(beta?.attributes.get("aria-checked")).toBe("false");
    expect(hasIconImage(beta)).toBe(true);
  });

  it("renders shortcut items right-aligned and dimmed as kbd elements", async () => {
    const selectionPromise = showContextMenuFallback([
      { id: "pin", label: "Pin thread", detail: "⇧⌘P", accelerator: "Shift+Command+P" },
      { id: "snooze:hour", label: "In 1 hour", detail: "3:00 PM" },
    ]);

    const pinButton = findButton("Pin thread");
    const pinShortcut = pinButton?.children.find((child) => child.tagName.toLowerCase() === "kbd");
    expect(pinButton?.attributes.get("aria-keyshortcuts")).toBe("Shift+Command+P");
    expect(pinButton?.attributes.get("aria-label")).toBe("Pin thread, ⇧⌘P");
    expect(pinShortcut?.textContent).toBe("⇧⌘P");
    expect(pinShortcut?.dataset.slot).toBe("menu-shortcut");
    expect(pinShortcut?.className).toContain("ms-auto");
    expect(pinShortcut?.className).toContain("text-secondary-label");
    expect(pinShortcut?.style.cssText).toContain("margin-inline-start:auto");

    const snoozeButton = findButton("In 1 hour");
    const snoozeDetail = snoozeButton?.children.find(
      (child) => child.dataset.slot === "menu-item-detail",
    );
    expect(snoozeButton?.attributes.get("aria-keyshortcuts")).toBeUndefined();
    expect(snoozeDetail?.tagName.toLowerCase()).toBe("span");
    expect(snoozeDetail?.textContent).toBe("3:00 PM");

    dismissContextMenu();
    await expect(selectionPromise).resolves.toBeNull();
  });
});
