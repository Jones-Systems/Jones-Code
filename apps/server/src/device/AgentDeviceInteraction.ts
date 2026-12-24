import {
  type DeviceSession,
  type DeviceToolFillInput,
  type DeviceToolOpenAppInput,
  type DeviceToolPressInput,
  type DeviceToolScrollInput,
  type DeviceToolSnapshotResult,
  DeviceToolUnavailableError,
} from "@t3tools/contracts/device";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as DeviceService from "./DeviceService.ts";

const agentDeviceTargetArgs = (target: { platform: DeviceSession["platform"]; id: string }) =>
  target.platform === "ios"
    ? ["--platform", "ios", "--udid", target.id]
    : ["--platform", "android", "--serial", target.id];

export const boundAgentDeviceArgs = (
  target: Pick<DeviceSession, "platform">,
  agent: { readonly agentDeviceId: string | null; readonly args: ReadonlyArray<string> },
) => [
  ...(agent.agentDeviceId === null
    ? []
    : agentDeviceTargetArgs({ platform: target.platform, id: agent.agentDeviceId })),
  ...agent.args,
];

type Mutation =
  | ({ readonly kind: "open" } & Pick<typeof DeviceToolOpenAppInput.Type, "appId" | "relaunch">)
  | ({ readonly kind: "press" } & Pick<typeof DeviceToolPressInput.Type, "ref">)
  | ({ readonly kind: "fill" } & Pick<typeof DeviceToolFillInput.Type, "ref" | "text">)
  | ({ readonly kind: "scroll" } & Pick<typeof DeviceToolScrollInput.Type, "direction">);

type Interaction = Mutation | { readonly kind: "snapshot" };

function interactionArgs(action: Interaction): ReadonlyArray<string> {
  switch (action.kind) {
    case "open":
      return [
        "open",
        "--json",
        "--no-snapshot",
        ...(action.relaunch ? ["--relaunch"] : []),
        action.appId,
      ];
    case "snapshot":
      return ["snapshot", "--json", "-i"];
    case "press":
      return ["press", "--json", "--settle", action.ref];
    case "fill":
      // The bound launcher inserts its flags before the CLI's end-of-options marker.
      return ["fill", "--json", "--settle", "--", action.ref, action.text];
    case "scroll":
      return ["scroll", "--json", "--settle", action.direction];
  }
}

const CliReply = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ success: Schema.Literal(true), data: Schema.Unknown }),
    Schema.Struct({
      success: Schema.Literal(false),
      error: Schema.Struct({ code: Schema.String }),
    }),
  ]),
);

const SnapshotData = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      ref: Schema.optional(Schema.String.check(Schema.isPattern(/^e\d{1,12}$/u))),
      kind: Schema.optional(Schema.String),
      type: Schema.optional(Schema.String),
      label: Schema.optional(Schema.String),
      identifier: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      value: Schema.optional(Schema.String),
      password: Schema.optional(Schema.Boolean),
    }),
  ),
  refsGeneration: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  ),
  truncated: Schema.optional(Schema.Boolean),
  fallbackScreenshotPath: Schema.optional(Schema.String),
});

const decodeCliReply = Schema.decodeOption(CliReply);
const decodeSnapshot = Schema.decodeUnknownEffect(SnapshotData);

const unavailable = (reason: string) => new DeviceToolUnavailableError({ reason });
const sessionClosed = () =>
  unavailable("The device session closed or changed. Call device_open first.");

function renderSnapshot(
  target: {
    readonly hostId: DeviceSession["hostId"];
    readonly deviceId: DeviceSession["deviceId"];
  },
  snapshot: typeof SnapshotData.Type,
) {
  const lines: Array<string> = [];
  const refs = new Set<string>();
  let length = 0;
  let truncated = snapshot.truncated ?? false;
  const generation = snapshot.refsGeneration === undefined ? "" : `-s${snapshot.refsGeneration}`;
  for (const node of snapshot.nodes) {
    const ref = node.ref === undefined ? undefined : `@${node.ref}${generation}`;
    const label = node.password ? undefined : node.label;
    const visibleText = node.password || node.text === label ? undefined : node.text;
    const value = node.password ? undefined : node.value;
    const line = [
      ref,
      (node.kind ?? node.type)?.replace(/[\r\n]/gu, " "),
      label === undefined ? undefined : JSON.stringify(label),
      node.identifier === undefined ? undefined : `id=${JSON.stringify(node.identifier)}`,
      visibleText === undefined ? undefined : `text=${JSON.stringify(visibleText)}`,
      value === undefined ? undefined : `value=${JSON.stringify(value)}`,
    ]
      .filter(Boolean)
      .join(" ");
    if (line.length === 0) continue;
    if (length + line.length + 1 > 65_536 || refs.size >= 2_048) {
      truncated = true;
      break;
    }
    length += line.length + 1;
    lines.push(line);
    if (ref !== undefined) refs.add(ref);
  }
  return {
    ...target,
    text: lines.join("\n"),
    refs: [...refs],
    truncated,
  } satisfies typeof DeviceToolSnapshotResult.Type;
}

