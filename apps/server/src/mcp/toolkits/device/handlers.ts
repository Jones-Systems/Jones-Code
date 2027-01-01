import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type DeviceError,
  type DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSummary,
  type DeviceToolTargetInput,
  DeviceToolUnavailableError,
  LOCAL_DEVICE_HOST_ID,
} from "@t3tools/contracts/device";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as AgentDeviceInteraction from "../../../device/AgentDeviceInteraction.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit, DeviceToolkit } from "./tools.ts";

const plainWord = /^[a-zA-Z0-9_./:-]+$/;

const shellWord = (value: string) =>
  plainWord.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

// PowerShell reads a quoted first word as a string, not a command, unless it follows `&`.
const commandWord = (value: string, platform: NodeJS.Platform) =>
  platform === "win32" && !plainWord.test(value)
    ? "& '" + value.replace(/['\u2018-\u201b]/g, "$&$&") + "'"
    : shellWord(value);

export function agentDeviceQuickStart(
  device: DeviceSummary,
  command: string,
  host:
    | { readonly kind: "eas" }
    | { readonly kind: "simlock"; readonly installDirectory?: string }
    | undefined,
  platform: NodeJS.Platform,
): string {
  const executable = commandWord(command, platform);
  const platformNotes =
    host?.kind === "simlock"
      ? [
          device.physical
            ? "This is a real device leased from a Simlock pool. It is not wiped when the lease ends: Simlock removes apps that were not on it when it was enrolled (on an iPhone, not App Store or TestFlight apps) and leaves all other data, including keychain items, so call device_close with shutdown: true when you are done."
            : "This device is leased from a Simlock pool. The lease returns it to the pool, wiped, when it ends, so call device_close with shutdown: true when you are done. It starts with no apps installed.",
          host.installDirectory
            ? `agent-device accepts install for this lease only when run from ${host.installDirectory}.`
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      : host?.kind === "eas"
        ? "This is an Expo Simulators session in the cloud. It bills the Expo account per minute until it stops, so call device_close with shutdown: true when you are done. It starts with no apps installed: install-from-source <url> installs a build from a URL (iOS needs a .tar.gz containing a .app), and install uploads one from this machine."
        : device.platform === "ios"
          ? "First use builds an XCTest runner and can take a couple of minutes; later commands are fast."
          : "The Android snapshot helper installs itself on first use.";
  return [
    `The user is watching ${device.name} (${device.version}) in the Device panel.`,
    "Use device_open_app with the bundle or package ID before snapshots, screenshots, or input. Pass relaunch: true to restart the app.",
    "Use device_snapshot for accessibility refs, device_press to tap a ref, device_fill to replace text at a ref, device_scroll to scroll, and device_screenshot to look at the screen. Call device_snapshot after an unconfirmed action before sending more input.",
    `Use ${executable} only for actions the typed tools do not cover. This exact path is bound to the device and session and needs no --platform, --udid, --serial, --config or --session flags.`,
    `  ${executable} open <bundle-or-package-id> <deep-link-url>`,
    `  ${executable} alert accept`,
    `  ${executable} settings appearance dark`,
    `  ${executable} record start --scope device run.mp4  # then record stop run.mp4 from the same folder, which also receives a telemetry JSON file`,
    `  ${executable} install <app> <path-to-.app-or-.apk>`,
    `Run ${executable} help <command> for flags and ${executable} help workflow for guides.`,
    "Use the typed tools and the bound command for device interaction so the user can watch. simctl, idb, adb and ssh are available for builds, installs, code sync, Metro, port forwards, logs, test runners and operations the device tools cannot do.",
    "Each device_open returns its own command. The command is removed when the device closes or T3 Code restarts. If it is missing, call device_open again.",
    platformNotes,
  ].join("\n");
}

const requireDeviceAccess = McpInvocationContext.requireThreadMcpCapability("device").pipe(
  Effect.mapError(
    () =>
      // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; this instruction replaces the capability denial
      new DeviceToolUnavailableError({
        reason:
          "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
      }),
  ),
);

const slicePrefix = (text: string, max: number) =>
  text.slice(0, splitsSurrogatePair(text, max) ? max - 1 : max);

export const resolveHostId = Effect.fn("handlers.resolveHostId")(function* (
  hosts: ReadonlyArray<DeviceHostSummary>,
  hostId: string | undefined,
): Effect.fn.Return<DeviceHostId | undefined, DeviceToolUnavailableError> {
  if (!hostId) return undefined;
  const exact = hosts.find((host) => host.id === hostId);
  if (exact) return exact.id;
  const labelMatches = hosts.filter((host) => host.label.toLowerCase() === hostId.toLowerCase());
  if (labelMatches.length === 1) return labelMatches[0]!.id;
  const candidates = labelMatches.length > 1 ? labelMatches : hosts;
  const listed = [
    ...candidates.slice(0, 10).map((host) => `${slicePrefix(host.label, 64)} (${host.id})`),
    ...(candidates.length > 10 ? [`${candidates.length - 10} more`] : []),
  ].join(", ");
  const selector = slicePrefix(hostId, 128);
  return yield* new DeviceToolUnavailableError({
    reason:
      labelMatches.length > 1
        ? `Several device hosts are named ${selector}; pass one id: ${listed}.`
        : `No device host ${selector}. Known hosts: ${listed || "none"}.`,
  });
});

const hostName = (host: { readonly id: DeviceHostId; readonly label?: string | undefined }) =>
  host.label === undefined ? `hostId ${host.id}` : `'${host.label}' (hostId ${host.id})`;

const mapLocateErrors = <A, R>(
  effect: Effect.Effect<
    A,
    | DeviceService.DeviceHostAmbiguousError
    | DeviceService.DeviceOnOtherHostError
    | DeviceService.DeviceListFailedError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      DeviceHostAmbiguousError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is on more than one host: ${error.hosts.map(hostName).join(", ")}. Pass hostId.`,
          }),
        ),
      DeviceListFailedError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `${error.message} Call device_list to retry.`,
          }),
        ),
      DeviceOnOtherHostError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is not on ${hostName(error.host)}. It is on ${error.hosts.map(hostName).join(", ")}; pass that hostId.`,
          }),
        ),
    }),
  );

