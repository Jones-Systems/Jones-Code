import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const token = JSON.stringify({
  id_token_email: "synthetic@example.test",
  access_token: "synthetic-access",
  refresh_token: "synthetic-refresh",
});

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string | ((tokenPath: string) => string);
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly token?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(tokenPath, input.token ?? token);
  }
  const executablePath = path.join(root, "agy");
  const script = typeof input.script === "string" ? input.script : input.script(tokenPath);
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    auth: { authMethod: "oauth-personal", gcpProject: "", gcpLocation: "" },
    environment: { PATH: "/usr/bin:/bin" },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  const limits = yield* usage.probe;
  if (yield* fs.exists(path.join(profileDirectory, "usage-home"))) {
    expect(yield* fs.readDirectory(path.join(profileDirectory, "usage-home"))).toEqual([]);
  }
  return limits;
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          script: [
            `[ "$1 $2" = "usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = ${shellQuote(token)} ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.credentialFingerprint).toMatch(/^antigravity:v1:[0-9a-f]{64}$/);
        for (const privateValue of [
          "synthetic@example.test",
          "synthetic-access",
          "synthetic-refresh",
        ]) {
          expect(JSON.stringify(limits)).not.toContain(privateValue);
        }
        expect(limits.windows).toEqual([
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini Models · Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "same-account renewal",
        next: { id_token_email: "synthetic@example.test", access_token: "renewed" },
        usable: true,
      },
      {
        name: "concurrent account switch",
        next: { id_token_email: "another@example.test" },
        usable: false,
      },
    ])("fences the copied sample during $name", ({ next, usable }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          script: (tokenPath) =>
            [
              `printf '%s' ${shellQuote(JSON.stringify(next))} > ${shellQuote(tokenPath)}`,
              `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = ${shellQuote(token)} ] || exit 8`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
        });
        if (usable) {
          expect(limits.credentialFingerprint).toMatch(/^antigravity:v1:[0-9a-f]{64}$/);
          expect(limits.windows).toHaveLength(3);
        } else {
          expect(limits.unavailable?.reason).toBe("probeFailed");
          expect(limits.credentialFingerprint).toBeUndefined();
          expect(limits.windows).toEqual([]);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("still reads usable windows when the credential has no identity", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          token: "{",
          script: `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
        });
        expect(limits.credentialFingerprint).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("reports a missing credential without identity or windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ signedIn: false, script: "exit 9" });
        expect(limits.unavailable?.reason).toBe("unsupported");
        expect(limits.credentialFingerprint).toBeUndefined();
        expect(limits.windows).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a revoked OAuth grant",
        script: "echo 'invalid_grant: Token has been expired or revoked' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
        if (expected.reason === "unsupported") expect(limits.credentialFingerprint).toBeUndefined();
      }).pipe(Effect.scoped),
    );
  });
});