type InteractionState = Pick<DeviceSession, "hostId" | "deviceId"> & {
  active?: { threadId: DeviceSession["threadId"]; closed: boolean };
  awaitingSnapshot: Map<DeviceSession["threadId"], Mutation["kind"]>;
};
// Serialize access to a device. An ambiguous dispatch belongs to the calling thread, even
// if device_open replaces that thread's panel session.
const interactions = new WeakMap<
  DeviceService.DeviceService["Service"],
  Map<string, InteractionState>
>();

/** Releases other threads' claims on a device when those threads are no longer using it. */
type SettleClaims<R> = (
  target: Pick<DeviceSession, "threadId" | "hostId" | "deviceId">,
) => Effect.Effect<unknown, never, R>;

const dispatch = Effect.fn("AgentDeviceInteraction.dispatch")(function* <R>(
  session: DeviceSession,
  action: Interaction,
  settleClaims: SettleClaims<R>,
  awaitingSnapshot: InteractionState["awaitingSnapshot"],
  onSpawn: () => void,
) {
  const devices = yield* DeviceService.DeviceService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const node = yield* resolveNodeExecutable("Device automation").pipe(
    Effect.mapError(
      (cause) =>
        new DeviceToolUnavailableError({
          reason: "Node.js is required to run the bound agent-device launcher.",
          cause,
        }),
    ),
  );
  const { threadId, hostId, deviceId } = session;
  const target = { threadId, hostId, deviceId };
  const live = devices
    .sessionsForThread(threadId)
    .pipe(Effect.map((sessions) => sessions.includes(session)));
  // Read the claims again after settling: a holder that reopened the device has a new one.
  const assertClaim = settleClaims(target).pipe(
    Effect.andThen(devices.agentClaims(target)),
    Effect.flatMap((claims) =>
      claims.length === 0
        ? Effect.void
        : Effect.fail(
            unavailable(
              "Another thread has a claim on this device. Wait for it to finish or use another device.",
            ),
          ),
    ),
  );
  if (!(yield* live)) return yield* sessionClosed();
  yield* assertClaim;
  const agent = yield* devices.agentTarget(target);
  if (!(yield* live)) return yield* sessionClosed();
  const launcher = yield* devices.agentLauncher({
    ...target,
    targetArgs: boundAgentDeviceArgs(session, agent),
  });
  if (Option.isNone(launcher)) return yield* sessionClosed();
  yield* assertClaim;
  if (!(yield* live)) return yield* sessionClosed();

  const result = yield* runner
    .run({
      command: node,
      args: [
        path.join(path.dirname(launcher.value), "agent-device-launcher.mjs"),
        ...interactionArgs(action),
      ],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      timeout: action.kind === "open" ? "180 seconds" : "25 seconds",
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 512 * 1024,
      onSpawn,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DeviceToolUnavailableError({
            reason: awaitingSnapshot.has(threadId)
              ? "The device action has an unknown effect. Call device_snapshot before another action."
              : "Could not run agent-device. Call device_open to refresh the launcher.",
            cause,
          }),
      ),
    );

  if (result.timedOut)
    return yield* unavailable(
      action.kind === "snapshot"
        ? "The device snapshot timed out. Call device_snapshot again."
        : "The device action timed out and its effect is unknown. Call device_snapshot before another action.",
    );
  if (!(yield* live)) return yield* sessionClosed();
  const reply = result.stdoutInvalidUtf8 ? Option.none() : decodeCliReply(result.stdout);
  if (Option.isSome(reply) && !reply.value.success) {
    switch (reply.value.error.code) {
      case "SESSION_NOT_FOUND":
        // A missing app session permits another launch, but cannot confirm an input.
        if (action.kind !== "snapshot" || awaitingSnapshot.get(threadId) === "open") {
          awaitingSnapshot.delete(threadId);
        }
        return yield* unavailable(
          awaitingSnapshot.has(threadId)
            ? "No app session could be observed. The prior action remains unconfirmed."
            : "No app session is open. Start one with device_open_app.",
        );
      case "DEVICE_IN_USE":
        if (action.kind !== "snapshot") awaitingSnapshot.delete(threadId);
        return yield* unavailable("Another agent-device session holds this device.");
      case "APP_NOT_INSTALLED":
      case "INVALID_ARGS":
        if (action.kind !== "snapshot") awaitingSnapshot.delete(threadId);
        return yield* unavailable(
          "agent-device rejected the input. Check the app identifier or get a new snapshot.",
        );
    }
  }
  if (result.code !== 0 || Option.isNone(reply) || !reply.value.success) {
    const reason = awaitingSnapshot.has(threadId)
      ? "The device action could not be confirmed. Call device_snapshot before another action."
      : "agent-device did not return a valid result. Check the device and try a snapshot.";
    const stderr = result.stderr.trim();
    return yield* unavailable(
      stderr === ""
        ? reason
        : `${reason} Launcher stderr: ${stderr.slice(0, 1_000).toWellFormed()}${stderr.length > 1_000 || result.stderrTruncated ? "…" : ""}`,
    );
  }
  return reply.value.data;
});