const failedHosts = <H extends { readonly id: DeviceHostId }>(
  state: { readonly hostStatuses: DeviceServiceState["hostStatuses"] },
  hosts: ReadonlyArray<H>,
) =>
  hosts.flatMap((host) => {
    const status = state.hostStatuses[host.id];
    return status?.status === "failed" && status.detail ? [{ host, detail: status.detail }] : [];
  });

const pickDevice = Effect.fn("handlers.pickDevice")(function* (
  state: {
    readonly hosts: ReadonlyArray<DeviceHostSummary>;
    readonly hostStatuses: DeviceServiceState["hostStatuses"];
    readonly devices: ReadonlyArray<DeviceSummary>;
  },
  input: {
    readonly deviceId?: DeviceId | undefined;
    readonly platform?: DevicePlatform | undefined;
    readonly hostId?: DeviceHostId | undefined;
  },
): Effect.fn.Return<DeviceSummary, DeviceToolUnavailableError, DeviceService.DeviceService> {
  if (input.deviceId !== undefined) {
    const { deviceId, hostId } = input;
    const devices = yield* DeviceService.DeviceService;
    const located = yield* devices.locateDevice({ deviceId, hostId }).pipe(mapLocateErrors);
    if (Option.isSome(located)) return located.value;
    const target =
      hostId === undefined
        ? undefined
        : (state.hosts.find((host) => host.id === hostId) ?? { id: hostId });
    const failures = failedHosts(state, target === undefined ? state.hosts : [target]).map(
      ({ host, detail }) => `${hostName(host)} failed to start: ${detail}`,
    );
    return yield* new DeviceToolUnavailableError({
      reason: [
        `No device ${deviceId} on ${target === undefined ? "any host" : hostName(target)}.`,
        ...failures,
        "Call device_list for current ids.",
      ].join(" "),
    });
  }
  const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
  const candidates = state.devices.filter(
    (device) =>
      device.hostId === hostId &&
      (input.platform === undefined || device.platform === input.platform),
  );
  if (candidates.length === 0) {
    const [failure] = failedHosts(state, [{ id: hostId }]);
    return yield* new DeviceToolUnavailableError({
      reason:
        failure !== undefined
          ? failure.detail
          : input.platform === undefined
            ? "No simulators or emulators were found. Call device_list to see why."
            : `No ${input.platform} devices were found on host ${hostId}. Call device_list to see why.`,
    });
  }
  const platforms = new Set(candidates.map((device) => device.platform));
  if (input.platform === undefined && platforms.size > 1) {
    return yield* new DeviceToolUnavailableError({
      reason: "Both iOS and Android devices are available; pass platform or deviceId.",
    });
  }
  return candidates.find((device) => device.booted) ?? candidates[0]!;
});

