import type { DesktopBridge } from "@t3tools/contracts";

// A laptop can sleep with the app still visible. Chromium may also restore a frozen
// page without changing its visibility, including a back/forward cache restore.
export function observeSystemResume(
  page: EventTarget,
  browser: EventTarget,
  bridge: Pick<DesktopBridge, "onSystemResume"> | undefined,
  resume: () => void,
) {
  const restored = (event: Event) => {
    if ("persisted" in event && event.persisted === true) resume();
  };
  const unsubscribe = bridge?.onSystemResume?.(resume);
  page.addEventListener("resume", resume);
  browser.addEventListener("pageshow", restored);
  return () => {
    unsubscribe?.();
    page.removeEventListener("resume", resume);
    browser.removeEventListener("pageshow", restored);
  };
}
