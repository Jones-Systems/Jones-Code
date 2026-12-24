import {
  type DeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT } from "gt-react";
import { useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { m } from "~/jones/i18n/messages";
import { refreshDeviceHubAccess } from "~/state/device";

/** serve-sim's `maxDimension`: 0 encodes the simulator's full size. */
const MAX_DIMENSION = { full: 0, smaller: 1280 } as const;
type VideoSize = keyof typeof MAX_DIMENSION;

/** `unsupported` when the server or hub has no such setting, `unknown` when it could not be read. */
type VideoSizeState = VideoSize | "loading" | "unknown" | "unsupported";

interface Target {
  readonly access: DeviceHubAccess;
  readonly deviceId: string;
}

async function requestVideoSize({ access, deviceId }: Target, init: RequestInit) {
  const response = await fetch(
    withDeviceHubQuery(
      `${access.httpBase}/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/stream-settings`,
      access,
    ),
    { ...init, cache: "no-store", credentials: access.credentials ? "include" : "same-origin" },
  );
  if (!response.ok) return { status: response.status, size: null };
  const settings = (await response.json()) as { maxDimension?: unknown } | null;
  const size: VideoSizeState =
    settings?.maxDimension === MAX_DIMENSION.full
      ? "full"
      : settings?.maxDimension === MAX_DIMENSION.smaller
        ? "smaller"
        : "unknown";
  return { status: response.status, size };
}

/** Read from the hub each time the control opens: the setting belongs to the simulator. */
const videoSizeAtom = Atom.family((target: Target) =>
  Atom.writable<VideoSizeState, VideoSizeState>(
    (get) => {
      const controller = new AbortController();
      get.addFinalizer(() => controller.abort());
      void requestVideoSize(target, { signal: controller.signal })
        .then(({ status, size }) => size ?? (status === 404 ? "unsupported" : "unknown"))
        .catch((): VideoSizeState => "unknown")
        .then((size) => {
          if (!controller.signal.aborted) get.setSelf(size);
        });
      return "loading";
    },
    (context, size) => context.setSelf(size),
  ).pipe(Atom.withLabel(`simulator-video-size:${target.deviceId}`)),
);

export function SimulatorVideoSize(props: Target & { readonly environmentId: EnvironmentId }) {
  const { access, deviceId, environmentId } = props;
  const gt = useGT();
  const atom = videoSizeAtom({ access, deviceId });
  const size = useAtomValue(atom);
  const setSize = useAtomSet(atom);
  const label = gt`Video size`;
  const [saving, setSaving] = useState(false);
  if (size === "unsupported") return null;

  const save = async (next: VideoSize) => {
    setSaving(true);
    const result = await requestVideoSize(props, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxDimension: MAX_DIMENSION[next] }),
    }).catch(() => null);
    setSaving(false);
    if (result?.size) return setSize(result.size);
    if (result?.status === 401) refreshDeviceHubAccess(environmentId);
    toastManager.add({
      type: "error",
      title: m(msg("Could not change the video size. Try again.")),
    });
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-h-7 items-center justify-between gap-3">
        <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
        <ToggleGroup
          aria-label={label}
          value={size === "full" || size === "smaller" ? [size] : []}
          disabled={saving || size === "loading"}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "full" || next === "smaller") void save(next);
          }}
        >
          <Toggle value="full">
            <T context="video size">Full</T>
          </Toggle>
          <Toggle value="smaller">
            <T context="video size">Smaller</T>
          </Toggle>
        </ToggleGroup>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Changes the video for everyone viewing this simulator.</T>
      </p>
    </div>
  );
}