/**
 * agent-device refuses a device another session holds, and a thread keeps its session after its
 * run ends. Releases the claims of threads that are no longer running and returns the rest, which
 * may still be using it.
 */
const settleClaims = Effect.fn("handlers.settleClaims")(function* (opened: {
  readonly threadId: ThreadId;
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
}) {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const holders: Array<string> = [];
  for (const claim of yield* devices.agentClaims(opened)) {
    let holder: string | undefined;
    // Read once the device lifecycle lock is held, so a holder that resumed while the release
    // queued for the lock keeps its session. An unreadable thread is treated as running.
    const idle = threads.getThreadShell(claim.threadId).pipe(
      Effect.option,
      Effect.map((shell) => {
        const thread = Option.getOrUndefined(shell);
        holder = thread ? `'${slicePrefix(thread.title, 64)}' (${thread.id})` : claim.threadId;
        return (
          Option.isSome(shell) &&
          (!thread ||
            // Work the thread resumes after keeps the device; a dev server left running does not.
            (thread.activeRunId === null &&
              !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])))
        );
      }),
    );
    const released = yield* devices
      .releaseIdleClaim(claim, idle)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not release an idle thread's device claim", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    // No holder means the claim had already retired before the check.
    if (!released && holder) holders.push(holder);
  }
  return holders;
});

const toolError = (error: DeviceError | DeviceToolUnavailableError) => error;

const resolveOpenSession = Effect.fn("handlers.resolveOpenSession")(function* (
  input: DeviceToolTargetInput,
) {
  const scope = yield* requireDeviceAccess;
  const devices = yield* DeviceService.DeviceService;
  const threadId = scope.thread.threadId;
  const hostId =
    input.hostId === undefined
      ? undefined
      : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
  const target =
    input.deviceId === undefined
      ? (yield* devices.sessionsForThread(threadId)).findLast(
          (session) => hostId === undefined || session.hostId === hostId,
        )
      : Option.getOrUndefined(
          yield* devices
            .locateSession({ threadId, deviceId: input.deviceId, hostId })
            .pipe(mapLocateErrors),
        );
  if (!target) {
    return yield* new DeviceToolUnavailableError({
      reason:
        input.deviceId === undefined
          ? "No device is open in this thread. Call device_open first."
          : `Device ${input.deviceId} is not open in this thread. Call device_open first.`,
    });
  }
  return target;
});

const mutateDevice = (
  input: DeviceToolTargetInput,
  action: Parameters<typeof AgentDeviceInteraction.mutate>[1],
) =>
  resolveOpenSession(input).pipe(
    Effect.flatMap((session) => AgentDeviceInteraction.mutate(session, action, settleClaims)),
  );

