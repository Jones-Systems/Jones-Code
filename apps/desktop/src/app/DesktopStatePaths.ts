import * as Option from "effect/Option";
import { resolveDesktopHome } from "./DesktopHome.ts";

export type JoinPath = (first: string, ...segments: string[]) => string;

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  return resolveDesktopHome(
    Option.getOrUndefined(input.t3Home),
    input.homeDirectory,
    input.joinPath,
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const useDevSubdir = input.isDevelopment && !Option.getOrUndefined(input.t3Home)?.trim();
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
