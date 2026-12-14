// User-level scene SDK for Jones PR visuals.
//
// A scene drives the real application (`AppRoot`, real router, real stylesheet) against the
// in-process fake environment, then asks this SDK for frames. Frames are never taken from a
// component in isolation. The browser side of the contract lives here; the Node side
// (viewport, stable screenshot, atomic writes) is registered by `vite.visuals.config.ts`.
import { commands, page, type Locator } from "vite-plus/test/browser";

import type { VisualSeed } from "./envAdapter";
import { mountApp, type MountedApp } from "./mountApp";

export type VisualSide = "before" | "after";
export type VisualTheme = "dark" | "light";
/**
 * `captured`: the frame shows the feature. `anchored`: the feature is absent on this side, so
 * the frame shows the healthy surrounding view and `anchorLabel` says what is missing.
 * `not_in_base`: the base has nothing to show; no PNG exists and the runner pairs it head-only.
 */
export type VisualFrameStatus = "captured" | "anchored" | "not_in_base";

/**
 * Playwright's device scale factor for every run. vite.visuals.config.ts configures the same
 * value, which it cannot import from here; `prepare` verifies the page really runs at it.
 */
const VISUAL_DEVICE_SCALE_FACTOR = 2;
export const SIDE_RESULT_SCHEMA = "jones-pr-visual-side-result/v1";

export interface VisualViewport {
  readonly width: number;
  readonly height: number;
}

export interface SideResultEnvironment {
  readonly chromiumVersion: string;
  readonly dpr: number;
  readonly locale: string;
  readonly timezone: string;
}

export interface CapturedFrameRecord {
  readonly frameId: string;
  readonly scenarioId: string;
  readonly baseFrameKey: string;
  readonly title: string;
  readonly theme: VisualTheme;
  readonly renderedTheme: VisualTheme;
  readonly viewport: VisualViewport;
  readonly status: VisualFrameStatus;
  /** Why the feature is absent (`anchored`, `not_in_base`); null for a `captured` frame. */
  readonly anchorLabel: string | null;
  /** Null when no PNG was written (`not_in_base`). */
  readonly relativePngPath: string | null;
  readonly sha256: string | null;
  readonly bytes: number | null;
  /** Pixel dimensions of the PNG, not CSS pixels. */
  readonly width: number | null;
  readonly height: number | null;
  readonly stabilityAttempts: number;
  /** Seed inputs this revision's fake environment could not honor. */
  readonly ignoredSeedFields: ReadonlyArray<string>;
}

export interface SideResult {
  readonly schema: typeof SIDE_RESULT_SCHEMA;
  readonly side: VisualSide;
  readonly revisionSha: string;
  readonly environment: SideResultEnvironment;
  readonly frames: ReadonlyArray<CapturedFrameRecord>;
}

/** Validated `JONES_PR_VISUALS_*` environment, read in the Node process. */
export interface VisualsEnv {
  readonly outDir: string;
  readonly side: VisualSide;
  /** Empty means every registered scene. */
  readonly scenarios: ReadonlyArray<string>;
  readonly themes: ReadonlyArray<VisualTheme>;
  readonly revisionSha: string;
}

export interface VisualsPrepareInput extends VisualViewport {
  readonly theme: VisualTheme;
}

export interface VisualsPrepareResult {
  readonly chromiumVersion: string;
  readonly dpr: number;
}

export interface VisualsCaptureInput {
  readonly frameId: string;
  /** Viewport in CSS pixels; a whole-viewport capture must come out at this size times `dpr`. */
  readonly viewport: VisualViewport;
  readonly dpr: number;
  /** Capture this element of the app document instead of the viewport. */
  readonly selector?: string;
  readonly maxAttempts?: number;
}

export interface VisualsCaptureResult {
  readonly relativePngPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly stabilityAttempts: number;
}

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.visuals.config.ts. Reads and validates the JONES_PR_VISUALS_* variables. */
    visualsEnv: () => Promise<VisualsEnv>;
    visualsPrepare: (input: VisualsPrepareInput) => Promise<VisualsPrepareResult>;
    visualsCapture: (input: VisualsCaptureInput) => Promise<VisualsCaptureResult>;
    visualsWriteSideResult: (payload: SideResult) => Promise<void>;
  }
}

