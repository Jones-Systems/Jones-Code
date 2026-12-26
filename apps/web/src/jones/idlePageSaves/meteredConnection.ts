import { createPageSaveConnection } from "@t3tools/client-runtime/jones/idlePageSaves";

interface BrowserConnection extends Partial<Pick<EventTarget, "addEventListener">> {
  readonly saveData?: boolean;
  readonly type?: string;
  readonly removeEventListener?: EventTarget["removeEventListener"];
}

const browserConnection = (): BrowserConnection | undefined =>
  typeof navigator === "undefined"
    ? undefined
    : (navigator as { readonly connection?: BrowserConnection }).connection;

/**
 * Whether the browser says data is limited: Data Saver, or a cellular connection. Safari, Firefox
 * and most desktop browsers report nothing, which counts as not limited.
 */
export function isMeteredBrowserConnection(
  connection: BrowserConnection | undefined = browserConnection(),
): boolean {
  return connection?.saveData === true || connection?.type === "cellular";
}

/** This browser's connection, for background page saves. */
export const browserPageSaveConnection = createPageSaveConnection({
  allowsBackgroundSaves: () => Promise.resolve(!isMeteredBrowserConnection()),
  onChange: (listener) => {
    const connection = browserConnection();
    const changed = () => listener(!isMeteredBrowserConnection());
    connection?.addEventListener?.("change", changed);
    return () => connection?.removeEventListener?.("change", changed);
  },
});
