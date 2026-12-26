import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceActionInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceServiceState,
  DeviceSession,
} from "@t3tools/contracts/device";
import * as Cause from "effect/Cause";
import { msg, type M } from "gt-i18n";

import type { AtomCommandResult } from "../../state/runtime.ts";

export function installedAppTarget(
  environmentId: EnvironmentId,
  session: DeviceSession | undefined,
  state: Pick<DeviceServiceState, "hosts" | "devices"> | null,
) {
  if (!state || session?.platform !== "ios") return null;
  const { hostId, deviceId, threadId, openedAt } = session;
  const host = state.hosts.find((entry) => entry.id === hostId);
  if (host?.kind !== "local" && host?.kind !== "ssh") return null;
  const device = state.devices.find((entry) => entry.hostId === hostId && entry.id === deviceId);
  if (device?.platform !== "ios" || device.physical) return null;
  return {
    key: JSON.stringify(["open-app", environmentId, threadId, hostId, deviceId, openedAt]),
    environmentId,
    input: { hostId, deviceId },
  };
}

type DeviceCommand<Input> = (
  request: { environmentId: EnvironmentId; input: Input },
  options: { signal: AbortSignal },
) => Promise<AtomCommandResult<DeviceDetail, unknown>>;

export function createInstalledAppMenu(options: {
  readonly detail: DeviceCommand<DeviceDetailInput>;
  readonly action: DeviceCommand<DeviceActionInput>;
  readonly progress: (message: string | null) => void;
  readonly alert: (title: string, message: string) => void;
  readonly choose: (
    title: string,
    apps: ReadonlyArray<{ title: string; selected: boolean }>,
    select: (index: number) => Promise<void>,
  ) => Promise<void> | void;
}) {
  let key: string | null = null;
  let pending: AbortController | null = null;
  // Native dialogs can deliver an old selection after a switch, even back to the same device.
  let offered: AbortController | null = null;

  return {
    bind(targetKey: string | null) {
      key = targetKey;
      return () => {
        key = null;
        offered = null;
        if (pending) {
          pending.abort();
          pending = null;
          options.progress(null);
        }
      };
    },
    async open(target: NonNullable<ReturnType<typeof installedAppTarget>>, m: M) {
      if (key !== target.key || pending) return;
      const { environmentId, input } = target;
      const request = new AbortController();
      offered = null;
      pending = request;
      options.progress(m(msg("Loading apps…")));
      const result = await options.detail(
        { environmentId, input: { ...input, includeInstalledApps: true } },
        { signal: request.signal },
      );
      if (pending !== request) return;
      pending = null;
      options.progress(null);
      if (result._tag === "Failure") {
        options.alert(m(msg("Could not load installed apps")), String(Cause.squash(result.cause)));
        return;
      }
      const detail = result.value;
      const title = m(msg("Open app"));
      const apps =
        detail.hostId === input.hostId && detail.deviceId === input.deviceId
          ? detail.installedApps
          : null;
      if (apps === undefined)
        return options.alert(title, m(msg("This server doesn’t list installed apps.")));
      if (apps === null) return options.alert(title, m(msg("Installed apps are unavailable.")));
      if (!apps.length) return options.alert(title, m(msg("No user apps installed.")));

      offered = request;
      const choices = apps.map(({ name, id }) => ({
        title: name && name !== id ? `${name} · ${id}` : id,
        selected: id === detail.foregroundApp?.id,
      }));
      try {
        await options.choose(title, choices, async (index) => {
          if (offered !== request) return;
          offered = null;
          const app = apps[index];
          if (!app) return;
          pending = request;
          options.progress(m(msg("Opening app…")));
          const launched = await options.action(
            { environmentId, input: { ...input, type: "launchApp", appId: app.id } },
            { signal: request.signal },
          );
          if (pending !== request) return;
          pending = null;
          options.progress(null);
          if (launched._tag === "Failure") {
            options.alert(m(msg("Could not open app")), String(Cause.squash(launched.cause)));
          }
        });
      } catch {
        if (offered !== request) return;
        offered = null;
        options.alert(title, m(msg("Could not show installed apps.")));
      }
    },
  };
}