/** A CSS selector evaluated in the app document, or a Vitest locator. */
export type VisualProbe = string | Locator;

export interface CaptureOptions {
  readonly title: string;
  /** Capture this element instead of the whole viewport. */
  readonly selector?: string;
}

export interface AnchoredCaptureOptions extends CaptureOptions {
  /** Present on both sides; if it is missing on either, the scene fails. */
  readonly anchor: VisualProbe;
  /** The feature under test: required on the head side, optional on the base side. */
  readonly target: VisualProbe;
  /** Recorded as the frame's `anchorLabel` when the base side lacks `target`. */
  readonly absentOnBaseReason: string;
}

export interface PresentCaptureOptions extends CaptureOptions {
  /** The control the scene acts on. Required on the head side. */
  readonly target: VisualProbe;
  readonly absentOnBaseReason: string;
  /**
   * Performs the interaction and waits for its result; the SDK captures the frame afterwards.
   * Runs only when `target` is present.
   */
  readonly actAndCapture: () => Promise<void>;
}

export interface VisualSceneContext {
  readonly side: VisualSide;
  readonly theme: VisualTheme;
  readonly scenarioId: string;
  readonly frames: ReadonlyArray<CapturedFrameRecord>;
  /** Set by `prepare`. */
  readonly environment: SideResultEnvironment | null;
  /** Sizes the viewport and emulates the run's color scheme; must precede `mountApp`. */
  prepare(input: VisualViewport & { readonly theme?: VisualTheme }): Promise<void>;
  /** Mounts the real application against `seed` at the seed's route. */
  mountApp(seed: VisualSeed): Promise<MountedApp>;
  isVisible(probe: VisualProbe, timeoutMs?: number): Promise<boolean>;
  waitForVisible(
    probe: VisualProbe,
    options: { readonly label: string; readonly timeoutMs?: number },
  ): Promise<Element>;
  /**
   * Polls `read` until it returns something truthy and returns that, or fails after the
   * timeout. Scenes use this instead of `vi.waitFor` and `expect.element`: while the clock is
   * frozen those advance fake time on every poll, so what a frame shows would depend on how
   * many polls the machine happened to need.
   */
  waitUntil<T>(
    label: string,
    read: () => T | null | undefined | false,
    options?: { readonly timeoutMs?: number },
  ): Promise<T>;
  /** Lets asynchronous rendering (highlighting, fonts, layout) land before a capture. */
  settle(ms?: number): Promise<void>;
  capture(key: string, options: CaptureOptions): Promise<CapturedFrameRecord>;
  captureAnchored(key: string, options: AnchoredCaptureOptions): Promise<CapturedFrameRecord>;
  captureWhenPresent(key: string, options: PresentCaptureOptions): Promise<CapturedFrameRecord>;
}

export interface VisualScene {
  readonly id: string;
  readonly title: string;
  run(ctx: VisualSceneContext): Promise<void>;
}

export type SceneContextHandle = VisualSceneContext & AsyncDisposable;

// How long a head-side target may take to appear, and how long the base side waits before it
// concludes a feature is absent. The base wait is short because absence is the common case.
const ANCHOR_TIMEOUT_MS = 20_000;
const HEAD_TARGET_TIMEOUT_MS = 20_000;
const BASE_TARGET_SETTLE_MS = 1_200;
const FRAME_KEY = /^[a-z0-9][a-z0-9-]*$/;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function isRendered(element: Element): boolean {
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function firstRendered(probe: VisualProbe): Element | null {
  const candidates =
    typeof probe === "string" ? Array.from(document.querySelectorAll(probe)) : probe.elements();
  return candidates.find(isRendered) ?? null;
}

async function waitForRendered(probe: VisualProbe, timeoutMs: number): Promise<Element | null> {
  // performance.now is not faked by the synthetic clock, which only freezes Date.
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const element = firstRendered(probe);
    if (element !== null) return element;
    if (performance.now() >= deadline) return null;
    await sleep(40);
  }
}

