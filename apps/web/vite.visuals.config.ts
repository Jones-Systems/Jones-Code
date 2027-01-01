// oxlint-disable effecttsgo/node-builtin-import -- A Vitest config and its browser commands run in Node before any Effect runtime exists.
//
// Jones PR visuals: one dedicated Vitest browser run that renders the real app through its scene
// registry and writes PNG frames plus side-result.json outside the checkout.
//
//   vp test run --config vite.visuals.config.ts
//
// Environment (validated by `visualsEnv`):
//   JONES_PR_VISUALS_OUT        absolute directory outside the checkout (required)
//   JONES_PR_VISUALS_SIDE       "before" | "after" (required)
//   JONES_PR_VISUALS_REVISION   the 40-character SHA of the side being rendered (required)
//   JONES_PR_VISUALS_SCENARIOS  comma-separated scene ids; empty or unset means every scene
//   JONES_PR_VISUALS_THEMES     comma-separated "dark" / "light"; default "dark,light"
//
// The web app's own config supplies plugins, aliases and defines, so a scene sees the build a
// browser test sees. Its test projects are not used: this config has exactly one test file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Hash from "effect/Hash";
import type { BrowserContext, Frame, FrameLocator, Page } from "playwright";
import { defineConfig, mergeConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";

import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import type {
  SideResult,
  VisualSide,
  VisualTheme,
  VisualsCaptureInput,
  VisualsCaptureResult,
  VisualsEnv,
  VisualsPrepareInput,
  VisualsPrepareResult,
} from "./src/jones/prVisuals/kit/sdk";
import webConfig from "./vite.config";

guardLaptopTests("vitest");

const SIDE_RESULT_SCHEMA = "jones-pr-visual-side-result/v1";
const DEVICE_SCALE_FACTOR = 2;
const DEFAULT_THEMES: ReadonlyArray<VisualTheme> = ["dark", "light"];
const FRAME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA = /^[0-9a-f]{40}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const webRoot = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const repositoryRoot = NodePath.resolve(webRoot, "../..");

// The base config hashes the checkout path to a port; sharing the formula keeps a visuals run
// and a browser-test run in the same checkout from colliding with other checkouts' runs.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

function splitList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function readVisualsEnv(): VisualsEnv {
  const outDir = process.env.JONES_PR_VISUALS_OUT;
  if (!outDir || !NodePath.isAbsolute(outDir)) {
    throw new Error("JONES_PR_VISUALS_OUT must name an absolute output directory.");
  }
  const relative = NodePath.relative(repositoryRoot, outDir);
  // Inside the checkout (or the checkout itself) would let the run write into the source tree.
  const outside =
    relative === ".." || relative.startsWith(`..${NodePath.sep}`) || NodePath.isAbsolute(relative);
  if (!outside) {
    throw new Error("JONES_PR_VISUALS_OUT must be outside the source checkout.");
  }

  const side = process.env.JONES_PR_VISUALS_SIDE;
  if (side !== "before" && side !== "after") {
    throw new Error('JONES_PR_VISUALS_SIDE must be "before" or "after".');
  }

  const revisionSha = process.env.JONES_PR_VISUALS_REVISION;
  if (!revisionSha || !SHA.test(revisionSha)) {
    throw new Error("JONES_PR_VISUALS_REVISION must be the side's 40-character commit SHA.");
  }

  const scenarios = splitList(process.env.JONES_PR_VISUALS_SCENARIOS);
  for (const scenario of scenarios) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(scenario)) {
      throw new Error(`JONES_PR_VISUALS_SCENARIOS names an invalid scene id: "${scenario}".`);
    }
  }

  const requestedThemes = splitList(process.env.JONES_PR_VISUALS_THEMES);
  const themes: VisualTheme[] = [];
  for (const theme of requestedThemes.length === 0 ? DEFAULT_THEMES : requestedThemes) {
    if (theme !== "dark" && theme !== "light") {
      throw new Error(`JONES_PR_VISUALS_THEMES names an unknown theme: "${theme}".`);
    }
    if (!themes.includes(theme)) themes.push(theme);
  }

  return { outDir, side: side satisfies VisualSide, scenarios, themes, revisionSha };
}

/** The part of Vitest's browser command context these commands use (Playwright provider). */
interface VisualsCommandContext {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly frame?: () => Promise<Frame>;
  readonly iframe?: FrameLocator;
}

const SCREENSHOT = {
  type: "png",
  animations: "disabled",
  caret: "hide",
  scale: "device",
  timeout: 20_000,
} as const;

