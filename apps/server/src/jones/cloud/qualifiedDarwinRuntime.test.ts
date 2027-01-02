/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import { assert, describe, it } from "@effect/vitest";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { JonesStagedArtifact } from "@t3tools/shared/jones/jonesActions";
import { vi, afterEach, beforeEach, expect } from "vite-plus/test";
import {
  darwinCleanupTimeoutMs,
  extractQualifiedDarwinRuntime,
  readQualifiedAsarMetadata,
  resolveDarwinDetachTimeoutMs,
  type DarwinStageCommand,
  type DarwinStageRunner,
} from "./qualifiedDarwinRuntime.ts";
import { QualifiedRuntimeBlockedError, recentQualifiedDigestTimings } from "./qualifiedRuntime.ts";
import { NATIVE_EFFECTS_PRODUCER_CONTRACT } from "../updates/preparation/nativeEffectsRecovery.ts";
import { signingRequirement } from "../../../../../scripts/jones/signing/policy.ts";
import { claimsSignedMacBuild, SIGNED_MAC_REQUIREMENT, verifySignedMacApp } from "./macBuild.ts";

// Staging imports Node timers directly. Route those timers through the clock controlled by Vitest.
vi.mock(import("node:timers"), async (importOriginal) => ({
  ...(await importOriginal()),
  get setTimeout() {
    return globalThis.setTimeout;
  },
  get clearTimeout() {
    return globalThis.clearTimeout;
  },
}));

it.each([
  [undefined, 15_000, 45_000],
  ["25000", 25_000, 65_000],
  ["1000", 5_000, 25_000],
  ["120000", 60_000, 135_000],
  ["9".repeat(400), 60_000, 135_000],
  ["", 15_000, 45_000],
  ["abc", 15_000, 45_000],
  ["-5000", 15_000, 45_000],
  ["15000.5", 15_000, 45_000],
  ["25000\n", 15_000, 45_000],
  ["0", 15_000, 45_000],
])("resolves detach and cleanup budgets for %j", (value, detach, cleanup) => {
  const timeout = resolveDarwinDetachTimeoutMs(
    value === undefined ? {} : { JONES_DMG_DETACH_TIMEOUT_MS: value },
  );
  assert.strictEqual(timeout, detach);
  assert.strictEqual(darwinCleanupTimeoutMs(timeout), cleanup);
});

const version = "0.0.44-preview.20261002.100.1";
const source = "a".repeat(40);
const tree = "b".repeat(40);
const expected = { version, source, tree };
function asar(
  metadata = {
    version,
    jonesSource: { repository: "Jones-Systems/Jones-Code", sha: source, tree },
  },
) {
  const packageJson = Buffer.from(JSON.stringify(metadata));
  const server = Buffer.from("server entry");
  const json = Buffer.from(
    JSON.stringify({
      files: {
        "package.json": { offset: "0", size: packageJson.length },
        apps: {
          files: {
            server: {
              files: {
                dist: {
                  files: { "bin.mjs": { offset: String(packageJson.length), size: server.length } },
                },
              },
            },
          },
        },
      },
    }),
  );
  const padded = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + padded, 4);
  prefix.writeUInt32LE(4 + padded, 8);
  prefix.writeUInt32LE(json.length, 12);
  return Buffer.concat([prefix, json, Buffer.alloc(padded - json.length), packageJson, server]);
}
async function fixture<A>(body: (root: string) => Promise<A>) {
  // hdiutil receives the canonical image path, including the /private prefix on macOS.
  const tempDir = await NodeFSP.realpath(NodeOS.tmpdir());
  const root = await NodeFSP.mkdtemp(NodePath.join(tempDir, "jones-darwin-fixture-"));
  try {
    await NodeFSP.writeFile(NodePath.join(root, "candidate.dmg"), "synthetic DMG");
    return await body(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
    await NodeAssert.rejects(NodeFSP.lstat(root), { code: "ENOENT" });
  }
}

const stagedArtifact = (root: string): JonesStagedArtifact => ({
  schema: 1,
  source: "jones-actions",
  channel: "jones-main",
  stagedHandle: "qualified-artifact",
  payloadPath: NodePath.join(root, "candidate.dmg"),
  candidate: {
    schema: 1,
    repository: "Jones-Systems/Jones-Code",
    source,
    tree,
    installedSource: "c".repeat(40),
    workflow: ".github/workflows/artifact-desktop-mac.yml",
    workflowId: 1,
    runId: 100,
    runAttempt: 1,
    ciRunId: 101,
    artifactId: 102,
    artifactName: "desktop-mac-arm64-100-1",
    artifactDigest: `sha256:${"d".repeat(64)}`,
    artifactBytes: 1,
    expiresAt: "2026-10-10T00:00:00Z",
    version,
    platform: "darwin",
    architecture: "arm64",
  },
  receipt: {
    schema: 1,
    repository: "Jones-Systems/Jones-Code",
    source,
    tree,
    workflow: ".github/workflows/artifact-desktop-mac.yml",
    event: "push",
    ref: "refs/heads/main",
    runId: "100",
    runAttempt: "1",
    version,
    platform: "darwin",
    architecture: "arm64",
    artifact: "candidate.dmg",
    sha256: "e".repeat(64),
  },
});

function withInventory(root: string, run: DarwinStageRunner): DarwinStageRunner {
  let mount: string | undefined;
  return async (command) => {
    command.signal?.throwIfAborted();
    if (command.command === "/usr/bin/hdiutil" && command.args[0] === "info")
      return {
        code: 0,
        stdout: JSON.stringify({
          images:
            mount === undefined
              ? []
              : [
                  {
                    "image-path": NodePath.join(root, "candidate.dmg"),
                    "system-entities": [
                      { "dev-entry": "/dev/disk123" },
                      { "dev-entry": "/dev/disk123s1", "mount-point": mount },
                    ],
                  },
                ],
        }),
      };
    if (command.command === "/usr/bin/plutil" && command.args[0] === "-convert")
      return { code: 0, stdout: command.stdin ?? "" };
    const result = await run(command);
    if (command.args[0] === "attach" && result.code === 0)
      mount = command.args[command.args.indexOf("-mountpoint") + 1]!;
    if (command.args[0] === "detach" && result.code === 0) mount = undefined;
    return result;
  };
}

async function cancellationFixture(
  root: string,
  detach: DarwinStageRunner,
  omitSignal = false,
): Promise<{
  readonly failure: unknown;
  readonly primary: Error;
  readonly mount: string;
  readonly calls: ReadonlyArray<DarwinStageCommand>;
  readonly provedClean: number;
  readonly nativeEffectsAt: ReadonlyArray<number>;
}> {
  const baseDir = NodePath.join(root, "home");
  const destination = NodePath.join(root, "payload");
  await NodeFSP.mkdir(NodePath.join(baseDir, "runtime"), { recursive: true });
  await NodeFSP.mkdir(destination);
  const controller = new AbortController();
  const primary = new Error("Synthetic cancellation during app copy.");
  const calls: DarwinStageCommand[] = [];
  let mount = "";
  let provedClean = 0;
  const nativeEffectsAt: number[] = [];
  const failure = await extractQualifiedDarwinRuntime({
    artifact: stagedArtifact(root),
    baseDir,
    destination,
    beforeAttach: async () => {
      nativeEffectsAt.push(calls.length);
    },
    onCleanupProved: async () => {
      await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(mount)), { code: "ENOENT" });
      // The failed copy can be what filled the disk this proof is saved to.
      assert.deepEqual(await NodeFSP.readdir(destination), []);
      provedClean += 1;
    },
    ...(omitSignal ? {} : { signal: controller.signal }),
    run: withInventory(root, async (command) => {
      calls.push(command);
      // Model the preparation runner's pre-spawn abort gate without native tools.
      (command.signal ?? controller.signal).throwIfAborted();
      if (command.command === "/usr/bin/hdiutil" && command.args[0] === "attach") {
        mount = command.args[command.args.indexOf("-mountpoint") + 1]!;
        await NodeFSP.mkdir(NodePath.join(mount, "Fixture.app"));
      } else if (command.command === "/usr/bin/ditto") {
        await NodeFSP.mkdir(command.args.at(-1)!);
        controller.abort(primary);
        throw primary;
      } else {
        assert.equal(command.command, "/usr/bin/hdiutil");
        assert.equal(command.args[0], "detach");
        assert.equal(command.args[1], "/dev/disk123");
        assert.notEqual(command.signal, controller.signal);
        return detach(command);
      }
      return { code: 0, stdout: "" };
    }),
  }).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  return { failure, primary, mount, calls, provedClean, nativeEffectsAt };
}

