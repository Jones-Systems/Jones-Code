import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { makeDesktopServe } from "./desktopServe.ts";

const host = "node.tail.ts.net";
const oldTarget = "http://127.0.0.1:3773";
const newTarget = "http://127.0.0.1:3774";
const unrelatedTarget = "http://127.0.0.1:9000";

function serveFixture() {
  let target: string | undefined;
  let site = host;
  const writes: string[] = [];
  const layer = Layer.merge(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("unexpected command");
        const [first, second, third, fourth] = command.args;
        let stdout = "";
        if (first === "status") {
          stdout = JSON.stringify({ Self: { DNSName: `${host}.`, CapMap: { https: [] } } });
        } else if (first === "serve" && second === "status") {
          stdout = JSON.stringify(
            target === undefined
              ? {}
              : {
                  TCP: { "8443": { HTTPS: true } },
                  Web: { [`${site}:8443`]: { Handlers: { "/": { Proxy: target } } } },
                },
          );
        } else if (
          first === "serve" &&
          second === "--bg" &&
          third === "--https=8443" &&
          typeof fourth === "string"
        ) {
          target = fourth;
          writes.push(fourth);
        } else if (
          first === "serve" &&
          second === "--https=8443" &&
          third === "--set-path=/" &&
          fourth === "off"
        ) {
          target = undefined;
          writes.push("off");
        } else {
          return Effect.die(`Unexpected command: ${command.args.join(" ")}`);
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    ),
  );
  return {
    layer,
    writes,
    setMapping: (value: string, name = host) => {
      target = value;
      site = name;
    },
  };
}

it.effect.each([
  {
    scenario: "retained mapping from a crashed backend",
    prior: "owned",
    replacementSecret: "same",
    target: oldTarget,
    site: host,
    moves: true,
  },
  {
    scenario: "unverified mapping reusing the old target",
    prior: "unowned",
    replacementSecret: "same",
    target: oldTarget,
    site: host,
    moves: false,
  },
  {
    scenario: "third-party target on the current site",
    prior: "owned",
    replacementSecret: "same",
    target: unrelatedTarget,
    site: host,
    moves: false,
  },
  {
    scenario: "stale receipt on a former DNS name",
    prior: "owned",
    replacementSecret: "same",
    target: oldTarget,
    site: "former.tail.ts.net",
    moves: false,
  },
  {
    scenario: "receipt issued by a different desktop session",
    prior: "owned",
    replacementSecret: "different",
    target: oldTarget,
    site: host,
    moves: false,
  },
])("handles $scenario", ({ prior, replacementSecret, target, site, moves }) => {
  const fixture = serveFixture();
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-serve-test-" });
    const input = { stateDir, localHost: "127.0.0.1", servePort: 8443 };
    if (prior === "unowned") fixture.setMapping(oldTarget);
    const original = yield* makeDesktopServe({
      ...input,
      bootstrapSecret: "same",
      localPort: 3773,
    });
    expect(yield* original.reconcile).toBe(prior === "owned" ? "configured" : "current");

    // The old backend exits without its finalizer. An unrelated listener can now bind 3773.
    fixture.setMapping(target, site);
    const replacement = yield* makeDesktopServe({
      ...input,
      bootstrapSecret: replacementSecret,
      localPort: 3774,
    });
    expect(yield* replacement.reconcile).toBe(moves ? "configured" : "unverified");
    if (moves) {
      expect(yield* replacement.reconcile).toBe("current");
      // The old process's cleanup cannot disable the replacement mapping.
      yield* original.release;
    }
    yield* replacement.release;
    expect(fixture.writes).toEqual(
      moves ? [oldTarget, newTarget, "off"] : prior === "owned" ? [oldTarget] : [],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, fixture.layer)),
  );
});