const interactionKey = ({ hostId, deviceId }: DeviceSession) => JSON.stringify([hostId, deviceId]);

const interact = Effect.fn("AgentDeviceInteraction.interact")(function* <A, E, R, R2>(
  session: DeviceSession,
  action: Interaction,
  settleClaims: SettleClaims<R2>,
  readResult: (data: unknown) => Effect.Effect<A, E, R>,
) {
  const devices = yield* DeviceService.DeviceService;
  const key = interactionKey(session);
  const acquire = Effect.suspend(() => {
    const byTarget = interactions.get(devices) ?? new Map<string, InteractionState>();
    const state: InteractionState = byTarget.get(key) ?? {
      hostId: session.hostId,
      deviceId: session.deviceId,
      awaitingSnapshot: new Map(),
    };
    if (state.active)
      return Effect.fail(unavailable("A device interaction is already in progress."));
    if (state.awaitingSnapshot.has(session.threadId) && action.kind !== "snapshot")
      return Effect.fail(
        unavailable(
          "The prior device action has an unknown effect. Call device_snapshot before another action.",
        ),
      );
    const active = { threadId: session.threadId, closed: false };
    state.active = active;
    interactions.set(devices, byTarget);
    byTarget.set(key, state);
    return Effect.succeed({ byTarget, state, active });
  });
  return yield* Effect.acquireUseRelease(
    acquire,
    ({ state, active }) =>
      dispatch(session, action, settleClaims, state.awaitingSnapshot, () => {
        if (action.kind !== "snapshot" && !active.closed) {
          state.awaitingSnapshot.set(session.threadId, action.kind);
        }
      }).pipe(
        Effect.flatMap(readResult),
        Effect.tap(() =>
          Effect.sync(() => {
            state.awaitingSnapshot.delete(session.threadId);
          }),
        ),
      ),
    ({ byTarget, state }) =>
      Effect.sync(() => {
        delete state.active;
        if (state.awaitingSnapshot.size === 0) byTarget.delete(key);
      }),
  );
});

export const close = Effect.fn("AgentDeviceInteraction.close")(function* (
  input: Parameters<DeviceService.DeviceService["Service"]["close"]>[0],
) {
  const devices = yield* DeviceService.DeviceService;
  yield* devices.close(input);
  const byTarget = interactions.get(devices);
  if (!byTarget) return;
  for (const [key, state] of byTarget) {
    if (input.hostId !== undefined && input.hostId !== state.hostId) continue;
    if (input.deviceId !== undefined && input.deviceId !== state.deviceId) continue;
    state.awaitingSnapshot.delete(input.threadId);
    // A close can finish before an in-flight launcher's onSpawn fires.
    if (state.active?.threadId === input.threadId) state.active.closed = true;
    if (!state.active && state.awaitingSnapshot.size === 0) byTarget.delete(key);
  }
});

export const snapshot = <R>(session: DeviceSession, settleClaims: SettleClaims<R>) =>
  interact(session, { kind: "snapshot" }, settleClaims, (data) =>
    decodeSnapshot(data).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceToolUnavailableError({
            reason: "The device returned an invalid accessibility snapshot.",
            cause,
          }),
      ),
      Effect.flatMap((snapshot) =>
        snapshot.fallbackScreenshotPath === undefined
          ? Effect.succeed(
              renderSnapshot({ hostId: session.hostId, deviceId: session.deviceId }, snapshot),
            )
          : Effect.fail(
              unavailable(
                "The device returned a screenshot fallback. An accessibility snapshot is required.",
              ),
            ),
      ),
    ),
  );

export const mutate = <R>(
  session: DeviceSession,
  action: Mutation,
  settleClaims: SettleClaims<R>,
) =>
  interact(session, action, settleClaims, () =>
    Effect.succeed({ hostId: session.hostId, deviceId: session.deviceId }),
  );
