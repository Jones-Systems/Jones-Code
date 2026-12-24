import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  createDeviceMediaRouteManager,
  type DeviceMediaRoute,
} from "@t3tools/client-runtime/device/hub-access";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { useDeviceHubAccess, refreshDeviceHubAccess } from "../../state/device";
import type { DeviceStreamLifecycle } from "../../components/device/deviceStreamSession";

import { useStableCallback } from "../../hooks/useStableCallback";

export function useDeviceStreamRoute(input: {
  readonly environmentId: EnvironmentId;
  readonly hostId: string;
  readonly deviceId: string;
  readonly platform: string;
  readonly visible: boolean;
  readonly retire: () => void;
}) {
  const proxy = useDeviceHubAccess(input.environmentId, input.hostId);
  const identity = JSON.stringify([
    input.environmentId,
    input.hostId,
    input.deviceId,
    input.platform,
    input.visible,
  ]);
  // Returning to an earlier configuration must not revive its stopped route.
  const [owner, setOwner] = useState(() => ({ configuration: { identity }, proxy }));
  if (owner.configuration.identity !== identity || owner.proxy !== proxy) {
    setOwner({
      configuration: owner.configuration.identity === identity ? owner.configuration : { identity },
      proxy,
    });
  }
  const configuration = owner.configuration;
  const [selection, setSelection] = useState<{
    owner: typeof owner;
    route: DeviceMediaRoute;
    lifecycle: DeviceStreamLifecycle | undefined;
  } | null>(null);
  const route = selection?.owner === owner ? selection.route : null;
  const manager = useRef<ReturnType<typeof createDeviceMediaRouteManager> | null>(null);
  const refreshes = useRef<{ configuration: typeof configuration; count: number } | null>(null);
  const streamRetirement = useRef<(() => void) | null>(null);
  const bindStream = useStableCallback((stop: () => void) => {
    streamRetirement.current?.();
    streamRetirement.current = stop;
    return () => {
      if (streamRetirement.current === stop) streamRetirement.current = null;
    };
  });
  const retire = useEffectEvent(() => {
    const stop = streamRetirement.current;
    streamRetirement.current = null;
    stop?.();
    input.retire();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the visible device media route and retire its stream, tunnel and callbacks when its configuration changes.
  useEffect(() => {
    if (refreshes.current?.configuration !== configuration) {
      refreshes.current = { configuration, count: 0 };
    }
    const budget = refreshes.current;
    if (!proxy || !input.visible) return;
    let alive = true;
    let lifecycleAccess: DeviceHubAccess | null = null;
    let lifecycle: DeviceStreamLifecycle | undefined;
    const bridge = window.desktopBridge;
    const supported = bridge?.openDeviceMediaTunnel && bridge.closeDeviceMediaTunnel;
    const current = createDeviceMediaRouteManager({
      proxy,
      hostId: input.hostId,
      deviceId: input.deviceId,
      platform: input.platform,
      clientOrigin: window.location.origin,
      ...(supported
        ? {
            bridge: {
              openDeviceMediaTunnel: (request) => bridge.openDeviceMediaTunnel!(request),
              closeDeviceMediaTunnel: (id) => bridge.closeDeviceMediaTunnel!(id),
            },
          }
        : {}),
      fetch: globalThis.fetch.bind(globalThis),
      retire: () => retire(),
      onRoute: (next) => {
        if (!alive) return;
        if (next.phase === "connected") budget.count = 0;
        if (next.access !== lifecycleAccess) {
          lifecycleAccess = next.access;
          const access = next.access;
          lifecycle = access
            ? {
                bind: bindStream,
                report: (channel, connected, detail) =>
                  current.report(access, channel, connected, detail),
                unauthorized: () => current.unauthorized(access),
              }
            : undefined;
        }
        setSelection({ owner, route: next, lifecycle });
      },
      refreshAccess: () => {
        if (alive && budget.count++ === 0) refreshDeviceHubAccess(input.environmentId);
      },
    });
    manager.current = current;
    void current.start();
    return () => {
      alive = false;
      current.stop();
      if (manager.current === current) manager.current = null;
    };
  }, [
    proxy,
    owner,
    configuration,
    input.environmentId,
    input.hostId,
    input.deviceId,
    input.platform,
    input.visible,
    bindStream,
  ]);
  const report = (
    access: DeviceHubAccess,
    channel: "video" | "input",
    connected: boolean,
    detail?: string,
  ) => manager.current?.report(access, channel, connected, detail);
  const unauthorized = (access: DeviceHubAccess) => manager.current?.unauthorized(access);
  const retryAccess = () => {
    if (refreshes.current?.configuration === configuration) refreshes.current.count = 0;
    refreshDeviceHubAccess(input.environmentId);
  };
  const lifecycle = selection?.owner === owner ? selection.lifecycle : undefined;
  return { route, proxy, report, unauthorized, retryAccess, lifecycle };
}