it("checks packed ASAR version/source and its headless server entry without launching Electron", async () => {
  await fixture(async (root) => {
    const file = NodePath.join(root, "app.asar");
    await NodeFSP.writeFile(file, asar());
    await readQualifiedAsarMetadata(file, expected);
    await NodeAssert.rejects(
      readQualifiedAsarMetadata(file, { ...expected, source: "c".repeat(40) }),
      /differs from its qualified/,
    );
    const bytes = asar();
    bytes.writeUInt32LE(32 * 1024 * 1024, 4);
    await NodeFSP.writeFile(file, bytes);
    await NodeAssert.rejects(readQualifiedAsarMetadata(file, expected), /header exceeds/);
  });
});

it.each(["extraction", "staging"] as const)(
  "stages a readonly DMG with %s verification and preserves native home state",
  async (payloadVerification) => {
    await fixture(async (root) => {
      const home = NodePath.join(root, "home");
      const destination = NodePath.join(root, "payload");
      await NodeFSP.mkdir(NodePath.join(home, "runtime"), { recursive: true });
      await NodeFSP.mkdir(destination);
      await NodeFSP.writeFile(NodePath.join(home, "native-state"), "unchanged");
      const calls: string[] = [];
      const detachCalls: ReadonlyArray<string>[] = [];
      const artifact = stagedArtifact(root);
      const before = recentQualifiedDigestTimings();
      await extractQualifiedDarwinRuntime({
        artifact,
        payloadVerification,
        destination,
        baseDir: home,
        run: withInventory(root, async ({ command, args }) => {
          calls.push(command);
          if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
            assert.include(args, "-readonly");
            assert.include(args, "-nobrowse");
            const mount = args[args.indexOf("-mountpoint") + 1]!;
            const app = NodePath.join(mount, "T3 Code (Alpha).app");
            await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(app, "Contents", "Resources"));
            await NodeFSP.writeFile(
              NodePath.join(app, "Contents", "MacOS", "T3 Code (Alpha)"),
              "native executable fixture",
              { mode: 0o700 },
            );
            await NodeFSP.writeFile(
              NodePath.join(app, "Contents", "Resources", "app.asar"),
              asar(),
            );
            await NodeFSP.writeFile(NodePath.join(app, "Contents", "Info.plist"), "plist fixture");
          } else if (command === "/usr/bin/hdiutil" && args[0] === "detach") {
            detachCalls.push(args);
            return { code: args[1] === "/dev/disk123" ? 0 : 1, stdout: "" };
          } else if (command === "/usr/bin/ditto")
            await NodeFSP.cp(args[2]!, args[3]!, { recursive: true });
          else if (command === "/usr/bin/plutil")
            return {
              code: 0,
              stdout: args[1] === "CFBundleExecutable" ? "T3 Code (Alpha)" : version,
            };
          else if (command === "/usr/bin/lipo") return { code: 0, stdout: "arm64" };
          return { code: 0, stdout: "" };
        }),
      });
      assert.deepEqual(detachCalls, [["detach", "/dev/disk123"]]);
      const measured = recentQualifiedDigestTimings().filter((timing) => !before.includes(timing));
      assert.equal(measured.length, payloadVerification === "extraction" ? 1 : 0);
      assert.equal(
        await NodeFSP.readFile(NodePath.join(home, "native-state"), "utf8"),
        "unchanged",
      );
      const wrapper = await NodeFSP.readFile(NodePath.join(destination, "t3"), "utf8");
      assert.include(wrapper, "ELECTRON_RUN_AS_NODE=1");
      assert.include(wrapper, "app.asar/apps/server/dist/bin.mjs");
      assert.isTrue(calls.every((command) => command.startsWith("/usr/bin/")));
      assert.isFalse(calls.some((command) => command.includes("Contents/MacOS")));
      assert.deepEqual(
        (await NodeFSP.readdir(NodePath.join(home, "runtime"))).filter((name) =>
          name.startsWith(".jones-dmg-mount-"),
        ),
        [],
      );
    });
  },
);

