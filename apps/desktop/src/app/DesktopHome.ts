/** The native writer fence runs before the desktop loads Effect. Keep this rule usable at boot. */
export function resolveDesktopHome(
  value: string | undefined,
  homeDirectory: string,
  joinPath: (first: string, ...segments: string[]) => string,
): string {
  const baseDir = value?.trim();
  if (!baseDir) return joinPath(homeDirectory, ".t3");
  // Match the server's resolveBaseDir expansion.
  if (baseDir === "~") return homeDirectory;
  if (baseDir.startsWith("~/") || baseDir.startsWith("~\\")) {
    return joinPath(homeDirectory, baseDir.slice(2));
  }
  return baseDir;
}
