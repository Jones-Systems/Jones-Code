interface BrowserConnection {
  readonly saveData?: boolean;
  readonly type?: string;
}

/**
 * Whether the browser says data is limited: Data Saver, or a cellular connection. Safari, Firefox
 * and most desktop browsers report nothing, which counts as not limited.
 */
export function isMeteredBrowserConnection(
  connection: BrowserConnection | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as { readonly connection?: BrowserConnection }).connection,
): boolean {
  return connection?.saveData === true || connection?.type === "cellular";
}
