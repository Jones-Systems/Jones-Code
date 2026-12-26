import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeDesktopServe, releaseDisabledDesktopServe } from "./desktopServe.ts";

const host = "node.tail.ts.net";
const oldTarget = "http://127.0.0.1:3773";
const newTarget = "http://127.0.0.1:3774";
const nextTarget = "http://127.0.0.1:3775";
const unrelatedTarget = "http://127.0.0.1:9000";
const siblingTarget = "http://127.0.0.1:9100";

function serveFixture() {
  // Handlers on port 8443 under `site`, by mount.
  let handlers: Record<string, string> = {};
  let site = host;
  let offFails = false;
  const writes: string[] = [];
  const commands: string[] = [];
  const statusHooks: Array<(() => void) | undefined> = [];
  const writeHooks: Array<() => void> = [];
  const layer = Layer.merge(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("unexpected command");
        const [first, second, third, fourth] = command.args;
        commands.push(command.args.join(" "));
        let stdout = "";
        let code = 0;
        if (first === "status") {
          stdout = JSON.stringify({ Self: { DNSName: `${host}.`, CapMap: { https: [] } } });
        } else if (first === "serve" && second === "status") {
          statusHooks.shift()?.();
          stdout = JSON.stringify(
            Object.keys(handlers).length === 0
              ? {}
              : {
                  TCP: { "8443": { HTTPS: true } },
                  Web: {
                    [`${site}:8443`]: {
                      Handlers: Object.fromEntries(
                        Object.entries(handlers).map(([mount, proxy]) => [mount, { Proxy: proxy }]),
                      ),
                    },
                  },
                },
          );
        } else if (
          first === "serve" &&
          second === "--bg" &&
          third === "--https=8443" &&
          typeof fourth === "string"
        ) {
          handlers = { ...handlers, "/": fourth };
          writes.push(fourth);
          writeHooks.shift()?.();
        } else if (
          first === "serve" &&
          second === "--https=8443" &&
          third === "--set-path=/" &&
          fourth === "off"
        ) {
          if (offFails) {
            code = 1;
            writes.push("off failed");
          } else {
            const { "/": _root, ...siblings } = handlers;
            handlers = siblings;
            writes.push("off");
          }
        } else {
          return Effect.die(`Unexpected command: ${command.args.join(" ")}`);
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(code),
            }),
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
    commands,
    handlers: () => handlers,
    setMapping: (value: string | undefined, name = host) => {
      handlers = value === undefined ? {} : { "/": value };
      site = name;
    },
    addHandler: (mount: string, proxy: string) => {
      handlers = { ...handlers, [mount]: proxy };
    },
    failOff: (fails: boolean) => {
      offFails = fails;
    },
    /** Runs each hook just before the next `serve status` reads, in order. */
    beforeServeStatus: (...hooks: Array<(() => void) | undefined>) => {
      statusHooks.push(...hooks);
    },
    afterServeWrite: (hook: () => void) => {
      writeHooks.push(hook);
    },
  };
}

/** Receipt writes rename a temporary file into place; this fails those renames on demand. */
function receiptWrites() {
  let failing = false;
  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        rename: (fromPath, toPath) =>
          failing
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  description: "Forced receipt write failure.",
                }),
              )
            : fs.rename(fromPath, toPath),
      }),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
  return {
    layer,
    fail: (value: boolean) => {
      failing = value;
    },
  };
}

// Later layers win, so an override such as failing receipt writes goes last.
const runWith = (
  fixture: ReturnType<typeof serveFixture>,
  ...overrides: ReadonlyArray<Layer.Layer<FileSystem.FileSystem>>
) => Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, fixture.layer, ...overrides);

const tempState = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "t3-desktop-serve-test-" }),
);
const receiptExists = (stateDir: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`${stateDir}/desktop-serve.json`));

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
    const stateDir = yield* tempState;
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
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture)));
});

it.effect("lets the next backend move a route whose receipt commit failed after the CLI", () => {
  const fixture = serveFixture();
  const receipts = receiptWrites();
  return Effect.gen(function* () {
    const stateDir = yield* tempState;
    const input = { stateDir, localHost: "127.0.0.1", servePort: 8443, bootstrapSecret: "same" };
    const original = yield* makeDesktopServe({ ...input, localPort: 3773 });
    expect(yield* original.reconcile).toBe("configured");

    // The pending receipt lands; the Serve CLI moves the route; then the commit write fails.
    fixture.afterServeWrite(() => receipts.fail(true));
    const replacement = yield* makeDesktopServe({ ...input, localPort: 3774 });
    const failed = yield* Effect.flip(replacement.reconcile);
    expect(failed).toMatchObject({ _tag: "PlatformError" });
    expect(fixture.handlers()).toEqual({ "/": newTarget });
    receipts.fail(false);

    // That backend also exits without cleanup; the next one still proves and moves its route.
    const next = yield* makeDesktopServe({ ...input, localPort: 3775 });
    expect(yield* next.reconcile).toBe("configured");
    expect(yield* next.reconcile).toBe("current");
    yield* next.release;
    expect(fixture.writes).toEqual([oldTarget, newTarget, nextTarget, "off"]);
    expect(yield* receiptExists(stateDir)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture, receipts.layer)));
});

