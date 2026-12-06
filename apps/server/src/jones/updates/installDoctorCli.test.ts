// @effect-diagnostics nodeBuiltinImport:off -- Fixture helpers are hashed and checked for the system interpreter.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  DOCTOR_HELPER_MARKER,
  doctorExitCode,
  formatDoctorReport,
  installDoctorCommand,
  selectDoctorHelper,
  type HelperCandidate,
  type InstallDoctorReport,
} from "./installDoctorCli.ts";

const sha256 = (content: string) => NodeCrypto.createHash("sha256").update(content).digest("hex");
const helperContent = (body: string) => `# ${DOCTOR_HELPER_MARKER}\n${body}`;
const candidate = (content: string, overrides: Partial<HelperCandidate> = {}): HelperCandidate => ({
  path: `/home/runtime/jones-updates/activate-v1-${sha256(content)}.py`,
  name: `activate-v1-${sha256(content)}.py`,
  content,
  mode: 0o100600,
  uid: 501,
  mtimeMs: 1,
  ...overrides,
});

const report = (overrides: Partial<InstallDoctorReport> = {}): InstallDoctorReport => ({
  protocol: 1,
  operation: "install-doctor",
  mode: "inspect",
  status: "clean",
  transactions: [],
  ...overrides,
});

describe("selectDoctorHelper", () => {
  it("selects the newest owner-only doctor-capable helper bound to its name", () => {
    const older = candidate(helperContent("older"), { mtimeMs: 1 });
    const newer = candidate(helperContent("newer"), { mtimeMs: 2 });
    expect(selectDoctorHelper([older, newer], 501)).toEqual({
      path: newer.path,
      sha256: sha256(newer.content),
    });
  });

  it.each([
    ["another owner", candidate(helperContent("x"), { uid: 0 })],
    ["group writable", candidate(helperContent("x"), { mode: 0o100620 })],
    ["world writable", candidate(helperContent("x"), { mode: 0o100602 })],
    ["no doctor support", candidate("print('legacy')\n")],
    ["content not matching its name", { ...candidate(helperContent("x")), content: "tampered" }],
    ["unpublished name", candidate(helperContent("x"), { name: "helper.py" })],
  ])("refuses a helper with %s", (_label, rejected) => {
    expect(selectDoctorHelper([rejected], 501)).toBeUndefined();
  });

  it("refuses when the owner is unknown", () => {
    expect(selectDoctorHelper([candidate(helperContent("x"))], undefined)).toBeUndefined();
  });
});

describe("doctor report", () => {
  it.each([
    ["clean", 0],
    ["fixable", 1],
    ["held", 2],
    ["refused", 3],
  ] as const)("maps %s to exit %d", (status, code) => {
    expect(doctorExitCode(report({ status }))).toBe(code);
  });

  it("summarises each entry with its invariant reason and the next step", () => {
    const text = formatDoctorReport(
      report({
        status: "held",
        active: { version: "1.2.3", sourceSha: "a".repeat(40) },
        transactions: [
          {
            store: "manual",
            transactionId: "b".repeat(64),
            class: "hold",
            reason: "pair-missing",
            phase: "held",
            stoppedAt: "swapped",
            diagnostic: "swap failed",
          },
          {
            store: "warm",
            transactionId: "c".repeat(32),
            class: "roll-forward",
            reason: "reserve-cleanup-held",
          },
        ],
      }),
      { path: "/helper.py", sha256: "d".repeat(64) },
    );
    expect(text).toContain("Install doctor (inspect): held");
    expect(text).toContain(`Active install: 1.2.3 ${"a".repeat(40)}`);
    expect(text).toContain(`manual ${"b".repeat(12)}: hold (pair-missing) phase held/swapped`);
    expect(text).toContain("recorded message: swap failed");
    expect(text).toContain(`warm ${"c".repeat(12)}: roll-forward (reserve-cleanup-held)`);
    expect(text).toContain("the doctor never changes them");
  });
});

const hasSystemPython = NodeFS.existsSync("/usr/bin/python3");

const FAKE_HELPER = `
import json, sys
args = sys.argv[1:]
with open(sys.argv[0] + '.args', 'w') as handle:
    json.dump(args, handle)
fix = '--fix' in args
status = 'clean' if fix else 'fixable'
entry = {'store': 'manual', 'transactionId': 'e' * 64, 'class': 'abort-clean', 'reason': 'pre-swap-abort'}
if fix:
    entry = dict(entry, fix={'status': 'settled'})
print(json.dumps({'protocol': 1, 'operation': 'install-doctor', 'mode': 'fix' if fix else 'inspect',
                  'status': status, 'transactions': [entry]}))
`;

const runDoctor = (args: ReadonlyArray<string>) =>
  Command.runWith(installDoctorCommand, { version: "0.0.0" })(["doctor", ...args]).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
  );

it.layer(Layer.mergeAll(NodeServices.layer, TestConsole.layer))("install doctor command", (it) => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  const fixture = Effect.fn(function* (helper: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-doctor-" });
    const updates = path.join(baseDir, "runtime", "jones-updates");
    yield* fs.makeDirectory(updates, { recursive: true });
    yield* fs.writeFileString(path.join(baseDir, "runtime", "jones-active-install.json"), "{}");
    const helperPath = path.join(updates, `activate-v1-${sha256(helper)}.py`);
    yield* fs.writeFileString(helperPath, helper, { mode: 0o600 });
    yield* fs.chmod(helperPath, 0o600);
    return { baseDir, helperPath };
  });

  it.effect.skipIf(!hasSystemPython)(
    "runs the trusted helper's doctor and exits 1 while proven fixes remain",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, helperPath } = yield* fixture(helperContent(FAKE_HELPER));
        yield* runDoctor(["--base-dir", baseDir, "--json"]);
        expect(process.exitCode).toBe(1);
        const printed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
          status: string;
          helper: { path: string };
        };
        expect(printed.status).toBe("fixable");
        expect(printed.helper.path).toBe(helperPath);
        expect(JSON.parse(yield* fs.readFileString(`${helperPath}.args`))).toEqual([
          "--manifest",
          `${baseDir}/runtime/jones-active-install.json`,
          "--install-doctor",
        ]);

        process.exitCode = undefined;
        yield* runDoctor(["--base-dir", baseDir, "--fix"]);
        expect(process.exitCode).toBeUndefined();
        expect((yield* TestConsole.logLines).at(-1)).toContain("Install doctor (fix): clean");
        expect(JSON.parse(yield* fs.readFileString(`${helperPath}.args`))).toContain("--fix");
      }).pipe(Effect.scoped),
  );

  it.effect("exits 3 without running anything when no trusted helper exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, helperPath } = yield* fixture("print('legacy helper')\n");
      yield* runDoctor(["--base-dir", baseDir]);
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain(
        "No native helper with install doctor support",
      );
      expect(yield* fs.exists(`${helperPath}.args`)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("exits 3 when the base directory has no desktop install record", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-doctor-" });
      yield* runDoctor(["--base-dir", baseDir]);
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain("No desktop install record");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses on a host that is not macOS", () =>
    Effect.gen(function* () {
      yield* Command.runWith(installDoctorCommand, { version: "0.0.0" })(["doctor"]).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain("run it on that Mac");
    }),
  );
});
