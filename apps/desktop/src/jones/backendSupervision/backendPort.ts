import * as Net from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { DesktopServerExposure } from "../../backend/DesktopServerExposure.ts";

export const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {},
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${PROBE_HOSTS.join(", ")} between ${DEFAULT_DESKTOP_BACKEND_PORT} and ${MAX_TCP_PORT}.`;
  }
}

export const selectBackendPort = Effect.fn("desktop.selectBackendPort")(function* (
  configuredPort: Option.Option<number>,
  previousPort?: number,
) {
  if (Option.isSome(configuredPort)) {
    return { port: configuredPort.value, selectedByScan: false } as const;
  }

  const net = yield* Net.NetService;
  const available = Effect.fnUntraced(function* (port: number) {
    for (const host of PROBE_HOSTS) {
      if (!(yield* net.canListenOnHost(port, host))) return false;
    }
    return true;
  });

  if (previousPort !== undefined && (yield* available(previousPort))) {
    return { port: previousPort, selectedByScan: true } as const;
  }
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
    if (port !== previousPort && (yield* available(port))) {
      return { port, selectedByScan: true } as const;
    }
  }

  return yield* new DesktopBackendPortUnavailableError();
});

export const refreshBackendPort = Effect.fn("desktop.refreshBackendPort")(function* (
  configuredPort: Option.Option<number>,
  exposure: DesktopServerExposure["Service"],
) {
  const current = yield* exposure.backendConfig;
  if (Option.isSome(configuredPort)) return current;

  const { port } = yield* selectBackendPort(configuredPort, current.port || undefined).pipe(
    Effect.mapError((cause) =>
      PlatformError.systemError({
        _tag: "Busy",
        module: "Net",
        method: "selectBackendPort",
        description: cause.message,
        cause,
      }),
    ),
  );
  if (port === current.port) return current;
  yield* exposure.configureFromSettings({ port });
  return yield* exposure.backendConfig;
});

export const reloadAfterBackendPortChange = (input: {
  readonly initialPort: number;
  readonly readyPorts: Stream.Stream<number>;
  readonly reload: Effect.Effect<void>;
}) =>
  Effect.suspend(() => {
    let lastPort = input.initialPort;
    return input.readyPorts.pipe(
      Stream.runForEach((port) => {
        if (port === lastPort) return Effect.void;
        lastPort = port;
        return input.reload;
      }),
    );
  });
