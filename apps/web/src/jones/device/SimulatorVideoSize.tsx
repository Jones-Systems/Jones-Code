import {
  type DeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { msg, T, useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { m } from "~/jones/i18n/messages";
import { refreshDeviceHubAccess } from "~/state/device";

/** serve-sim's `maxDimension`: 0 encodes the simulator's full size. */
const MAX_DIMENSION = { full: 0, smaller: 1280 } as const;
type VideoSize = keyof typeof MAX_DIMENSION;

/** `unsupported` when the server or hub has no such setting, `unknown` when it could not be read. */
type VideoSizeState = VideoSize | "loading" | "unknown" | "unsupported";

type Renewal = DeviceHubAccess | "denied" | null;

interface Target {
  readonly access: DeviceHubAccess;
  readonly deviceId: string;
  /**
   * Mints a fresh media ticket: "denied" when this client is refused, null when it failed another
   * way. Part of the atom key: keep it stable.
   */
  readonly renewAccess: (signal: AbortSignal) => Promise<Renewal>;
}

async function requestVideoSize(access: DeviceHubAccess, deviceId: string, init: RequestInit) {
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

/**
 * Reads and saves share one ticket while Tools is mounted. A media ticket lasts five minutes, so a
 * 401 renews it and tries once more. `denied` says this client is refused, so asking again is no use.
 */
const videoSizeRequestAtom = Atom.family((target: Target) =>
  Atom.make(() => {
    let access = target.access;
    let renewal: Promise<Renewal> | undefined;
    const renew = async () => {
      const next = await target.renewAccess(AbortSignal.timeout(10000)).catch(() => null);
      if (next !== null && next !== "denied") access = next;
      renewal = undefined;
      return next;
    };
    return async (init: () => RequestInit) => {
      const used = access;
      const first = await requestVideoSize(used, target.deviceId, init());
      if (first.status !== 401) return { ...first, denied: first.status === 403 };
      // Another request may have renewed the ticket while this one was out.
      const renewed = access === used ? await (renewal ??= renew()) : access;
      if (renewed === null || renewed === "denied") {
        return { ...first, denied: renewed === "denied" };
      }
      const second = await requestVideoSize(renewed, target.deviceId, init());
      return { ...second, denied: second.status === 401 || second.status === 403 };
    };
  }).pipe(Atom.withLabel(`simulator-video-size-request:${target.deviceId}`)),
);

type Selection = { readonly size: VideoSizeState; readonly saving: boolean };

/** Other viewers can change the size. Keep one read in flight while Tools is mounted. */
const videoSizeAtom = Atom.family((target: Target) =>
  Atom.writable<Selection, Selection>(
    (get) => {
      const request = get(videoSizeRequestAtom(target));
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      get.addFinalizer(() => {
        controller.abort();
        clearTimeout(timer);
      });
      const initial: Selection = { size: "loading", saving: false };
      const current = () => Option.getOrElse(get.self<Selection>(), () => initial);
      const read = async () => {
        const before = current();
        if (!before.saving) {
          const result = await request(() => ({
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          })).catch(() => null);
          if (controller.signal.aborted) return;
          // A save may have started and finished since this read left.
          if (current() === before) {
            const size = result?.size ?? (result?.status === 404 ? "unsupported" : null);
            if (size !== null && size !== before.size) get.setSelf({ size, saving: false });
            else if (before.size === "loading") get.setSelf({ size: "unknown", saving: false });
            if (size === "unsupported" || result?.denied) return;
          }
        }
        timer = setTimeout(() => void read(), 3000);
      };
      void read();
      return initial;
    },
    (context, selection) => context.setSelf(selection),
  ).pipe(Atom.withLabel(`simulator-video-size:${target.deviceId}`)),
);

export function SimulatorVideoSize(props: Target & { readonly environmentId: EnvironmentId }) {
  const { access, deviceId, environmentId, renewAccess } = props;
  const gt = useGT();
  const target = { access, deviceId, renewAccess };
  const atom = videoSizeAtom(target);
  const request = useAtomValue(videoSizeRequestAtom(target));
  const { size, saving } = useAtomValue(atom);
  const setSize = useAtomSet(atom);
  const label = gt`Video size`;
  if (size === "unsupported") return null;

  const save = async (next: VideoSize) => {
    setSize({ size, saving: true });
    const result = await request(() => ({
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxDimension: MAX_DIMENSION[next] }),
    })).catch(() => null);
    setSize({ size: result?.size ?? size, saving: false });
    if (result?.size) return;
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
