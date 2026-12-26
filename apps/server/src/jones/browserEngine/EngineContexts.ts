// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns browser processes and their idle timers outside the Effect runtime, like ServerBrowserContexts.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { PreviewTabEngineInfo } from "@t3tools/contracts/jones/browserHandoff";
import type { BrowserContext, CDPSession } from "playwright-core";

import { ServerBrowserContexts } from "../../preview/ServerBrowserContexts.ts";
import {
  PreviewProfileError,
  type ServerBrowserProfile,
} from "@t3tools/contracts/jones/browserProfiles";
import { verifyClearDirectory } from "../browserProfiles/profileDirectories.ts";
import { ManagedChrome } from "./ManagedChrome.ts";
import { onFirstPaint } from "./firstPaint.ts";
import { installedChromeType, watchdogScript, type InstalledChrome } from "./installedChrome.ts";

type Options = ConstructorParameters<typeof ServerBrowserContexts>[0];
type Pool = Pick<
  ServerBrowserContexts,
  "contextFor" | "scratchPage" | "connectDesktopPage" | "clearProfile" | "close"
>;

interface Engine {
  /** The person's choice, read whenever a tab opens. Open tabs keep the browser they have. */
  readonly useInstalledChrome: () => Promise<boolean>;
  readonly profile?: (id: string) => ServerBrowserProfile | undefined;
  readonly find: () => Promise<InstalledChrome | null>;
  readonly onMissing?: () => void;
  readonly createPool?: (options: Options) => Pool;
}

const major = (version: string) => version.split(".")[0];

/**
 * Opens server tabs in the built-in shell or in installed Chrome. Each keeps its own profile
 * folders, so neither can damage the other's, and switching back finds the old sign-ins.
 */
export class EngineContexts implements Pool {
  private readonly legacyRoots: readonly string[];
  private readonly builtIn: Pool;
  private readonly chrome: Pool;
  readonly managed: ManagedChrome;
  private readonly engine: Engine;
  private readonly idleMs: number | undefined;
  private readonly builtInLabel: string;
  private readonly engines = new WeakMap<BrowserContext, PreviewTabEngineInfo>();
  private readonly chromeContexts = new WeakSet<BrowserContext>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly keepAlive = new WeakMap<BrowserContext, () => void>();

  constructor(options: Options, engine: Engine) {
    this.engine = engine;
    this.idleMs = options.idleBrowserMs;
    this.builtInLabel = `Built-in browser ${major(options.chrome.version)}`;
    const createPool = engine.createPool ?? ((input) => new ServerBrowserContexts(input));
    this.builtIn = createPool(options);
    this.managed = new ManagedChrome(options, createPool);

    const root = NodePath.join(NodePath.dirname(options.profilesDir), "installed-chrome");
    this.legacyRoots = [options.profilesDir, NodePath.join(root, "profiles")];
    const requireChrome = async () => {
      const chrome = await engine.find();
      if (!chrome) throw new Error("Google Chrome is no longer installed on this computer.");
      return chrome;
    };
    this.chrome = createPool({
      ...options,
      profilesDir: NodePath.join(root, "profiles"),
      executable: async () => {
        const { executable } = await requireChrome();
        // These folders hold sign-ins, and Chrome does not encrypt them for this launch. The pool
        // may have made the folder already, so its mode is set rather than requested.
        await NodeFSP.mkdir(root, { recursive: true });
        await NodeFSP.chmod(root, 0o700);
        return executable;
      },
      launcher: async (executable) => {
        const path = NodePath.join(root, `launch-${NodeCrypto.randomUUID()}`);
        await NodeFSP.writeFile(path, watchdogScript(executable, process.pid), { mode: 0o700 });
        return { path, release: () => NodeFSP.rm(path, { force: true }) };
      },
      browserType: installedChromeType(requireChrome, NodePath.join(root, "crashes")),
    });
  }

