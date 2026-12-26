import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * The device host's build queue had no room, so the simulator was not started. Nothing failed and
 * nothing stays queued. Sent to clients that ask for it with `DeviceOpenInput.acceptsBootWaiting`.
 */
export class DeviceBootWaitingError extends Schema.TaggedError<DeviceBootWaitingError>()(
  "DeviceBootWaitingError",
  {
    hostId: TrimmedNonEmptyString,
    deviceId: TrimmedNonEmptyString,
    deviceName: Schema.String,
    started: Schema.Literal(false),
    /** The queue's own words. */
    reason: Schema.String,
    /** Simulators already on at that host; absent when they could not be listed. */
    bootedSimulators: Schema.optional(
      Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    ),
  },
) {
  override get message(): string {
    const booted = this.bootedSimulators;
    const alternative =
      booted === undefined
        ? "If a simulator that is already on suits the task, open that one."
        : booted.length === 0
          ? "No other simulator is on there."
          : `Already on there, if one suits the task: ${booted.map(({ id, name }) => `${name} (${id})`).join(", ")}.`;
    return `Waiting for room: ${this.deviceName} was not started, because its Mac is busy (${this.reason}). The simulator is fine, and nothing was started or left in the queue. ${alternative} Otherwise carry on with other work and try again in a few minutes. Do not retry in a loop or start it another way.`;
  }
}