function describeProbe(probe: VisualProbe): string {
  return typeof probe === "string" ? probe : String(probe);
}

function renderedTheme(): VisualTheme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function readEnvironment(chromiumVersion: string): SideResultEnvironment {
  return {
    chromiumVersion,
    dpr: window.devicePixelRatio,
    locale: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function createSceneContext(init: {
  readonly side: VisualSide;
  readonly theme: VisualTheme;
  readonly scenarioId: string;
}): SceneContextHandle {
  const { side, theme, scenarioId } = init;
  const frames: CapturedFrameRecord[] = [];
  const usedKeys = new Set<string>();
  let viewport: VisualViewport | null = null;
  let environment: SideResultEnvironment | null = null;
  let mounted: MountedApp | null = null;

  // A declaration, so TypeScript narrows after a guarded call.
  function fail(message: string): never {
    throw new Error(`[${scenarioId} / ${theme} / ${side}] ${message}`);
  }

  function assertHealthy(label: string) {
    if (mounted === null) fail(`${label}: the app is not mounted.`);
    const container = mounted.container;
    const text = container.textContent ?? "";
    if (container.childElementCount === 0 || text.trim().length === 0) {
      fail(`${label}: the React root is empty.`);
    }
    // The router's root error UI; a crashed render would otherwise be photographed as evidence.
    if (/Something went wrong\./.test(document.body.textContent ?? "")) {
      fail(`${label}: the app is showing its error screen.`);
    }
  }

  async function settleLayout() {
    await document.fonts.ready;
    await nextFrame();
    await nextFrame();
  }

  async function captureFrame(
    key: string,
    options: CaptureOptions & {
      readonly status: VisualFrameStatus;
      readonly anchorLabel: string | null;
    },
  ): Promise<CapturedFrameRecord> {
    if (!FRAME_KEY.test(key)) fail(`frame key "${key}" must be kebab-case (a-z, 0-9, "-").`);
    if (usedKeys.has(key)) fail(`frame key "${key}" was already captured in this scene.`);
    if (viewport === null || environment === null) fail("ctx.prepare() must run before a capture.");
    usedKeys.add(key);
    const baseFrameKey = `${scenarioId}--${key}`;
    const frameId = `${baseFrameKey}--${theme}`;
    const rendered = renderedTheme();
    const ignoredSeedFields = mounted?.ignoredSeedFields ?? [];
    const common = {
      frameId,
      scenarioId,
      baseFrameKey,
      title: options.title,
      theme,
      renderedTheme: rendered,
      viewport,
      status: options.status,
      anchorLabel: options.anchorLabel,
      ignoredSeedFields,
    };

    if (options.status === "not_in_base") {
      const record: CapturedFrameRecord = {
        ...common,
        relativePngPath: null,
        sha256: null,
        bytes: null,
        width: null,
        height: null,
        stabilityAttempts: 0,
      };
      frames.push(record);
      return record;
    }

    assertHealthy(`frame ${key}`);
    if (rendered !== theme) {
      fail(`frame ${key}: requested the ${theme} theme but the document rendered ${rendered}.`);
    }
    await settleLayout();
    const result = await commands.visualsCapture({
      frameId,
      viewport,
      dpr: VISUAL_DEVICE_SCALE_FACTOR,
      ...(options.selector === undefined ? {} : { selector: options.selector }),
    });
    const record: CapturedFrameRecord = { ...common, ...result };
    frames.push(record);
    return record;
  }

  const context: VisualSceneContext = {
    side,
    theme,
    scenarioId,
    get frames() {
      return frames;
    },
    get environment() {
      return environment;
    },

    async prepare(input) {
      if (input.theme !== undefined && input.theme !== theme) {
        fail(`prepare() asked for the ${input.theme} theme inside a ${theme} run.`);
      }
      // Node side first: it sizes Playwright's page and emulates the color scheme. The tester
      // iframe is then sized to match, so a whole-viewport capture is exactly this size.
      const prepared = await commands.visualsPrepare({
        width: input.width,
        height: input.height,
        theme,
      });
      await page.viewport(input.width, input.height);
      await nextFrame();
      await nextFrame();
      const observed = readEnvironment(prepared.chromiumVersion);
      if (observed.dpr !== VISUAL_DEVICE_SCALE_FACTOR) {
        fail(`devicePixelRatio is ${observed.dpr}; frames need ${VISUAL_DEVICE_SCALE_FACTOR}.`);
      }
      if (window.innerWidth !== input.width || window.innerHeight !== input.height) {
        fail(
          `the tester viewport is ${window.innerWidth}x${window.innerHeight}, expected ${input.width}x${input.height}.`,
        );
      }
      viewport = { width: input.width, height: input.height };
      environment = observed;
    },

    async mountApp(seed) {
      if (viewport === null) fail("ctx.prepare() must run before ctx.mountApp().");
      if (mounted !== null) fail("the app is already mounted in this scene.");
      mounted = await mountApp({ seed, theme });
      return mounted;
    },

    async isVisible(probe, timeoutMs = BASE_TARGET_SETTLE_MS) {
      return (await waitForRendered(probe, timeoutMs)) !== null;
    },

    async waitForVisible(probe, { label, timeoutMs = ANCHOR_TIMEOUT_MS }) {
      const element = await waitForRendered(probe, timeoutMs);
      if (element === null) {
        fail(`${label} did not become visible within ${timeoutMs}ms (${describeProbe(probe)}).`);
      }
      return element;
    },

    async waitUntil(label, read, { timeoutMs = ANCHOR_TIMEOUT_MS } = {}) {
      // performance.now and setTimeout are real: the synthetic clock only freezes Date.
      const deadline = performance.now() + timeoutMs;
      let lastError: unknown;
      for (;;) {
        try {
          const value = read();
          if (value) return value;
          lastError = undefined;
        } catch (error) {
          lastError = error;
        }
        if (performance.now() >= deadline) {
          const cause = lastError instanceof Error ? `: ${lastError.message}` : ".";
          fail(`${label} did not happen within ${timeoutMs}ms${cause}`);
        }
        await sleep(50);
      }
    },

    async settle(ms = 400) {
      await sleep(ms);
      await settleLayout();
    },

    capture(key, options) {
      return captureFrame(key, { ...options, status: "captured", anchorLabel: null });
    },

    async captureAnchored(key, options) {
      const anchor = await waitForRendered(options.anchor, ANCHOR_TIMEOUT_MS);
      if (anchor === null) {
        fail(
          `frame ${key}: the anchor ${describeProbe(options.anchor)} is missing on the ${side} side, so the view cannot be trusted.`,
        );
      }
      const present = await waitForRendered(
        options.target,
        side === "after" ? HEAD_TARGET_TIMEOUT_MS : BASE_TARGET_SETTLE_MS,
      );
      if (present === null && side === "after") {
        fail(`frame ${key}: ${describeProbe(options.target)} is missing on the head side.`);
      }
      return captureFrame(key, {
        title: options.title,
        ...(options.selector === undefined ? {} : { selector: options.selector }),
        status: present === null ? "anchored" : "captured",
        anchorLabel: present === null ? options.absentOnBaseReason : null,
      });
    },

    async captureWhenPresent(key, options) {
      const present = await waitForRendered(
        options.target,
        side === "after" ? HEAD_TARGET_TIMEOUT_MS : BASE_TARGET_SETTLE_MS,
      );
      if (present === null) {
        if (side === "after") {
          fail(`frame ${key}: ${describeProbe(options.target)} is missing on the head side.`);
        }
        return captureFrame(key, {
          title: options.title,
          status: "not_in_base",
          anchorLabel: options.absentOnBaseReason,
        });
      }
      await options.actAndCapture();
      return captureFrame(key, {
        title: options.title,
        ...(options.selector === undefined ? {} : { selector: options.selector }),
        status: "captured",
        anchorLabel: null,
      });
    },
  };

  return Object.assign(context, {
    async [Symbol.asyncDispose]() {
      const current = mounted;
      mounted = null;
      await current?.dispose();
    },
  });
}