describe("the signed production build", () => {
  const WORKFLOW = ".github/workflows/jones-desktop-signing.yml";
  async function extract(
    root: string,
    options: {
      readonly stapled?: boolean;
      readonly identifier?: string;
      readonly refusedBy?: string;
    } = {},
  ) {
    const home = NodePath.join(root, "home");
    const destination = NodePath.join(root, "payload");
    await NodeFSP.mkdir(NodePath.join(home, "runtime"), { recursive: true });
    await NodeFSP.mkdir(destination);
    const base = stagedArtifact(root);
    const calls: DarwinStageCommand[] = [];
    const outcome = await extractQualifiedDarwinRuntime({
      artifact: { ...base, candidate: { ...base.candidate, workflow: WORKFLOW } },
      destination,
      baseDir: home,
      run: withInventory(root, async (input) => {
        const { command, args } = input;
        calls.push(input);
        if (args[0] === "attach") {
          const contents = NodePath.join(
            args[args.indexOf("-mountpoint") + 1]!,
            "Jones Code.app",
            "Contents",
          );
          await NodeFSP.mkdir(NodePath.join(contents, "MacOS"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(contents, "Resources"));
          await NodeFSP.writeFile(NodePath.join(contents, "MacOS", "Jones Code"), "native", {
            mode: 0o700,
          });
          await NodeFSP.writeFile(NodePath.join(contents, "Resources", "app.asar"), asar());
          await NodeFSP.writeFile(NodePath.join(contents, "Info.plist"), "plist fixture");
          if (options.stapled !== false)
            await NodeFSP.writeFile(NodePath.join(contents, "CodeResources"), "synthetic ticket");
        } else if (command === "/usr/bin/ditto")
          await NodeFSP.cp(args[2]!, args[3]!, { recursive: true });
        else if (command === options.refusedBy)
          return { code: 3, stdout: "", stderr: "synthetic refusal" };
        else if (command === "/usr/bin/plutil")
          return {
            code: 0,
            stdout:
              {
                CFBundleIdentifier: options.identifier ?? "com.jonessystems.jonescode",
                CFBundleExecutable: "Jones Code",
              }[args[1]!] ?? version,
          };
        else if (command === "/usr/bin/lipo") return { code: 0, stdout: "arm64" };
        return { code: 0, stdout: "" };
      }),
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    return { outcome, calls, destination };
  }

  it("checks the signature of the copy that will run", async () => {
    await fixture(async (root) => {
      const { outcome, calls, destination } = await extract(root);
      assert.isUndefined(outcome);
      const app = NodePath.join(destination, "Jones Code.app");
      const checks = calls.filter(({ command }) => /spctl|codesign/.test(command));
      assert.deepEqual(
        checks.map(({ command, args }) => [command, args.at(-1)]),
        [
          ["/usr/sbin/spctl", app],
          ["/usr/bin/codesign", app],
        ],
      );
      assert.include(
        await NodeFSP.readFile(NodePath.join(destination, "t3"), "utf8"),
        "Contents/MacOS/Jones Code",
      );
    });
  });

  it.each([
    ["another bundle identifier", { identifier: "com.t3tools.t3code" }, /different bundle/],
    ["no stapled ticket", { stapled: false }, /no stapled notarization ticket/],
    ["Gatekeeper's refusal", { refusedBy: "/usr/sbin/spctl" }, /spctl .*synthetic refusal/],
    ["another team's signature", { refusedBy: "/usr/bin/codesign" }, /codesign .*synthetic/],
  ] as const)("refuses an app with %s and detaches its image", async (_label, options, message) => {
    await fixture(async (root) => {
      const { outcome, calls, destination } = await extract(root, options);
      assert.instanceOf(outcome, QualifiedRuntimeBlockedError);
      assert.match((outcome as Error).message, message);
      assert.equal(calls.at(-1)?.args[0], "detach");
      assert.deepEqual(await NodeFSP.readdir(destination), []);
    });
  });
});

// Native recovery qualifies its own build's holds because they share this producer. Keep both
// sides of that contract in step: attachment, retained geometry, refusal text and effect marker.
it("leaves exactly the held geometry that native recovery proves for its own build", async () => {
  await fixture(async (root) => {
    const result = await cancellationFixture(root, async () => {
      throw new Error("Synthetic detach failure.");
    });
    const attaches = result.calls.filter(({ args }) => args[0] === "attach");
    assert.equal(attaches.length, 1);
    const attach = attaches[0]!;
    assert.equal(attach.command, NATIVE_EFFECTS_PRODUCER_CONTRACT.command);
    assert.deepEqual(
      attach.args,
      NATIVE_EFFECTS_PRODUCER_CONTRACT.attachArguments(
        result.mount,
        await NodeFSP.realpath(NodePath.join(root, "candidate.dmg")),
      ),
    );
    // The native-effects marker precedes the only attachment and is never followed by "clean".
    assert.deepEqual(result.nativeEffectsAt, [result.calls.indexOf(attach)]);
    assert.equal(result.provedClean, 0);
    const runtime = NodePath.join(root, "home", "runtime");
    assert.isTrue(NATIVE_EFFECTS_PRODUCER_CONTRACT.ownsMountPath(runtime, result.mount));
    assert.isTrue((await NodeFSP.lstat(result.mount)).isDirectory());
    assert.instanceOf(result.failure, QualifiedRuntimeBlockedError);
    const blocked = result.failure as QualifiedRuntimeBlockedError;
    assert.equal(blocked.name, "QualifiedRuntimeBlockedError");
    assert.equal(blocked.reason, "busy");
    assert.equal(NATIVE_EFFECTS_PRODUCER_CONTRACT.heldMountPath(blocked.message), result.mount);
  });
});

it("detaches the owned device after the job is cancelled and preserves the cancellation", async () => {
  await fixture(async (root) => {
    const detached: DarwinStageCommand[] = [];
    const result = await cancellationFixture(root, async (command) => {
      detached.push(command);
      return { code: 0, stdout: "" };
    });
    assert.equal(detached.length, 1);
    assert.deepEqual(detached[0]!.args, ["detach", "/dev/disk123"]);
    assert.equal(result.failure, result.primary);
    assert.equal(result.provedClean, 1);
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(result.mount)), { code: "ENOENT" });
  });
});

it("retries a failed detach with force on only the owned device", async () => {
  await fixture(async (root) => {
    const detached: DarwinStageCommand[] = [];
    const result = await cancellationFixture(root, async (command) => {
      detached.push(command);
      return { code: command.args.includes("-force") ? 0 : 1, stdout: "" };
    });
    assert.deepEqual(
      detached.map(({ args }) => args),
      [
        ["detach", "/dev/disk123"],
        ["detach", "/dev/disk123", "-force"],
      ],
    );
    assert.notEqual(detached[0]!.signal, detached[1]!.signal);
    assert.equal(result.failure, result.primary);
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(result.mount)), { code: "ENOENT" });
  });
});

