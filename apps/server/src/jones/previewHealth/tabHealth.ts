import type { PreviewAutomationStatus } from "@t3tools/contracts/previewAutomation";
import type { Browser } from "playwright-core";

export function tabHealth(state: {
  readonly crashed: boolean;
  readonly dialog: boolean;
  readonly human: boolean;
  readonly stalled: boolean;
  readonly loading: boolean;
}): NonNullable<PreviewAutomationStatus["health"]> {
  if (state.human) return "humanControl";
  if (state.crashed) return "crashed";
  if (state.dialog) return "dialogPending";
  if (state.stalled) return "stalled";
  return state.loading ? "loading" : "ok";
}

type GoneReason = NonNullable<PreviewAutomationStatus["goneReason"]>;
const serverTab =
  /^tab_[1-9a-z][0-9a-z]*_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

// Playwright closes pages before announcing browser disconnection. Only spontaneous page
// closures during shutdown are candidates. Never reclassify a requested close or idle sweep.
const shutdownWindowMs = 1_000;
interface Shutdown {
  disconnectedAt?: number;
}

export function makeGoneTabs() {
  const shutdowns = new WeakMap<Browser, Shutdown>();
  const gone = new Map<string, { owner: string; shutdown?: Shutdown; at: number }>();
  return {
    remember(key: string, owner: string | null, browser?: Browser | null) {
      if (!owner) return;
      let shutdown = browser ? shutdowns.get(browser) : undefined;
      if (browser && !shutdown) {
        const observed: Shutdown = {};
        if (browser.isConnected())
          browser.once("disconnected", () => {
            observed.disconnectedAt = performance.now();
          });
        else observed.disconnectedAt = performance.now();
        shutdowns.set(browser, observed);
        shutdown = observed;
      }
      gone.set(key, { owner, at: performance.now(), ...(shutdown ? { shutdown } : {}) });
      if (gone.size > 256) gone.delete(gone.keys().next().value!);
    },
    reason(key: string, owner: string | undefined, tabId: string, epoch: string): GoneReason {
      // A different epoch describes the supplied ID alone, never a lookup in another session.
      const previous = serverTab.exec(tabId)?.[1];
      if (previous && previous !== epoch) return "serverRestarted";
      const entry = gone.get(key);
      if (!entry || entry.owner !== owner) return "unknown";
      const exited = entry.shutdown?.disconnectedAt;
      return exited !== undefined && Math.abs(exited - entry.at) <= shutdownWindowMs
        ? "browserExited"
        : "closed";
    },
  };
}
