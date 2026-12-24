import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStatusSnapshot } from "@t3tools/contracts/hostStatus";
import { memo, useEffect, useRef, useState } from "react";

import {
  type HostStatusCache,
  HOST_STATUS_IDS,
  HOST_STATUS_NAMES,
  fetchHostStatus,
  hostStatusMetrics,
  observeHostStatus,
} from "../../hostStatus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { ResponsiveHostStatusPills } from "../../jones/hostStatus/ResponsiveHostStatusPills";

let retained: { environmentId: EnvironmentId; cache: HostStatusCache } | null = null;

export function clearRetainedHostStatus(environmentId: EnvironmentId) {
  if (retained?.environmentId === environmentId) retained = null;
}

export const HostStatusIndicators = memo(function HostStatusIndicators({
  environmentId,
  connected = true,
}: {
  environmentId: EnvironmentId;
  connected?: boolean;
}) {
  return (
    <EnvironmentHostStatusIndicators
      key={environmentId}
      environmentId={environmentId}
      connected={connected}
    />
  );
});

function EnvironmentHostStatusIndicators({
  environmentId,
  connected,
}: {
  environmentId: EnvironmentId;
  connected: boolean;
}) {
  const ownerWindow = useOwnerWindow();
  const [cache] = useState(() => {
    if (retained?.environmentId !== environmentId) {
      retained = { environmentId, cache: { snapshot: null, settledAt: -Infinity } };
    }
    return retained.cache;
  });
  const [snapshot, setSnapshot] = useState<HostStatusSnapshot | null>(() => cache.snapshot);
  const refreshNowRef = useRef<(() => void) | null>(null);
  const wasConnectedRef = useRef(connected);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own host-status observation and retire callbacks when the selected environment changes.
  useEffect(() => {
    let active = true;
    const stop = observeHostStatus(
      ownerWindow.document,
      (snapshot) => {
        if (active) setSnapshot(snapshot);
      },
      (signal) => fetchHostStatus(environmentId, signal),
      cache,
      {
        wakeEvents: ownerWindow,
        registerRefresh: (refreshNow) => {
          refreshNowRef.current = refreshNow;
        },
      },
    );
    return () => {
      active = false;
      refreshNowRef.current = null;
      stop();
    };
  }, [environmentId, cache, ownerWindow]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Trigger an immediate host-status refresh when the selected gateway reconnects.
  useEffect(() => {
    const wasConnected = wasConnectedRef.current;
    wasConnectedRef.current = connected;
    if (!wasConnected && connected) {
      refreshNowRef.current?.();
    }
  }, [connected]);
  const hosts = HOST_STATUS_IDS.map((id) => {
    const host = snapshot?.hosts.find((entry) => entry.id === id);
    const metrics = hostStatusMetrics(host);
    const detail = snapshot === null ? "Host status unavailable or loading" : metrics.detail;
    const name = HOST_STATUS_NAMES[id];
    return {
      id,
      metrics,
      label: `${name}: ${detail}`,
      name,
    };
  });
  return <ResponsiveHostStatusPills hosts={hosts} />;
}