it("retains the exact mount and both staging and cleanup failures when forced detach fails", async () => {
  await fixture(async (root) => {
    const ordinary = new Error("Synthetic ordinary detach failure.");
    const forced = new Error("Synthetic forced detach failure.");
    const result = await cancellationFixture(root, async ({ args }) => {
      throw args.includes("-force") ? forced : ordinary;
    });
    assert.equal(result.provedClean, 0);
    assert.instanceOf(result.failure, QualifiedRuntimeBlockedError);
    const blocked = result.failure as QualifiedRuntimeBlockedError;
    assert.equal(blocked.reason, "busy");
    assert.include(blocked.message, result.mount);
    assert.include(blocked.message, "cleanup=after-forced-detach/attachment-remains");
    assert.include(blocked.message, "failed-detach=ordinary,forced");
    assert.notInclude(blocked.message, ordinary.message);
    assert.notInclude(blocked.message, forced.message);
    assert.instanceOf(blocked.cause, AggregateError);
    const [primary, cleanup] = (blocked.cause as AggregateError).errors;
    assert.equal(primary, result.primary);
    assert.instanceOf(cleanup, AggregateError);
    assert.deepEqual((cleanup as AggregateError).errors, [ordinary, forced]);
    assert.isTrue((await NodeFSP.lstat(result.mount)).isDirectory());
    assert.deepEqual(await NodeFSP.readdir(result.mount), ["Fixture.app"]);
  });
});

