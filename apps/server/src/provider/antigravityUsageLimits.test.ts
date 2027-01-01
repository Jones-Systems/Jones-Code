import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
} as const;

const USER_HOME = "/t3-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// Jones: a credential with a verified address, for the credential fingerprint.
const token = JSON.stringify({
  id_token_email: "synthetic@example.test",
  access_token: "synthetic-access",
  refresh_token: "synthetic-refresh",
});

function usageScript(groups: ReadonlyArray<unknown>) {
  const payload = {
    ...USAGE_OUTPUT,
    command: { ...USAGE_OUTPUT.command, data: { groups } },
  };
  return `printf '%s' ${shellQuote(JSON.stringify(payload))}`;
}

const writeLoginLog = `echo 'I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=person@x.com, authMethod=consumer, quotaProject=' > "$2"`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string | ((tokenPath: string) => string);
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly unified?: boolean;
  readonly token?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(tokenPath, input.token ?? "instance-token");
  }
  if (input.unified) {
    const token = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token-unified");
    yield* fs.writeFileString(token, JSON.stringify({ id_token_email: "active@example.com" }));
    yield* fs.writeFileString(`${token}-session`, "");
  }
  const executablePath = path.join(root, "agy");
  const script = typeof input.script === "string" ? input.script : input.script(tokenPath);
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    auth: { authMethod: "oauth-personal", gcpProject: "", gcpLocation: "" },
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  // Jones: older builds kept a persistent usage home in the profile; a read leaves nothing there.
  const probe = usage.probe.pipe(
    Effect.tap(() =>
      Effect.gen(function* () {
        if (yield* fs.exists(path.join(profileDirectory, "usage-home"))) {
          expect(yield* fs.readDirectory(path.join(profileDirectory, "usage-home"))).toEqual([]);
        }
      }),
    ),
  );
  return { ...usage, probe, profileDirectory };
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ] || exit 7`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            writeLoginLog,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(yield* usage.accountEmail).toBe("person@x.com");
        // Neither credential includes an email. Replacing it invalidates the CLI's last address.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "another-token",
        );
        expect(yield* usage.accountEmail).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("discards an in-flight reading when an email-less token is replaced", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            'if grep -q instance-token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; then',
            '  echo replacement > "$(dirname "$0")/profile/antigravity-acp/antigravity-oauth-token"',
            `  printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            "else",
            "  echo 'Please sign in' >&2; exit 1",
            "fi",
          ].join("\n"),
        });
        const result = yield* usage.probe;
        expect(result.windows).toEqual([]);
        expect(result.unavailable?.message).toContain("Sign in");
      }).pipe(Effect.scoped),
    );

    it.effect("requires sign-in without probing the user's home when no profile token exists", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          signedIn: false,
          script: "exit 9",
        });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject({
          reason: "unsupported",
          message: expect.stringContaining("Sign in"),
        });
        expect(limits.credentialFingerprint).toBeUndefined();
        expect(yield* usage.accountEmail).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    // mise 2026.12 resolves a shim's tool from its data dir under $HOME and exits 1 when it is missing.
    it.effect("reads usage when agy is a mise shim that needs the user's home", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-mise-home-" });
        const installed = path.join(userHome, ".local/share/mise/installs/agy/1.5.30/bin/agy");
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(
          installed,
          [
            "#!/bin/sh",
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        );
        yield* fs.chmod(installed, 0o755);
        const mise = path.join(userHome, ".local/bin/mise");
        yield* fs.makeDirectory(path.dirname(mise), { recursive: true });
        yield* fs.writeFileString(
          mise,
          [
            "#!/bin/sh",
            `tool="\${MISE_DATA_DIR:-$HOME/.local/share/mise}/installs/agy/1.5.30/bin/agy"`,
            `if [ "$(basename "$0")" = mise ]; then [ "$1 $2" = "which agy" ] && [ -x "$tool" ] && echo "$tool" && exit 0; exit 1; fi`,
            `[ -x "$tool" ] || { echo "mise ERROR agy is not a valid shim." >&2; exit 1; }`,
            `exec "$tool" "$@"`,
          ].join("\n"),
        );
        yield* fs.chmod(mise, 0o755);
        const shim = path.join(userHome, ".local/share/mise/shims/agy");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.symlink(mise, shim);

        const profileDirectory = path.join(userHome, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "instance-token",
        );
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          auth: { authMethod: "oauth-personal", gcpProject: "", gcpLocation: "" },
          environment: {
            PATH: `${path.dirname(shim)}:${path.dirname(mise)}:/usr/bin:/bin`,
            HOME: userHome,
          },
          executable: Effect.succeed({ executablePath: shim, version: "1.5.30" }),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("uses the active unified sign-in even when the old account is still on disk", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          unified: true,
          version: "1.5.30",
          script: [
            `token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ] || exit 1`,
            `[ -f "$token-unified-session" ] && [ ! -e "$token" ] || exit 1`,
            `grep -q 'active@example.com' "$token-unified" || exit 1`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect((yield* usage.probe).windows).toHaveLength(3);
        expect(yield* usage.accountEmail).toBe("active@example.com");
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                    { id: "3p-daily", name: "Daily", window: "daily", remaining_fraction: 1 },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const usage = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        const limits = yield* usage.probe;
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Session"],
          ["gemini-weekly", "Weekly"],
          ["3p-5h", "Claude and GPT session"],
          ["3p-weekly", "Claude and GPT weekly"],
          ["3p-daily", "Claude and GPT Daily"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("fingerprints the instance's verified credential without exposing it", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          token,
          script: [
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = ${shellQuote(token)} ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.credentialFingerprint).toMatch(/^antigravity:v1:[0-9a-f]{64}$/);
        for (const privateValue of ["synthetic-access", "synthetic-refresh"]) {
          expect(JSON.stringify(limits)).not.toContain(privateValue);
        }
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps usable buckets across malformed groups and buckets", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const [gemini, thirdParty] = USAGE_OUTPUT.command.data.groups;
        const usage = yield* probeWith({
          token,
          script: usageScript([
            { buckets: "malformed" },
            {
              ...gemini,
              buckets: [
                { id: "malformed", remaining_fraction: 0.5, reset_time: 123 },
                ...gemini.buckets,
              ],
            },
            thirdParty,
          ]),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows.map((window) => window.id)).toEqual([
          "gemini-5h",
          "gemini-weekly",
          "3p-5h",
        ]);
        expect(limits.credentialFingerprint).toMatch(/^antigravity:v1:[0-9a-f]{64}$/);
      }).pipe(Effect.scoped),
    );

    it.effect("ignores additive fields and preserves unknown quota windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: usageScript([
            {
              name: "Gemini Models",
              models: ["future-model"],
              buckets: [
                {
                  id: "gemini-custom",
                  name: "New limit",
                  window: "constructor",
                  remaining_fraction: 0.75,
                  future_metadata: { remaining_amount: 300 },
                },
              ],
            },
          ]),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          { id: "gemini-custom", kind: "other", label: "Gemini New limit", usedPercent: 25 },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reports unavailable when only disabled or invalid buckets remain", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: usageScript([
            {
              buckets: [
                { id: "disabled", disabled: true, remaining_fraction: 0.5 },
                { id: "too-low", remaining_fraction: -0.01 },
                { id: "too-high", remaining_fraction: 1.01 },
                { id: "omitted" },
              ],
            },
          ]),
        });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toEqual({
          reason: "probeFailed",
          message: "Antigravity did not return usable quota information.",
        });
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
        const usage = yield* probeWith({
          token,
          script: (tokenPath) =>
            [
              `printf '%s' ${shellQuote(JSON.stringify(next))} > ${shellQuote(tokenPath)}`,
              `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = ${shellQuote(token)} ] || exit 8`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
        });
        const limits = yield* usage.probe;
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
        const usage = yield* probeWith({
          token: "{",
          script: `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
        });
        const limits = yield* usage.probe;
        expect(limits.credentialFingerprint).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a managed account whose CLI directs the user to their administrator",
        script: `printf '%s' ${shellQuote(
          JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    description: "Contact your administrator for usage details.",
                    buckets: [],
                  },
                  { name: "Third-Party Models", buckets: [] },
                ],
              },
            },
          }),
        )}`,
        expected: { reason: "unsupported", message: expect.stringContaining("administrator") },
        externalUsage: {
          label: "Antigravity quota",
          url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
        },
      },
      {
        name: "an unexplained empty quota response",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}'`,
        expected: { reason: "probeFailed" },
      },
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
      {
        name: "full per-model buckets without a window or reset",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-a","remaining_fraction":1},{"id":"gemini-b","remaining_fraction":1}]}]}}}'`,
        expected: { reason: "unsupported" },
      },
    ])("reports $name as unavailable", ({ script, version, expected, externalUsage }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
        if (expected.reason === "unsupported") expect(limits.credentialFingerprint).toBeUndefined();
        expect(limits.externalUsage).toEqual(externalUsage);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "the token file's account",
        token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing without a token file", token: undefined, expected: undefined },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
      {
        name: "nothing for an empty email",
        token: JSON.stringify({ id_token_email: "" }),
        expected: undefined,
      },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-email-" });
        if (token !== undefined) {
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            token,
          );
        }
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          auth: { authMethod: authMethod ?? "oauth-personal", gcpProject: "", gcpLocation: "" },
          environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );
  });
});
