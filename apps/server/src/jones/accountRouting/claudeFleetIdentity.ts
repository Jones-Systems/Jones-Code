// oxlint-disable effecttsgo/node-builtin-import -- matches the fleet's non-secret identity digest.
import * as NodeCrypto from "node:crypto";

import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

const Binding = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal("host-tooling.auth-fleet-binding/v1"),
    home: Schema.String,
    role: Schema.optionalKey(Schema.String),
    host_id: Schema.String,
    accounts: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        alias: Schema.String,
        config_dir: Schema.optionalKey(Schema.NullOr(Schema.String)),
        metadata_path: Schema.optionalKey(Schema.String),
        native_cli: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const InspectRequest = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal("host-tooling.auth-fleet-wire/v1"),
    action: Schema.Literal("inspect"),
    home: Schema.String,
    host_id: Schema.String,
    provider: Schema.Literal("claude"),
    alias: Schema.String,
    credential_mode: Schema.Literal("long_lived_token"),
  }),
);
const Inspection = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Literal("inspected"),
    credential_mode: Schema.Literal("long_lived_token"),
    access_current: Schema.Literal(true),
    verified: Schema.Literal(true),
    identity_evidence: Schema.Literal("owner_attested"),
    unresolved_operation: Schema.Null,
    identity: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  }),
);

const encodeInspectRequest = Schema.encodeEffect(InspectRequest);
const decodeInspection = Schema.decodeEffect(Inspection);

export const claudeFleetLauncherAlias = (binaryPath: string) =>
  /(?:^|[/\\])claude-fleet-([a-z0-9][a-z0-9_-]*)$/.exec(binaryPath)?.[1];

/** Undefined unless this is a fleet launcher. Those refuse Claude Code's own sign-in commands. */
export function claudeFleetSignInMessage(binaryPath: string): string | undefined {
  const alias = claudeFleetLauncherAlias(binaryPath);
  return (
    alias &&
    `Claude could not authenticate the fleet account "${alias}". Its launcher refuses \`claude auth login\`, so the owner signs it in from a terminal on the fleet's controller laptop with \`auth-fleet login claude ${alias}\`. Then try again in a new thread.`
  );
}

/** The fleet's non-secret name for an email address. */
export const claudeEmailDigest = (email: string) =>
  NodeCrypto.createHash("sha256").update(email.trim().normalize("NFC").toLowerCase()).digest("hex");

/**
 * An account named only by the email the fleet's owner attested. It holds no alias, path or host,
 * so every machine derives the same one. The version keeps it apart from a full record's identity.
 */
export const claudeReceiptIdentity = (emailDigest: string) =>
  JSON.stringify(["claude-fleet-receipt-v1", emailDigest]);

/**
 * Read the local receiver's redacted identity. The receiver owns access to the credential.
 * "timeout" means a busy host did not answer in time, which says nothing about the account.
 */
export const readClaudeFleetIdentity = Effect.fn("AccountRouting.readClaudeFleetIdentity")(
  function* (input: {
    readonly binaryPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly configDir: string;
    readonly accountConfigPath: string;
    /** The email already known for this account. The receipt must name the same one. */
    readonly email?: string | undefined;
    readonly usageAccess: Effect.Effect<boolean>;
    readonly discoverCompanion?: boolean;
  }) {
    const alias = claudeFleetLauncherAlias(input.binaryPath);
    if (!alias) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostEnv = yield* HostProcess.Environment;
    const home = hostEnv.HOME ?? (yield* HostProcess.HomeDirectory);
    const uid = yield* HostProcess.UserId;
    const hostname = yield* HostProcess.Hostname;
    if (uid === undefined || !path.isAbsolute(home) || (input.environment.HOME ?? home) !== home)
      return undefined;
    const canonicalHome = yield* fs.realPath(home);
    const tooling = path.join(home, ".local", "share", "host-tooling");
    const launcher = path.join(tooling, "auth-fleet", "bin", `claude-fleet-${alias}`);
    if (input.binaryPath !== launcher) return undefined;
    const receiver = path.join(tooling, "auth-fleet", "bin", "auth-fleet-node");
    const bindingPath = path.join(tooling, "runtime", "auth-fleet-binding.json");
    for (const file of [launcher, receiver, bindingPath]) {
      if ((yield* fs.realPath(file)) !== path.join(canonicalHome, path.relative(home, file)))
        return undefined;
      const stat = yield* fs.stat(file);
      if (
        stat.type !== "File" ||
        Option.getOrUndefined(stat.uid) !== uid ||
        (stat.mode & 0o777) !== (file === bindingPath ? 0o600 : 0o700) ||
        (file === bindingPath && Number(stat.size) > 128 * 1024)
      )
        return undefined;
    }
    if (!input.usageAccess || !(yield* input.usageAccess)) return undefined;
    const binding = yield* fs
      .readFileString(bindingPath)
      .pipe(Effect.flatMap(Schema.decodeEffect(Binding)));
    if (binding.home !== home || binding.host_id !== hostname) return undefined;
    const matches = binding.accounts.filter(
      (account) => account.provider === "claude" && account.alias === alias,
    );
    const account = matches[0];
    if (
      matches.length !== 1 ||
      !account ||
      (account.config_dir ?? path.join(home, ".claude")) !== input.configDir ||
      (account.metadata_path ?? path.join(account.config_dir ?? home, ".claude.json")) !==
        input.accountConfigPath
    )
      return undefined;

    const request = yield* encodeInspectRequest({
      schema: "host-tooling.auth-fleet-wire/v1",
      action: "inspect",
      home,
      host_id: hostname,
      provider: "claude",
      alias,
      credential_mode: "long_lived_token",
    });
    if (!(yield* input.usageAccess)) return undefined;
    const result = yield* spawnAndCollect(
      receiver,
      ChildProcess.make(receiver, ["--binding", bindingPath], {
        env: { ...hostEnv, HOME: home },
        stdin: Stream.make(new TextEncoder().encode(request)),
      }),
      { maxStdoutBytes: 16 * 1024 },
    ).pipe(Effect.timeoutOption("10 seconds"));
    if (Option.isNone(result)) return "timeout" as const;
    if (result.value.code !== 0) return undefined;
    const { identity } = yield* decodeInspection(result.value.stdout);
    if (input.email !== undefined && identity !== claudeEmailDigest(input.email)) return undefined;
    const binary = account.native_cli;
    if (
      !input.discoverCompanion ||
      binding.role !== "controller" ||
      binary === undefined ||
      !path.isAbsolute(binary)
    )
      return { identity };
    const nativeBinary = yield* fs.realPath(binary).pipe(Effect.orElseSucceed(() => undefined));
    if (
      nativeBinary === undefined ||
      !nativeBinary.startsWith(canonicalHome + path.sep) ||
      claudeFleetLauncherAlias(nativeBinary) !== undefined
    )
      return { identity };
    const native = yield* fs.stat(nativeBinary).pipe(Effect.orElseSucceed(() => undefined));
    if (
      native?.type !== "File" ||
      Option.getOrUndefined(native.uid) !== uid ||
      (native.mode & 0o022) !== 0 ||
      (native.mode & 0o100) === 0
    )
      return { identity };
    // The controller's native directory for this alias is its usage companion.
    return { identity, companionBinary: nativeBinary };
  },
  Effect.orElseSucceed(() => undefined),
);
