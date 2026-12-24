import * as Net from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
  occupiedPorts?: ReadonlySet<number>,
) {
  if (Option.isSome(configuredPort)) {
    return { port: configuredPort.value, selectedByScan: false } as const;
  }

  const net = yield* Net.NetService;
  const available = Effect.fnUntraced(function* (port: number) {
    if (occupiedPorts?.has(port)) return false;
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
  occupiedPorts?: ReadonlySet<number>,
) {
  const current = yield* exposure.backendConfig;
  if (Option.isSome(configuredPort)) return current;

  const { port } = yield* selectBackendPort(
    configuredPort,
    current.port || undefined,
    occupiedPorts,
  ).pipe(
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

// WSL2 NAT can hide Linux listeners from Windows, including listeners bound to the distro IP.
const readWslListeningPorts = Effect.fn("desktop.readWslListeningPorts")(function* (
  distro: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make("wsl.exe", ["-d", distro, "--exec", "sh", "-s"], {
    stdin: Stream.encodeText(
      Stream.make(
        "set -e\ncat /proc/net/tcp\nif [ -e /proc/net/tcp6 ]; then cat /proc/net/tcp6; fi\n",
      ),
    ),
    stderr: "ignore",
    forceKillAfter: "1 second",
  });
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(command);
      return yield* Effect.all(
        [child.exitCode, child.stdout.pipe(Stream.decodeText(), Stream.mkString)],
        {
          concurrency: 2,
        },
      );
    }),
  ).pipe(Effect.timeoutOption("10 seconds"));
  if (
    Option.isNone(output) ||
    output.value[0] !== 0 ||
    !/^\s*sl\s+local_address\s+/u.test(output.value[1])
  ) {
    return yield* PlatformError.systemError({
      _tag: "Unknown",
      module: "Net",
      method: "readWslListeningPorts",
      description: `Could not read listening TCP ports in WSL distro ${distro}.`,
    });
  }
  const ports = new Set<number>();
  for (const line of output.value[1].split("\n")) {
    const port = /^\s*\d+:\s+[\dA-F]+:([\dA-F]{4})\s+\S+\s+0A\s/iu.exec(line)?.[1];
    if (port !== undefined) ports.add(Number.parseInt(port, 16));
  }
  return ports;
});

/**
 * Ports the Windows socket scan cannot see. WSL 1 shares the Windows network stack, which that
 * scan already probes, and its `/proc/net/tcp` can be empty, so only WSL 2 reads the distro.
 */
export const readWslOccupiedPorts = (distro: {
  readonly name: string;
  readonly version: 1 | 2;
}): Effect.Effect<
  ReadonlySet<number>,
  PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  distro.version === 1 ? Effect.succeed(new Set<number>()) : readWslListeningPorts(distro.name);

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