it.effect("drops the receipt on a confirmed conflict and never overwrites a later route", () => {
  const fixture = serveFixture();
  return Effect.gen(function* () {
    const stateDir = yield* tempState;
    const input = { stateDir, localHost: "127.0.0.1", servePort: 8443, bootstrapSecret: "same" };
    const original = yield* makeDesktopServe({ ...input, localPort: 3773 });
    expect(yield* original.reconcile).toBe("configured");

    fixture.setMapping(unrelatedTarget);
    const replacement = yield* makeDesktopServe({ ...input, localPort: 3774 });
    expect(yield* replacement.reconcile).toBe("unverified");
    expect(yield* receiptExists(stateDir)).toBe(false);

    // An independent route that happens to reuse the old target is not ours to move.
    fixture.setMapping(oldTarget);
    expect(yield* replacement.reconcile).toBe("unverified");
    yield* replacement.release;
    expect(fixture.handlers()).toEqual({ "/": oldTarget });
    expect(fixture.writes).toEqual([oldTarget]);
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture)));
});

it.effect("rechecks after recording intent and leaves a concurrent writer's route alone", () => {
  const fixture = serveFixture();
  return Effect.gen(function* () {
    const stateDir = yield* tempState;
    const input = { stateDir, localHost: "127.0.0.1", servePort: 8443, bootstrapSecret: "same" };
    const original = yield* makeDesktopServe({ ...input, localPort: 3773 });
    expect(yield* original.reconcile).toBe("configured");

    // Another writer takes the root after the first read, before the CLI would run.
    fixture.beforeServeStatus(undefined, () => fixture.setMapping(unrelatedTarget));
    const replacement = yield* makeDesktopServe({ ...input, localPort: 3774 });
    expect(yield* replacement.reconcile).toBe("unverified");
    expect(fixture.handlers()).toEqual({ "/": unrelatedTarget });
    expect(fixture.writes).toEqual([oldTarget]);
    expect(yield* receiptExists(stateDir)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture)));
});

it.effect("removes only its root beside a sibling handler on release", () => {
  const fixture = serveFixture();
  return Effect.gen(function* () {
    const stateDir = yield* tempState;
    const input = { stateDir, localHost: "127.0.0.1", servePort: 8443, bootstrapSecret: "same" };
    const serve = yield* makeDesktopServe({ ...input, localPort: 3773 });
    expect(yield* serve.reconcile).toBe("configured");
    fixture.addHandler("/other", siblingTarget);
    // Our root still answers beside the sibling; the shared port is never rewritten.
    expect(yield* serve.reconcile).toBe("current");

    yield* serve.release;
    expect(fixture.handlers()).toEqual({ "/other": siblingTarget });
    expect(fixture.writes).toEqual([oldTarget, "off"]);
    expect(yield* receiptExists(stateDir)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture)));
});

it.effect("keeps the receipt when root removal fails and finishes it with Serve disabled", () => {
  const fixture = serveFixture();
  return Effect.gen(function* () {
    const stateDir = yield* tempState;
    const input = { stateDir, localHost: "127.0.0.1", servePort: 8443, bootstrapSecret: "same" };
    const serve = yield* makeDesktopServe({ ...input, localPort: 3773 });
    expect(yield* serve.reconcile).toBe("configured");
    fixture.addHandler("/other", siblingTarget);

    fixture.failOff(true);
    yield* serve.release;
    expect(fixture.handlers()).toEqual({ "/": oldTarget, "/other": siblingTarget });
    expect(yield* receiptExists(stateDir)).toBe(true);

    // The desktop relaunches on the same port with Serve turned off in settings.
    fixture.failOff(false);
    yield* releaseDisabledDesktopServe({ stateDir, bootstrapSecret: "same" });
    expect(fixture.handlers()).toEqual({ "/other": siblingTarget });
    expect(fixture.writes).toEqual([oldTarget, "off failed", "off"]);
    expect(yield* receiptExists(stateDir)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture)));
});

it.effect("leaves Serve untouched when disabled without a receipt or with a foreign one", () => {
  const fixture = serveFixture();
  return Effect.gen(function* () {
    const stateDir = yield* tempState;
    fixture.setMapping(oldTarget);
    yield* releaseDisabledDesktopServe({ stateDir, bootstrapSecret: "same" });
    expect(fixture.commands).toEqual([]);

    fixture.setMapping(undefined);
    const other = yield* makeDesktopServe({
      stateDir,
      localHost: "127.0.0.1",
      servePort: 8443,
      bootstrapSecret: "other session",
      localPort: 3773,
    });
    expect(yield* other.reconcile).toBe("configured");
    yield* releaseDisabledDesktopServe({ stateDir, bootstrapSecret: "same" });
    expect(fixture.handlers()).toEqual({ "/": oldTarget });
    expect(fixture.writes).toEqual([oldTarget]);
  }).pipe(Effect.scoped, Effect.provide(runWith(fixture)));
});