it.each([
  [false, false, undefined, 15_000],
  [true, false, undefined, 15_000],
  [false, true, undefined, 15_000],
  [true, true, undefined, 15_000],
  [true, true, "120000", 60_000],
])(
  "bounds detach attempts (forced timeout=%s, no job signal=%s, override=%s)",
  async (forceTimesOut, omitSignal, override, detachTimeoutMs) => {
    await fixture(async (root) => {
      vi.stubEnv("JONES_DMG_DETACH_TIMEOUT_MS", override);
      vi.useFakeTimers();
      try {
        const ordinaryStarted = Promise.withResolvers<void>();
        const forcedStarted = Promise.withResolvers<void>();
        const detached: DarwinStageCommand[] = [];
        const pending = cancellationFixture(
          root,
          async (command) => {
            detached.push(command);
            const forced = command.args.includes("-force");
            (forced ? forcedStarted : ordinaryStarted).resolve();
            if (forced && !forceTimesOut) return { code: 0, stdout: "" };
            assert.isDefined(command.signal);
            return new Promise((_, reject) => {
              command.signal!.addEventListener("abort", () => reject(command.signal!.reason), {
                once: true,
              });
            });
          },
          omitSignal,
        );
        await ordinaryStarted.promise;
        // The bound sits above DiskArbitration's ~10.6s approval timeout, so nothing ends early.
        await vi.advanceTimersByTimeAsync(detachTimeoutMs - 1);
        assert.equal(detached.length, 1);
        assert.isFalse(detached[0]!.signal!.aborted);
        await vi.advanceTimersByTimeAsync(1);
        await forcedStarted.promise;
        assert.isTrue(detached[0]!.signal!.aborted);
        assert.isFalse(detached[1]!.signal!.aborted);
        if (forceTimesOut) {
          await vi.advanceTimersByTimeAsync(detachTimeoutMs - 1);
          assert.isFalse(detached[1]!.signal!.aborted);
          await vi.advanceTimersByTimeAsync(1);
        }
        const result = await pending;
        if (forceTimesOut) {
          assert.instanceOf(result.failure, QualifiedRuntimeBlockedError);
          const blocked = result.failure as QualifiedRuntimeBlockedError;
          assert.equal(blocked.reason, "busy");
          // Two full detach bounds leave the cleanup deadline able to run the proving inventory.
          assert.include(blocked.message, "cleanup=after-forced-detach/attachment-remains");
          assert.include(blocked.message, "failed-detach=ordinary,forced");
          assert.isTrue((await NodeFSP.lstat(result.mount)).isDirectory());
        } else {
          assert.equal(result.failure, result.primary);
          await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(result.mount)), {
            code: "ENOENT",
          });
        }
        assert.equal(vi.getTimerCount(), 0);
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });
  },
);

