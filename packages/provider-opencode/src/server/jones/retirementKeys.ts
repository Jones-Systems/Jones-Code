import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

/**
 * Fence keys for an instance's managed OpenCode servers: one for the instance, shared by its
 * OpenCode 1 and 2 servers, and one per data, state and config directory, shared with any instance
 * using it. Directories compare as resolved paths, without reading links on disk.
 */
export const openCodeRetirementKeys = Effect.fn("openCodeRetirementKeys")(function* (input: {
  readonly instanceId: string;
  /** The server's working directory, which relative locations resolve against. */
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const path = yield* Path.Path;
  const environment = input.environment;
  const variable = (name: string) => environment[name]?.trim() || undefined;
  const home = variable("HOME") ?? variable("USERPROFILE") ?? (yield* HostProcess.HomeDirectory);
  // OpenCode reads XDG locations as given, so a relative one resolves against its working
  // directory.
  const located = (value: string) => path.resolve(input.directory, value);
  const xdg = (name: string, ...fallback: ReadonlyArray<string>) => {
    const value = variable(name);
    return value === undefined ? path.join(home, ...fallback) : located(value);
  };
  const directories = [
    path.join(xdg("XDG_DATA_HOME", ".local", "share"), "opencode"),
    path.join(xdg("XDG_STATE_HOME", ".local", "state"), "opencode"),
    path.join(xdg("XDG_CONFIG_HOME", ".config"), "opencode"),
  ];
  const configDirectory = variable("OPENCODE_CONFIG_DIR");
  if (configDirectory !== undefined) directories.push(located(configDirectory));

  return [
    ...new Set([
      `opencode:instance:${input.instanceId}`,
      ...directories.map((directory) => `opencode:directory:${path.resolve(directory)}`),
    ]),
  ];
});