  private async choose(profile?: ServerBrowserProfile) {
    // Profiles created on the server have a fixed store. Existing profiles retain the engine switch.
    const installed = profile?.id.startsWith("server-")
      ? profile.storeClass === "isolated-chrome"
      : await this.engine.useInstalledChrome();
    if (!installed) {
      return { pool: this.builtIn, label: this.builtInLabel };
    }
    const chrome = await this.engine.find();
    if (chrome) return { pool: this.chrome, label: `Google Chrome ${major(chrome.version)}` };
    this.engine.onMissing?.();
    return {
      pool: this.builtIn,
      label: `${this.builtInLabel} (Google Chrome not found)`,
      fallbackReason: "Google Chrome not found",
    };
  }

  engineLabel(context: BrowserContext) {
    return this.engines.get(context)?.label;
  }

  engineInfo(context: BrowserContext) {
    return this.engines.get(context);
  }

  async onFirstPaint(context: BrowserContext, cdp: CDPSession, refresh: () => void) {
    if (this.chromeContexts.has(context)) await onFirstPaint(cdp, refresh);
  }

  /**
   * A resize also resizes the window. Full Chrome then takes its toolbar out of the page's picture
   * and draws no window under 500 px, so clicks miss until the page size is sent once more.
   */
  drawsWindowAfterResize(context: BrowserContext) {
    return this.chromeContexts.has(context);
  }

  async contextFor(profileId: string, isolationKey?: string) {
    const profile = this.engine.profile?.(profileId);
    if (profile?.archived)
      throw new PreviewProfileError({ message: "This browser profile is archived." });
    if (profileId.startsWith("managed-") || profile?.storeClass === "managed-chrome") {
      if (!profile || profile.storeClass !== "managed-chrome" || isolationKey !== undefined)
        throw new PreviewProfileError({ message: "Unknown managed Chrome profile." });
      const context = await this.managed.contextFor(profile);
      this.engines.set(context, { kind: "managed-chrome", label: "Managed Chrome" });
      this.chromeContexts.add(context);
      return context;
    }
    const { pool, label, fallbackReason } = await this.choose(profile);
    const persistent = isolationKey === undefined && profileId !== INCOGNITO_BROWSER_PROFILE_ID;
    const retires = pool === this.chrome && persistent;
    if (retires) await this.retiring.get(profileId);
    const context = await pool.contextFor(profileId, isolationKey);
    // A shared context may be older than an update Chrome installed since.
    if (!this.engines.has(context))
      this.engines.set(context, {
        kind: pool === this.builtIn ? "built-in" : "isolated-chrome",
        label,
        ...(fallbackReason ? { fallbackReason } : {}),
      });
    if (pool === this.chrome) this.chromeContexts.add(context);
    if (retires) this.retireWhenIdle(profileId, context);
    return context;
  }

  /** Every profile is a whole Chrome, so one without tabs quits. Its sign-ins stay on disk. */
  private retireWhenIdle(profileId: string, context: BrowserContext) {
    const { idleMs } = this;
    if (idleMs === undefined) return;
    let restart = this.keepAlive.get(context);
    if (!restart) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const retire = () => {
        if (context.pages().length > 0) return;
        const closed = context
          .close()
          .catch(() => undefined)
          .finally(() => this.retiring.delete(profileId));
        this.retiring.set(profileId, closed);
      };
      restart = () => {
        clearTimeout(timer);
        timer = setTimeout(retire, idleMs);
        timer.unref();
      };
      this.keepAlive.set(context, restart);
      context.on("page", (page) => page.once("close", () => restart?.()));
      context.once("close", () => clearTimeout(timer));
    }
    restart();
  }

  async scratchPage() {
    return (await this.choose()).pool.scratchPage();
  }

  connectDesktopPage(endpoint: string) {
    return this.builtIn.connectDesktopPage(endpoint);
  }

  async clearProfile(profileId: string) {
    if (
      profileId.startsWith("managed-") ||
      this.engine.profile?.(profileId)?.storeClass === "managed-chrome"
    )
      throw new PreviewProfileError({ message: "Managed Chrome profiles cannot be cleared." });
    await this.retiring.get(profileId);
    // Validate both stores before clearing either. Each real pool checks again at removal.
    await Promise.all(this.legacyRoots.map((root) => verifyClearDirectory(root, profileId)));
    await Promise.all([this.builtIn.clearProfile(profileId), this.chrome.clearProfile(profileId)]);
  }

  async close() {
    await Promise.all([this.builtIn.close(), this.chrome.close(), this.managed.close()]);
  }
}
