import {
  DeviceBootError,
  type DeviceHostId,
  type DeviceOpenInput,
  type DeviceOperationError,
  DevicePlatformUnavailableError,
} from "@t3tools/contracts/device";
import { DeviceBootWaitingError } from "@t3tools/contracts/jones/deviceBootWaiting";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DeviceHostReady, HostDevice } from "../../device/DeviceHost.ts";
import { rawAsset } from "../../rawAsset.ts";

// MCP clients give up after 3 minutes. The wait in line, the boot and the stream share 150 s, which
// leaves the rest of `device_open` its time. The gate can overrun its wait by a few seconds.
const TOTAL = Duration.seconds(150);
const QUEUE_WAIT = Duration.seconds(45);
const BOOTED_BY = Duration.seconds(105);
const SCRIPT_TIMEOUT = Duration.seconds(120);

const SIMULATOR_UDID = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;

/** Runs under `node -e` on the machine that owns the simulator. */
export const simulatorBootQueueScript = rawAsset("jones/device/simulatorBootQueue.raw.cjs");

const Outcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literals(["ungated", "booted", "starting"]) }),
  Schema.Struct({
    outcome: Schema.Literal("waiting"),
    reason: Schema.String,
    booted: Schema.optional(
      Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    ),
  }),
  Schema.Struct({
    outcome: Schema.Literals(["refused", "failed"]),
    detail: Schema.String,
  }),
]);
const decodeOutcome = Schema.decodeUnknownOption(Schema.fromJsonString(Outcome));

/**
 * Starts an iOS simulator when its Mac's build queue (`build-gate`) has room, then prepares its
 * stream with `attach`. Returns false, having started nothing, when no queue applies: the caller
 * then boots the device itself. Interrupting it takes a boot that is still in line out of the queue.
 */
export const bootThroughBuildQueue = Effect.fn("bootThroughBuildQueue")(function* <A>(options: {
  readonly hostId: DeviceHostId;
  readonly device: HostDevice;
  readonly run: DeviceHostReady["run"];
  /** Node on the device host. Without it, boots skip the queue. */
  readonly nodePath: string | undefined;
  /** Boots a simulator that is off, outside the queue, so it runs only once the simulator is on. */
  readonly attach: Effect.Effect<A, DeviceOperationError>;
}) {
  const { hostId, device, nodePath } = options;
  if (
    nodePath === undefined ||
    device.platform !== "ios" ||
    device.physical ||
    !SIMULATOR_UDID.test(device.id)
  ) {
    return false;
  }
  const bootError = (reason: DeviceBootError["reason"], diagnostics: string, cause: unknown) =>
    new DeviceBootError({
      hostId,
      deviceId: device.id,
      reason,
      diagnostics: diagnostics.slice(0, 2_000),
      cause,
    });
  const stillStarting = (cause: unknown) =>
    bootError(
      "timeout",
      `${device.name} got its turn in the build queue and is still starting. Leave it running and open it again in a minute.`,
      cause,
    );

  const startedAt = yield* Clock.currentTimeMillis;
  const result = yield* options.run(
    nodePath,
    [
      "-e",
      simulatorBootQueueScript,
      device.id,
      String(Duration.toSeconds(QUEUE_WAIT)),
      String(Duration.toMillis(BOOTED_BY)),
    ],
    { timeoutMs: Duration.toMillis(SCRIPT_TIMEOUT) },
  );
  const decoded = decodeOutcome(result.stdout.trim().split("\n").at(-1));
  if (Option.isNone(decoded)) {
    return yield* bootError(
      "launch_failed",
      `Lost contact with the build queue on the device host (exit code ${result.code}). A start that was still waiting there was withdrawn. Check device_list before opening ${device.name} again.\n\n${result.stderr.trim()}`,
      result,
    );
  }
  const outcome = decoded.value;
  switch (outcome.outcome) {
    case "ungated":
      return false;
    case "waiting":
      return yield* new DeviceBootWaitingError({
        hostId,
        deviceId: device.id,
        deviceName: device.name,
        started: false,
        reason: outcome.reason,
        ...(outcome.booted === undefined ? {} : { bootedSimulators: outcome.booted }),
      });
    case "refused":
      return yield* bootError(
        "launch_failed",
        `The build queue on the device host could not start it, so nothing was started. Run \`build-gate status\` there.\n\n${outcome.detail}`,
        outcome,
      );
    case "failed":
      return yield* bootError("launch_failed", outcome.detail, outcome);
    case "starting":
      return yield* stillStarting(outcome);
    case "booted": {
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      const attached = yield* options.attach.pipe(
        Effect.timeoutOption(Math.max(0, Duration.toMillis(TOTAL) - elapsed)),
      );
      if (Option.isNone(attached)) return yield* stillStarting("The stream was not ready in time.");
      return true;
    }
  }
});

/** Clients from before `DeviceBootWaitingError` cannot decode it, so they get an error they know. */
export const bootWaitingForClient =
  (input: Pick<DeviceOpenInput, "acceptsBootWaiting">) =>
  <A, E, R>(open: Effect.Effect<A, E | DeviceBootWaitingError, R>) =>
    open.pipe(
      Effect.mapError((error) =>
        isBootWaiting(error) && input.acceptsBootWaiting !== true
          ? new DevicePlatformUnavailableError({
              hostId: error.hostId,
              platform: "ios",
              reason: error.message,
            })
          : error,
      ),
    );
const isBootWaiting = Schema.is(DeviceBootWaitingError);
