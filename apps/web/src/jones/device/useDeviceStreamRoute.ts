import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  createDeviceMediaRouteManager,
  type DeviceMediaRoute,
} from "@t3tools/client-runtime/device/hub-access";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type * as Atom from "effect/reactivity/Atom";
import {
  mintDeviceHubAccess,
  refreshDeviceHubAccess,
  useDeviceHubAccess,
} from "../../state/device";
import type {
  DeviceStreamLifecycle,
  DeviceStreamSession,
} from "../../components/device/deviceStreamSession";

interface RouteStream {
  readonly atom: Atom.Atom<DeviceStreamSession>;
  readonly mount: () => () => void;
}

interface StreamBinding {
  readonly access: DeviceHubAccess;
  readonly lifecycle: DeviceStreamLifecycle;
  readonly stream?: RouteStream;
  retire?: () => void;
  reveal?: () => void;
  release?: () => void;
  selected: boolean;
  closed: boolean;
}

export function useDeviceStreamRoute(input: {
  readonly environmentId: EnvironmentId;
  readonly hostId: string;
  readonly deviceId: string;
  readonly platform: string;
  readonly visible: boolean;
  readonly viewId?: string;
  readonly serveSimOnly?: boolean;
  readonly createSession?: (
    access: DeviceHubAccess,
    lifecycle: DeviceStreamLifecycle,
  ) => RouteStream;
  readonly retire: () => void;
}) {
  const proxy = useDeviceHubAccess(input.environmentId, input.hostId);
  const identity = JSON.stringify([
    input.environmentId,
    input.hostId,
    input.deviceId,
    input.platform,
    input.visible,
    input.viewId,
    input.serveSimOnly,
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
    binding: StreamBinding | undefined;
  } | null>(null);
  const route = selection?.owner === owner ? selection.route : null;
  const manager = useRef<ReturnType<typeof createDeviceMediaRouteManager> | null>(null);
  const refreshes = useRef<{ configuration: typeof configuration; count: number } | null>(null);
  const retire = useEffectEvent(input.retire);
  const createSession = useEffectEvent(
    (access: DeviceHubAccess, lifecycle: DeviceStreamLifecycle) =>
      input.createSession?.(access, lifecycle),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the visible device media route and retire its stream, tunnel and callbacks when its configuration changes.
  useEffect(() => {
    if (refreshes.current?.configuration !== configuration) {
      refreshes.current = { configuration, count: 0 };
    }
    const budget = refreshes.current;
    if (!proxy || !input.visible) return;
    let alive = true;
    let selected: StreamBinding | undefined;
    let warming: StreamBinding | undefined;
    const bind = (access: DeviceHubAccess, isSelected: boolean) => {
      const lifecycle: DeviceStreamLifecycle = {
        bind: (stop, reveal) => {
          if (binding.closed) {
            stop();
            return () => {};
          }
          binding.retire?.();
          binding.retire = stop;
          binding.reveal = reveal;
          return () => {
            if (binding.retire === stop) {
              delete binding.retire;
              delete binding.reveal;
            }
          };
        },
        isSelected: () => binding.selected,
        report: (channel, connected, detail, isReady) =>
          current.report(access, channel, connected, detail, isReady),
        videoRecovering: () => current.videoRecovering(access),
        unauthorized: () => current.unauthorized(access),
      };
      const stream = createSession(access, lifecycle);
      const binding: StreamBinding = {
        access,
        lifecycle,
        ...(stream ? { stream } : {}),
        selected: isSelected,
        closed: false,
      };
      return binding;
    };
    const mount = (binding: StreamBinding) => {
      const release = binding.stream?.mount();
      if (!release) return;
      if (binding.closed) release();
      else binding.release = release;
    };
    const close = (binding: StreamBinding | undefined) => {
      if (!binding || binding.closed) return;
      binding.closed = true;
      binding.retire?.();
      binding.release?.();
    };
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
      retire: () => {
        close(selected);
        selected = undefined;
        retire();
      },
      onWarmRoute: (access) => {
        close(warming);
        warming = undefined;
        if (!alive || !access) return;
        warming = bind(access, false);
        mount(warming);
      },
      onRoute: (next) => {
        if (!alive) return;
        if (next.phase === "connected") budget.count = 0;
        let fresh: StreamBinding | undefined;
        if (next.access && selected?.access !== next.access) {
          if (warming?.access === next.access) {
            selected = warming;
            warming = undefined;
            selected.selected = true;
            selected.reveal?.();
          } else {
            fresh = bind(next.access, true);
            selected = fresh;
          }
        }
        setSelection({ owner, route: next, binding: selected });
        if (fresh) mount(fresh);
      },
      ...(proxy.credentials
        ? {}
        : {
            renewProxyAccess: (signal) =>
              mintDeviceHubAccess(input.environmentId, input.hostId, signal),
          }),
      refreshAccess: () => {
        if (alive && budget.count++ === 0) refreshDeviceHubAccess(input.environmentId);
      },
    });
    manager.current = current;
    void current.start();
    return () => {
      alive = false;
      current.stop();
      close(warming);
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
  const binding = selection?.owner === owner ? selection.binding : undefined;
  return {
    route,
    proxy,
    report,
    unauthorized,
    retryAccess,
    lifecycle: binding?.lifecycle,
    sessionAtom: binding?.stream?.atom,
  };
}