function readPngSize(png: Buffer): { readonly width: number; readonly height: number } {
  if (
    png.length < 24 ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
    png.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new Error("The screenshot is not a PNG.");
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

async function testerFrame(context: VisualsCommandContext): Promise<Frame | undefined> {
  if (context.frame === undefined) return undefined;
  try {
    return await context.frame();
  } catch {
    return undefined;
  }
}

async function paceOneFrame(context: VisualsCommandContext, frame: Frame | undefined) {
  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  try {
    if (frame === undefined) await context.page.evaluate(nextFrame);
    else await frame.evaluate(nextFrame);
  } catch {
    // The wait below still paces the next capture.
  }
  await context.page.waitForTimeout(50);
}

interface Shooter {
  readonly name: string;
  readonly shoot: () => Promise<Buffer>;
}

/**
 * Ways to photograph exactly the tester viewport, most direct first. The tester is an iframe of
 * Vitest's orchestrator page, so the page's own screenshot is the last resort.
 */
async function viewportShooters(
  context: VisualsCommandContext,
  frame: Frame | undefined,
): Promise<Shooter[]> {
  const shooters: Shooter[] = [];
  const frameElement = frame === undefined ? null : await frame.frameElement().catch(() => null);
  if (frameElement !== null) {
    shooters.push({
      name: "tester iframe element",
      shoot: () => frameElement.screenshot(SCREENSHOT),
    });
    shooters.push({
      name: "tester iframe clip",
      shoot: async () => {
        const box = await frameElement.boundingBox();
        if (box === null) throw new Error("The tester iframe has no bounding box.");
        return context.page.screenshot({ ...SCREENSHOT, clip: box });
      },
    });
  }
  const iframe = context.iframe;
  if (iframe !== undefined) {
    shooters.push({
      name: "tester document",
      shoot: () => iframe.locator("html").screenshot(SCREENSHOT),
    });
  }
  shooters.push({ name: "orchestrator page", shoot: () => context.page.screenshot(SCREENSHOT) });
  return shooters;
}

async function chooseViewportShooter(
  context: VisualsCommandContext,
  frame: Frame | undefined,
  expected: { readonly width: number; readonly height: number },
): Promise<Shooter> {
  const observed: string[] = [];
  for (const shooter of await viewportShooters(context, frame)) {
    try {
      const size = readPngSize(await shooter.shoot());
      if (size.width === expected.width && size.height === expected.height) return shooter;
      observed.push(`${shooter.name}: ${size.width}x${size.height}`);
    } catch (error) {
      observed.push(`${shooter.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `No screenshot strategy produced the ${expected.width}x${expected.height} viewport (${observed.join("; ")}).`,
  );
}

function elementShooter(
  context: VisualsCommandContext,
  frame: Frame | undefined,
  selector: string,
): Shooter {
  const locator = frame?.locator(selector) ?? context.iframe?.locator(selector);
  return {
    name: `element ${selector}`,
    shoot: () => {
      if (locator === undefined) {
        throw new Error("Vitest did not expose the tester frame to this command.");
      }
      return locator.first().screenshot(SCREENSHOT);
    },
  };
}

function writeAtomically(path: string, contents: Buffer | string) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, contents);
    NodeFS.renameSync(temporary, path);
  } catch (error) {
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  }
}

const sha256 = (contents: Buffer) => NodeCrypto.createHash("sha256").update(contents).digest("hex");

/** Reads and validates the run's environment; a missing or unsafe value fails the whole run. */
function visualsEnv(): VisualsEnv {
  return readVisualsEnv();
}

/** Sizes Playwright's page, emulates the run's color scheme and parks the pointer off the page. */
async function visualsPrepare(
  context: VisualsCommandContext,
  input: VisualsPrepareInput,
): Promise<VisualsPrepareResult> {
  if (!Number.isInteger(input.width) || !Number.isInteger(input.height)) {
    throw new Error("The viewport must be whole CSS pixels.");
  }
  if (input.width < 320 || input.height < 320 || input.width > 4_000 || input.height > 4_000) {
    throw new Error(`The viewport ${input.width}x${input.height} is outside 320..4000.`);
  }
  if (input.theme !== "dark" && input.theme !== "light") {
    throw new Error(`Unknown theme "${String(input.theme)}".`);
  }
  await context.page.setViewportSize({ width: input.width, height: input.height });
  await context.page.emulateMedia({ colorScheme: input.theme, reducedMotion: "reduce" });
  await context.page.mouse.move(-1, -1);
  return {
    chromiumVersion: context.context.browser()?.version() ?? "unknown",
    dpr: DEVICE_SCALE_FACTOR,
  };
}

/**
 * Photographs the viewport (or one element), repeating until two consecutive PNGs are
 * byte-identical, and writes the stable one atomically under `<outDir>/frames/`.
 */
async function visualsCapture(
  context: VisualsCommandContext,
  input: VisualsCaptureInput,
): Promise<VisualsCaptureResult> {
  const { outDir } = readVisualsEnv();
  if (!FRAME_ID.test(input.frameId) || input.frameId.includes("..")) {
    throw new Error(`"${input.frameId}" is not a safe frame id.`);
  }
  const maxAttempts = input.maxAttempts ?? 5;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 2 || maxAttempts > 10) {
    throw new Error("maxAttempts must be a whole number from 2 to 10.");
  }

  // Park the pointer for ordinary captures. Hovered surfaces need it to stay in place.
  if (!input.keepPointer) await context.page.mouse.move(-1, -1);
  const frame = await testerFrame(context);
  const shooter =
    input.selector === undefined
      ? await chooseViewportShooter(context, frame, {
          width: input.viewport.width * input.dpr,
          height: input.viewport.height * input.dpr,
        })
      : elementShooter(context, frame, input.selector);

  let previous: Buffer | null = null;
  let stable: Buffer | null = null;
  let attempts = 0;
  while (attempts < maxAttempts) {
    await paceOneFrame(context, frame);
    const current = await shooter.shoot();
    attempts += 1;
    if (current.length === 0) throw new Error(`${input.frameId}: the screenshot was empty.`);
    if (previous?.equals(current)) {
      stable = current;
      break;
    }
    previous = current;
  }
  if (stable === null) {
    throw new Error(
      `${input.frameId}: the page was still changing after ${maxAttempts} screenshots (${shooter.name}).`,
    );
  }

  const size = readPngSize(stable);
  const relativePngPath = `frames/${input.frameId}.png`;
  writeAtomically(NodePath.join(outDir, relativePngPath), stable);
  return {
    relativePngPath,
    sha256: sha256(stable),
    bytes: stable.length,
    width: size.width,
    height: size.height,
    stabilityAttempts: attempts,
  };
}

/** Checks the payload against the run and the files on disk, then writes side-result.json. */
function visualsWriteSideResult(_context: VisualsCommandContext, payload: SideResult): void {
  const env = readVisualsEnv();
  if (payload.schema !== SIDE_RESULT_SCHEMA) {
    throw new Error(`Unexpected side result schema "${String(payload.schema)}".`);
  }
  if (payload.side !== env.side || payload.revisionSha !== env.revisionSha) {
    throw new Error("The side result does not describe this run's side and revision.");
  }
  if (payload.frames.length === 0) throw new Error("A side result needs at least one frame.");
  const seen = new Set<string>();
  for (const frame of payload.frames) {
    if (seen.has(frame.frameId)) throw new Error(`Frame ${frame.frameId} was recorded twice.`);
    seen.add(frame.frameId);
    if (frame.status === "not_in_base") continue;
    if (frame.relativePngPath === null || frame.sha256 === null) {
      throw new Error(`Frame ${frame.frameId} has no PNG.`);
    }
    const png = NodeFS.readFileSync(NodePath.join(env.outDir, frame.relativePngPath));
    if (sha256(png) !== frame.sha256) {
      throw new Error(`Frame ${frame.frameId} changed on disk after it was captured.`);
    }
  }
  writeAtomically(
    NodePath.join(env.outDir, "side-result.json"),
    `${JSON.stringify(payload, null, 2)}\n`,
  );
}

/** The browser project of the web config, if this revision still declares one. */
interface BrowserProjectShape {
  readonly optimizeDeps?: { readonly include?: ReadonlyArray<string> };
  readonly test?: { readonly name?: string };
}

function findBrowserProject(projects: unknown): BrowserProjectShape | undefined {
  if (!Array.isArray(projects)) return undefined;
  return projects.find(
    (entry): entry is BrowserProjectShape =>
      typeof entry === "object" &&
      entry !== null &&
      "test" in entry &&
      typeof entry.test === "object" &&
      entry.test !== null &&
      "name" in entry.test &&
      entry.test.name === "browser",
  );
}

export default defineConfig(async (environment) => {
  const base = typeof webConfig === "function" ? await webConfig(environment) : await webConfig;
  // This run owns its test configuration: the web app's unit and browser projects, and its
  // task runner entries, would only add work and a second place to name a test file.
  const { test: baseTest, run: _run, ...shared } = base;
  // Lazy and worker dependencies the browser project pre-bundles; discovering them mid-run
  // reloads the page and loses the scene in flight.
  const prebundled = findBrowserProject(baseTest?.projects)?.optimizeDeps?.include ?? [];

  return mergeConfig(shared, {
    root: webRoot,
    optimizeDeps: { include: [...prebundled] },
    test: {
      include: ["src/jones/prVisuals/runner.visual.tsx"],
      setupFiles: ["./test/browserSetup.ts"],
      hookTimeout: 30_000,
      testTimeout: 60_000,
      api: { port: browserTestApiPort, strictPort: false },
      browser: {
        enabled: true,
        headless: true,
        screenshotFailures: false,
        provider: playwright({
          contextOptions: {
            deviceScaleFactor: DEVICE_SCALE_FACTOR,
            reducedMotion: "reduce",
            locale: "en-US",
            timezoneId: "UTC",
          },
        }),
        instances: [{ browser: "chromium" }],
        commands: {
          // test/browserSetup.ts parks Playwright's mouse off the page before each test.
          resetPointer: async ({ page }: { page: Page }) => {
            await page.mouse.move(-1, -1);
          },
          visualsEnv,
          visualsPrepare,
          visualsCapture,
          visualsWriteSideResult,
        },
      },
    },
  });
});
