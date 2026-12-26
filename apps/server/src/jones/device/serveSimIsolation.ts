import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { rawAsset } from "../../rawAsset.ts";

// Node 22.12 still gates node:sqlite behind a flag. The preload is scoped to the Mac hub child.
export const simulatorSessionArgs = [
  "--experimental-sqlite",
  "--import",
  `data:text/javascript,${encodeURIComponent(rawAsset("jones/device/simulatorSession.raw.mjs"))}`,
];

const decodeOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * A hub that shares serve-sim's folder can SIGTERM another server's hub. With private folders,
 * hubs would clear each other's simulator-wide clipboard injection, so that must stay off too.
 */
export const serveSimIsolation = (existingOptions: string | undefined, stateDir: string) => ({
  SERVE_SIM_STATE_DIR: stateDir,
  EXPO_DEVICE_HUB_SERVE_SIM_OPTIONS: JSON.stringify({
    // The hub ignores options it cannot read, so they must not stop it from starting here.
    ...Option.getOrElse(decodeOptions(existingOptions), () => ({})),
    // Overrides any value already set: `true` injects, and `false` can still re-arm injection
    // when the folder holds a launch record. Pasting into a simulator works without it.
    clipboard: "unmanaged",
  }),
});

/** The same function for the script that runs on an SSH host. */
export const remoteServeSimIsolationSource = String.raw`
const simulatorSessionArgs = ${JSON.stringify(simulatorSessionArgs)};
const serveSimIsolation = (existingOptions, stateDir) => {
  let options = null;
  try { options = JSON.parse(existingOptions); } catch {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) options = {};
  return { SERVE_SIM_STATE_DIR: stateDir, EXPO_DEVICE_HUB_SERVE_SIM_OPTIONS: JSON.stringify({ ...options, clipboard: 'unmanaged' }) };
};
`;
