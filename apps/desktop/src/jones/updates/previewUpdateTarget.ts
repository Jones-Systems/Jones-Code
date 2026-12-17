/**
 * Whether this desktop is an unsigned Jones preview that updates through qualified Actions
 * artifacts and the native activation helper, rather than an Electron/Squirrel update feed.
 */
export function isJonesPreviewUpdateTarget(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly isDevelopment: boolean;
  readonly mockUpdates: boolean;
  readonly appVersion: string;
}): boolean {
  return (
    input.platform === "darwin" &&
    input.isPackaged &&
    !input.isDevelopment &&
    !input.mockUpdates &&
    /-preview\.\d{8}\.\d+(?:\.\d+)?$/.test(input.appVersion)
  );
}