const handlers = {
  device_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const state = yield* devices.list;
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const hostId = yield* resolveHostId(state.hosts, input?.hostId);
      const open = state.sessions
        .filter(
          (session) =>
            session.threadId === scope.thread.threadId &&
            (hostId === undefined || session.hostId === hostId),
        )
        .map((session) => ({ hostId: session.hostId, deviceId: session.deviceId }));
      return {
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => !hostId || id === hostId),
        ),
        hosts: hostId ? state.hosts.filter((host) => host.id === hostId) : state.hosts,
        devices: hostId
          ? state.devices.filter((device) => device.hostId === hostId)
          : state.devices,
        open,
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const known = yield* devices.state;
      const knownHostId = yield* resolveHostId(known.hosts, input.hostId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      // open checks the device itself; list only to find it, as listing waits on every host.
      const listed = known.devices.some(
        (device) => device.id === input.deviceId && device.hostId === knownHostId,
      );
      const state = listed ? known : yield* devices.list;
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const hostId = yield* resolveHostId(state.hosts, input.hostId);
      const target = yield* pickDevice(state, { ...input, hostId });
      // Resolve consent and agent connectivity before booting or registering a session.
      if (!(yield* devices.agentReadinessIfSupported(target.hostId))) {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
        });
      }
      // The client runs here even for an SSH host, whose own readiness does not install it.
      yield* devices.prepareAgentLauncher;
      const session = yield* devices
        .open(
          {
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.id,
            platform: target.platform,
          },
          {
            workspaceRoot: yield* threadWorkspaceRoot(scope.thread.threadId),
            failureScope: yield* Scope.Scope,
          },
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "DeviceOperationError" && error.operation === "list"
              ? new DeviceToolUnavailableError({
                  reason: `${DeviceService.isDeviceListFailedError(error.cause) ? error.cause.message : error.message} Call device_list to retry.`,
                })
              : error,
          ),
        );
      const after = yield* devices.state;
      const device =
        after.devices.find(
          (candidate) => candidate.hostId === session.hostId && candidate.id === session.deviceId,
        ) ?? target;
      // Target the opened device: an Expo device and its agent-device daemon
      // exist only once its session runs, and Android ids change on boot.
      const opened = {
        threadId: scope.thread.threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      };
      const holders = yield* settleClaims(opened);
      const agent = yield* devices.agentTarget(opened);
      const hostKind = after.hosts.find((host) => host.id === device.hostId)?.kind;
      const targetArgs = AgentDeviceInteraction.boundAgentDeviceArgs(device, agent);
      const launcher = yield* devices.agentLauncher({ ...opened, targetArgs });
      if (Option.isNone(launcher)) {
        return yield* new DeviceToolUnavailableError({
          reason:
            "The device was closed while device_open was preparing it. Call device_open again only if you still need it.",
        });
      }
      const command = launcher.value;
      return {
        device,
        agentDevice: { command, targetArgs, session: agent.session },
        quickStart: [
          ...(holders.length > 0
            ? [
                holders.length === 1
                  ? `Thread ${holders[0]} also has this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for that thread.`
                  : `Threads ${holders.join(", ")} also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.`,
              ]
            : []),
          agentDeviceQuickStart(
            device,
            command,
            hostKind === "simlock"
              ? {
                  kind: "simlock",
                  ...(agent.installDirectory ? { installDirectory: agent.installDirectory } : {}),
                }
              : hostKind === "eas"
                ? { kind: "eas" }
                : undefined,
            yield* HostProcess.Platform,
          ),
        ].join("\n"),
      };
    }).pipe(Effect.scoped, Effect.mapError(toolError)),
  ),
  device_open_app: McpToolAccess.actsAsCaller((input) =>
    mutateDevice(input, { kind: "open", appId: input.appId, relaunch: input.relaunch }),
  ),
  device_snapshot: McpToolAccess.readsAsCaller((input) =>
    resolveOpenSession(input).pipe(
      Effect.flatMap((session) => AgentDeviceInteraction.snapshot(session, settleClaims)),
    ),
  ),
  device_press: McpToolAccess.actsAsCaller((input) =>
    mutateDevice(input, { kind: "press", ref: input.ref }),
  ),
  device_fill: McpToolAccess.actsAsCaller((input) =>
    mutateDevice(input, { kind: "fill", ref: input.ref, text: input.text }),
  ),
  device_scroll: McpToolAccess.actsAsCaller((input) =>
    mutateDevice(input, { kind: "scroll", direction: input.direction }),
  ),
  device_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const target = yield* resolveOpenSession(input);
      const devices = yield* DeviceService.DeviceService;
      const shot = yield* devices.screenshot(target);
      const dimensions = readImageDimensions(shot.png);
      if (dimensions === null) {
        return yield* new DeviceToolUnavailableError({
          reason: "The device screenshot PNG has invalid pixel dimensions.",
        });
      }
      return {
        device: shot.device,
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(shot.png).toString("base64"),
          ...dimensions,
        },
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_close: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const deviceId = input.deviceId;
      const inputHostId =
        input.hostId === undefined
          ? undefined
          : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
      const open =
        deviceId === undefined
          ? Option.none()
          : yield* devices
              .locateSession({ threadId: scope.thread.threadId, deviceId, hostId: inputHostId })
              .pipe(mapLocateErrors);
      // An emulator can be named by its AVD; its session and input fence use the booted id.
      const target = Option.getOrElse(open, () => ({ hostId: inputHostId, deviceId }));
      yield* AgentDeviceInteraction.close({
        threadId: scope.thread.threadId,
        ...(target.hostId === undefined ? {} : { hostId: target.hostId }),
        ...(target.deviceId === undefined ? {} : { deviceId: target.deviceId }),
        ...(input.shutdown === undefined ? {} : { shutdown: input.shutdown }),
      });
      return {};
    }).pipe(Effect.mapError(toolError)),
  ),
} satisfies McpToolAccess.Handlers<typeof DeviceToolkit.tools>;

const { device_screenshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(DeviceStandardToolkit, standardHandlers);

export const layerScreenshot = McpToolAccess.toLayer(DeviceScreenshotToolkit, {
  device_screenshot,
});