// macOS DiskArbitration proceeds with an unmount about 10.6s after an unresponsive approval client.
// An ordinary detach that is killed before then leaves the unmounted image attached and holds the
// stage as cleanup-unconfirmed, so a detach of this length must finish without falling to force.
it.each([11_000, 14_999])(
  "lets an ordinary detach that takes %sms finish without force or a held cleanup",
  async (duration) => {
    await fixture(async (root) => {
      vi.useFakeTimers();
      try {
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const detached: DarwinStageCommand[] = [];
        const pending = cancellationFixture(root, async (command) => {
          detached.push(command);
          started.resolve();
          // hdiutil finishes only when the test lets it, after the clock has run `duration`.
          await new Promise<void>((resolve, reject) => {
            void finish.promise.then(resolve);
            command.signal!.addEventListener("abort", () => reject(command.signal!.reason), {
              once: true,
            });
          });
          return { code: 0, stdout: "" };
        });
        await started.promise;
        await vi.advanceTimersByTimeAsync(duration);
        assert.isFalse(detached[0]!.signal!.aborted);
        finish.resolve();
        const result = await pending;
        assert.deepEqual(
          detached.map(({ args }) => args),
          [["detach", "/dev/disk123"]],
        );
        assert.isFalse(detached[0]!.signal!.aborted);
        assert.equal(result.failure, result.primary);
        assert.equal(result.provedClean, 1);
        await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(result.mount)), { code: "ENOENT" });
        assert.equal(vi.getTimerCount(), 0);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

describe("attachment inventory keeps its own short bound", () => {
  async function inventoryFixture(root: string) {
    const baseDir = NodePath.join(root, "home");
    const destination = NodePath.join(root, "payload");
    await NodeFSP.mkdir(NodePath.join(baseDir, "runtime"), { recursive: true });
    await NodeFSP.mkdir(destination);
    return { baseDir, destination, artifact: stagedArtifact(root) };
  }
  const hang = (command: DarwinStageCommand): Promise<never> =>
    new Promise((_, reject) => {
      command.signal!.addEventListener("abort", () => reject(command.signal!.reason), {
        once: true,
      });
    });

  it("ends a hung baseline inventory at 5s, before any attachment", async () => {
    await fixture(async (root) => {
      vi.useFakeTimers();
      try {
        const { baseDir, destination, artifact } = await inventoryFixture(root);
        const started = Promise.withResolvers<void>();
        const calls: DarwinStageCommand[] = [];
        const pending = extractQualifiedDarwinRuntime({
          artifact,
          baseDir,
          destination,
          run: async (command) => {
            calls.push(command);
            started.resolve();
            return hang(command);
          },
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        await started.promise;
        // The baseline deadline is measured on the real clock, so the fake timer lands a hair
        // under 5s; the bound is well below the 15s a detach may take.
        await vi.advanceTimersByTimeAsync(4_000);
        assert.isFalse(calls[0]!.signal!.aborted);
        await vi.advanceTimersByTimeAsync(1_000);
        assert.isTrue(calls[0]!.signal!.aborted);
        assert.match(String(((await pending) as Error).message), /command deadline expired/);
        assert.isFalse(calls.some(({ args }) => ["attach", "detach"].includes(args[0]!)));
        assert.equal(vi.getTimerCount(), 0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("ends the inventory that proves a slow detach at 5s and retains the mount", async () => {
    await fixture(async (root) => {
      vi.useFakeTimers();
      try {
        const { baseDir, destination, artifact } = await inventoryFixture(root);
        const detachStarted = Promise.withResolvers<void>();
        const detachFinish = Promise.withResolvers<void>();
        const proofStarted = Promise.withResolvers<void>();
        let attached = false;
        let detachedOnce = false;
        let mount = "";
        let proof: DarwinStageCommand | undefined;
        const pending = extractQualifiedDarwinRuntime({
          artifact,
          baseDir,
          destination,
          run: async (command) => {
            if (command.command === "/usr/bin/plutil")
              return { code: 0, stdout: command.stdin ?? "" };
            if (command.args[0] === "info") {
              if (detachedOnce) {
                proof = command;
                proofStarted.resolve();
                return hang(command);
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  images: attached
                    ? [
                        {
                          "image-path": artifact.payloadPath,
                          "system-entities": [
                            { "dev-entry": "/dev/disk123" },
                            { "dev-entry": "/dev/disk123s1" },
                          ],
                        },
                      ]
                    : [],
                }),
              };
            }
            if (command.args[0] === "attach") {
              mount = command.args[command.args.indexOf("-mountpoint") + 1]!;
              attached = true;
              return { code: 1, stdout: "", stderr: "synthetic partial attach diagnostic" };
            }
            assert.equal(command.args[0], "detach");
            detachStarted.resolve();
            // The test lets it finish after 11s, slower than DiskArbitration's ~10.6s.
            await detachFinish.promise;
            attached = false;
            detachedOnce = true;
            return { code: 0, stdout: "" };
          },
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        await detachStarted.promise;
        await vi.advanceTimersByTimeAsync(11_000);
        detachFinish.resolve();
        await proofStarted.promise;
        await vi.advanceTimersByTimeAsync(4_999);
        assert.isFalse(proof!.signal!.aborted);
        await vi.advanceTimersByTimeAsync(1);
        assert.isTrue(proof!.signal!.aborted);
        const failure = await pending;
        assert.instanceOf(failure, QualifiedRuntimeBlockedError);
        assert.equal((failure as QualifiedRuntimeBlockedError).reason, "busy");
        assert.include((failure as Error).message, "cleanup=after-ordinary-detach/hdiutil-info");
        assert.isTrue((await NodeFSP.lstat(mount)).isDirectory());
        assert.equal(vi.getTimerCount(), 0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

it("reconciles a failed attach that created a unique device without a mount point", async () => {
  await fixture(async (root) => {
    const baseDir = NodePath.join(root, "home");
    const destination = NodePath.join(root, "payload");
    await NodeFSP.mkdir(NodePath.join(baseDir, "runtime"), { recursive: true });
    await NodeFSP.mkdir(destination);
    await NodeFSP.writeFile(NodePath.join(root, "candidate.dmg"), "synthetic DMG");
    const artifact = stagedArtifact(root);
    const detaches: ReadonlyArray<string>[] = [];
    let attached = false;
    let mount = "";
    const inventory = () =>
      JSON.stringify({
        images: attached
          ? [
              {
                "image-path": artifact.payloadPath,
                "system-entities": [
                  { "dev-entry": "/dev/disk123" },
                  { "dev-entry": "/dev/disk123s1" },
                ],
              },
            ]
          : [],
      });
    const failure = await extractQualifiedDarwinRuntime({
      artifact,
      baseDir,
      destination,
      run: async (command) => {
        if (command.command === "/usr/bin/hdiutil" && command.args[0] === "info")
          return { code: 0, stdout: inventory() };
        if (command.command === "/usr/bin/plutil" && command.args[0] === "-convert")
          return { code: 0, stdout: command.stdin ?? "" };
        if (command.args[0] === "attach") {
          mount = command.args[command.args.indexOf("-mountpoint") + 1]!;
          attached = true;
          return { code: 1, stdout: "", stderr: "hdiutil: synthetic partial attach diagnostic" };
        }
        assert.equal(command.command, "/usr/bin/hdiutil");
        assert.equal(command.args[0], "detach");
        detaches.push(command.args);
        if (command.args[1] !== "/dev/disk123") return { code: 1, stdout: "" };
        attached = false;
        return { code: 0, stdout: "" };
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    assert.deepEqual(detaches, [["detach", "/dev/disk123"]]);
    assert.instanceOf(failure, QualifiedRuntimeBlockedError);
    assert.include((failure as Error).message, "synthetic partial attach diagnostic");
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(mount)), { code: "ENOENT" });
  });
});

it.each([
  ["no attachment", 0, false],
  ["ambiguous images", 0, true],
  ["preexisting device", 0, true],
  ["foreign mount", 0, true],
  ["missing device", 0, true],
  ["unattributed new image", 0, true],
  ["malformed inventory", 0, true],
  ["inventory lost after detach", 1, true],
  ["attachment survives detach", 2, true],
  ["device reused after detach", 1, true],
  ["force recovery", 2, false],
  ["both detach attempts fail", 2, true],
  ["incomplete attach response", 1, false],
] as const)(
  "preserves ownership and diagnostics with %s",
  async (scenario, expectedDetaches, retained) => {
    await fixture(async (root) => {
      const baseDir = NodePath.join(root, "home");
      const destination = NodePath.join(root, "payload");
      await NodeFSP.mkdir(NodePath.join(baseDir, "runtime"), { recursive: true });
      await NodeFSP.mkdir(destination);
      const artifact = stagedArtifact(root);
      let attempted = false;
      let attached = false;
      let mount = "";
      const detaches: ReadonlyArray<string>[] = [];
      const entities = () => [
        { "dev-entry": "/dev/disk123" },
        {
          "dev-entry": "/dev/disk123s1",
          ...(scenario === "foreign mount" ? { "mount-point": "/unrelated" } : {}),
        },
      ];
      const failure = await extractQualifiedDarwinRuntime({
        artifact,
        baseDir,
        destination,
        run: async (command) => {
          if (command.command === "/usr/bin/hdiutil" && command.args[0] === "info") {
            if (scenario === "inventory lost after detach" && detaches.length > 0)
              return { code: 1, stdout: "", stderr: "inventory unavailable" };
            if (scenario === "malformed inventory" && attempted)
              return { code: 0, stdout: JSON.stringify({ images: "unknown" }) };
            const images = [];
            if (
              (!attempted && scenario === "preexisting device") ||
              (detaches.length > 0 && scenario === "device reused after detach")
            )
              images.push({ "image-path": "/unrelated.dmg", "system-entities": entities() });
            else if (attached) {
              images.push({
                "image-path":
                  scenario === "unattributed new image"
                    ? "/unattributed.dmg"
                    : artifact.payloadPath,
                "system-entities": scenario === "missing device" ? [] : entities(),
              });
              if (scenario === "ambiguous images")
                images.push({
                  "image-path": artifact.payloadPath,
                  "system-entities": [{ "dev-entry": "/dev/disk124" }],
                });
            }
            return { code: 0, stdout: JSON.stringify({ images }) };
          }
          if (command.command === "/usr/bin/plutil" && command.args[0] === "-convert")
            return { code: 0, stdout: command.stdin ?? "" };
          if (command.args[0] === "attach") {
            attempted = true;
            attached = scenario !== "no attachment";
            mount = command.args[command.args.indexOf("-mountpoint") + 1]!;
            return {
              code: scenario === "incomplete attach response" ? 0 : 1,
              stdout: "",
              stderr: "primary attach diagnostic",
              timedOut: scenario === "incomplete attach response",
            };
          }
          assert.equal(command.command, "/usr/bin/hdiutil");
          assert.equal(command.args[0], "detach");
          assert.equal(command.args[1], "/dev/disk123");
          assert.isDefined(command.signal);
          detaches.push(command.args);
          if (
            scenario === "both detach attempts fail" ||
            (scenario === "force recovery" && !command.args.includes("-force"))
          )
            return { code: 1, stdout: "", stderr: "cleanup diagnostic" };
          if (scenario !== "attachment survives detach") attached = false;
          return { code: 0, stdout: "" };
        },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      assert.equal(detaches.length, expectedDetaches);
      if (expectedDetaches === 2) assert.include(detaches[1]!, "-force");
      assert.instanceOf(failure, QualifiedRuntimeBlockedError);
      const primary = retained ? ((failure as Error).cause as AggregateError).errors[0] : failure;
      assert.include((primary as Error).message, "primary attach diagnostic");
      if (retained) {
        const blocked = failure as QualifiedRuntimeBlockedError;
        assert.equal(blocked.reason, "busy");
        assert.include(blocked.message, "Staging=attach");
        assert.notInclude(blocked.message, "primary attach diagnostic");
        if (scenario === "inventory lost after detach")
          assert.include(blocked.message, "cleanup=after-ordinary-detach/hdiutil-info");
        if (scenario === "malformed inventory")
          assert.include(blocked.message, "cleanup=before-detach/inventory-shape");
        if (scenario === "ambiguous images")
          assert.include(blocked.message, "cleanup=before-detach/ownership");
        assert.isTrue((await NodeFSP.lstat(mount)).isDirectory());
      } else await NodeAssert.rejects(NodeFSP.lstat(NodePath.dirname(mount)), { code: "ENOENT" });
    });
  },
);

it.each(["preexisting image", "invalid baseline"] as const)(
  "refuses %s before attempting an attachment",
  async (scenario) => {
    await fixture(async (root) => {
      const baseDir = NodePath.join(root, "home");
      const destination = NodePath.join(root, "payload");
      await NodeFSP.mkdir(NodePath.join(baseDir, "runtime"), { recursive: true });
      await NodeFSP.mkdir(destination);
      const artifact = stagedArtifact(root);
      const calls: DarwinStageCommand[] = [];
      await NodeAssert.rejects(
        extractQualifiedDarwinRuntime({
          artifact,
          baseDir,
          destination,
          run: async (command) => {
            calls.push(command);
            if (command.command === "/usr/bin/hdiutil")
              return {
                code: 0,
                stdout: JSON.stringify({
                  images:
                    scenario === "invalid baseline"
                      ? null
                      : [
                          {
                            "image-path": artifact.payloadPath,
                            "system-entities": [{ "dev-entry": "/dev/disk123" }],
                          },
                        ],
                }),
              };
            assert.equal(command.command, "/usr/bin/plutil");
            return { code: 0, stdout: command.stdin ?? "" };
          },
        }),
        scenario === "preexisting image" ? /already has an attachment/ : /inventory is incomplete/,
      );
      assert.isFalse(calls.some((command) => ["attach", "detach"].includes(command.args[0]!)));
      assert.deepEqual(await NodeFSP.readdir(NodePath.join(baseDir, "runtime")), []);
    });
  },
);

describe("orphaned attachment reclamation and device journaling", () => {
  async function reclaimFixture(
    root: string,
    orphan: { readonly mounted?: boolean; readonly survivesDetach?: boolean },
  ) {
    const baseDir = NodePath.join(root, "home");
    const destination = NodePath.join(root, "payload");
    await NodeFSP.mkdir(NodePath.join(baseDir, "runtime"), { recursive: true });
    await NodeFSP.mkdir(destination);
    const payload = await NodeFSP.realpath(NodePath.join(root, "candidate.dmg"));
    const calls: DarwinStageCommand[] = [];
    const journaled: string[] = [];
    let orphanAttached = true;
    let mount: string | undefined;
    const copyFailure = new Error("Synthetic copy failure after attach.");
    const failure = await extractQualifiedDarwinRuntime({
      artifact: stagedArtifact(root),
      baseDir,
      destination,
      reclaimOrphanedAttachment: true,
      onAttached: async (device) => {
        journaled.push(device);
      },
      run: async (command) => {
        calls.push(command);
        if (command.command === "/usr/bin/plutil" && command.args[0] === "-convert")
          return { code: 0, stdout: command.stdin ?? "" };
        if (command.command === "/usr/bin/hdiutil" && command.args[0] === "info")
          return {
            code: 0,
            stdout: JSON.stringify({
              images: [
                ...(orphanAttached
                  ? [
                      {
                        "image-path": payload,
                        "system-entities": [
                          { "dev-entry": "/dev/disk77" },
                          {
                            "dev-entry": "/dev/disk77s1",
                            ...(orphan.mounted === true ? { "mount-point": "/Volumes/Jones" } : {}),
                          },
                        ],
                      },
                    ]
                  : []),
                ...(mount === undefined
                  ? []
                  : [
                      {
                        "image-path": payload,
                        "system-entities": [
                          { "dev-entry": "/dev/disk123" },
                          { "dev-entry": "/dev/disk123s1", "mount-point": mount },
                        ],
                      },
                    ]),
              ],
            }),
          };
        if (command.args[0] === "detach") {
          if (command.args[1] === "/dev/disk77" && orphan.survivesDetach !== true)
            orphanAttached = false;
          if (command.args[1] === "/dev/disk123") mount = undefined;
          return { code: 0, stdout: "" };
        }
        if (command.args[0] === "attach") {
          mount = command.args[command.args.indexOf("-mountpoint") + 1]!;
          await NodeFSP.mkdir(NodePath.join(mount, "Fixture.app"));
          return { code: 0, stdout: "" };
        }
        if (command.command === "/usr/bin/ditto") throw copyFailure;
        throw new Error(`Unexpected ${command.command} ${command.args.join(" ")}`);
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    const effects = calls
      .filter(({ args }) => args[0] === "attach" || args[0] === "detach")
      .map(({ args }) => (args[0] === "attach" ? "attach" : args.join(" ")));
    return { failure, copyFailure, effects, journaled };
  }

  it("detaches an unmounted orphan of the exact payload without force before attaching", async () => {
    await fixture(async (root) => {
      const result = await reclaimFixture(root, {});
      assert.equal(result.failure, result.copyFailure);
      assert.deepEqual(result.effects, ["detach /dev/disk77", "attach", "detach /dev/disk123"]);
      assert.deepEqual(result.journaled, ["/dev/disk123"]);
    });
  });

  it("refuses a mounted orphan without detaching it", async () => {
    await fixture(async (root) => {
      const result = await reclaimFixture(root, { mounted: true });
      assert.instanceOf(result.failure, QualifiedRuntimeBlockedError);
      assert.match(String((result.failure as Error).message), /already has an attachment/);
      assert.deepEqual(result.effects, []);
    });
  });

  it("refuses when the orphan survives an ordinary detach and never forces it", async () => {
    await fixture(async (root) => {
      const result = await reclaimFixture(root, { survivesDetach: true });
      assert.instanceOf(result.failure, QualifiedRuntimeBlockedError);
      assert.match(String((result.failure as Error).message), /remains after an ordinary detach/);
      assert.deepEqual(result.effects, ["detach /dev/disk77"]);
    });
  });
});

describe("the signed Mac app", () => {
  let app = "";
  beforeEach(async () => {
    app = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-mac-build-"));
    await NodeFSP.mkdir(NodePath.join(app, "Contents"));
  });
  afterEach(() => NodeFSP.rm(app, { recursive: true, force: true }));
  const staple = () =>
    NodeFSP.writeFile(NodePath.join(app, "Contents", "CodeResources"), "synthetic ticket");

  it("holds the host to the identity the signing workflow signs with", () => {
    expect(SIGNED_MAC_REQUIREMENT).toBe(signingRequirement("com.jonessystems.jonescode"));
  });

  it("asks Gatekeeper and codesign about the stapled app", async () => {
    await staple();
    const commands: string[][] = [];
    await verifySignedMacApp(app, async (command, args) => {
      commands.push([command, ...args]);
    });
    expect(commands).toEqual([
      ["/usr/sbin/spctl", "--assess", "--type", "execute", app],
      [
        "/usr/bin/codesign",
        "--verify",
        "--deep",
        "--strict",
        "-R",
        `=${SIGNED_MAC_REQUIREMENT} and notarized`,
        app,
      ],
    ]);
  });

  it("refuses an app without a stapled ticket before running anything", async () => {
    const run = async () => {
      throw new Error("No command expected.");
    };
    await expect(verifySignedMacApp(app, run)).rejects.toThrow("no stapled notarization ticket");
  });

  it.each(["/usr/sbin/spctl", "/usr/bin/codesign"])(
    "refuses an app that %s refuses",
    async (tool) => {
      await staple();
      await expect(
        verifySignedMacApp(app, async (command) => {
          if (command === tool) throw new Error("synthetic refusal");
        }),
      ).rejects.toThrow("synthetic refusal");
    },
  );

  it("accepts only a manifest that claims the whole signature", () => {
    const manifest = {
      signed: true,
      notarized: true,
      bundleIdentifier: "com.jonessystems.jonescode",
      teamId: "2CUPSQS986",
    };
    expect(claimsSignedMacBuild(manifest)).toBe(true);
    for (const change of [
      { signed: false },
      { notarized: undefined },
      { bundleIdentifier: "com.t3tools.t3code" },
      { teamId: "0000000000" },
    ])
      expect(claimsSignedMacBuild({ ...manifest, ...change })).toBe(false);
  });
});
