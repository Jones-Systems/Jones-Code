import * as NodeOS from "node:os";

import { DesktopAppActivationFailure } from "@t3tools/contracts/desktopAppActivation";
import {
  JONES_RENDERER_PROFILE_DEFAULT_MS,
  JONES_RENDERER_PROFILE_GRACE_MS,
  JONES_RENDERER_PROFILE_MAX_MS,
  JONES_RENDERER_PROFILE_MIN_MS,
  JONES_RENDERER_PROFILE_VERSION,
  JonesCpuProfile,
  JonesRendererProfileResponse,
  type JonesRendererProfileRequest,
} from "@t3tools/contracts/jones/rendererProfile";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { appCommand, sendDesktopAppControlRequest } from "../../cli/app.ts";
import { baseDirFlag } from "../../cli/config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import { summarizeCpuProfile, type CpuProfileSummary } from "./cpuProfileSummary.ts";

/** Lets the desktop app report its own timeout first. */
const REPLY_MARGIN_MS = 5_000;

const isResponse = Schema.is(
  Schema.Union([JonesRendererProfileResponse, DesktopAppActivationFailure]),
);
const isProfileResponse = Schema.is(JonesRendererProfileResponse);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(JonesCpuProfile));

export class AppProfileError extends Schema.TaggedError<AppProfileError>()("AppProfileError", {
  reason: Schema.Literals([
    "ssh",
    "platform",
    "unreachable",
    "no-reply",
    "unsupported",
    "unreadable",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return {
      ssh: "`t3 app profile` only records the desktop app on the same machine. It cannot run over SSH.",
      platform: "`t3 app profile` works on macOS and Linux only.",
      unreachable:
        "Could not reach the Jones Code desktop app. Start it on this machine, then try again. For an app with its own state, pass its --base-dir.",
      "no-reply":
        "The Jones Code desktop app closed the connection or did not answer in time. Nothing keeps recording. Try again.",
      unsupported:
        "The running Jones Code desktop app cannot record a profile. Update the desktop app, then try again.",
      unreadable: "The recorded profile could not be read.",
    }[this.reason];
  }
}

export class AppProfileRefusedError extends Schema.TaggedError<AppProfileRefusedError>()(
  "AppProfileRefusedError",
  { code: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const isMissingSocket = (cause: unknown) =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ECONNREFUSED");

const recordProfile = Effect.fn("cli.app.profile.record")(function* (
  baseDirOverride: Option.Option<string>,
  durationMs: number,
) {
  const environment = yield* Config.all({
    t3Home: Config.String("T3CODE_HOME").pipe(Config.option),
    sshConnection: Config.String("SSH_CONNECTION").pipe(Config.option),
    sshTty: Config.String("SSH_TTY").pipe(Config.option),
  });
  if (Option.isSome(environment.sshConnection) || Option.isSome(environment.sshTty)) {
    return yield* new AppProfileError({ reason: "ssh" });
  }
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  if ((platform !== "darwin" && platform !== "linux") || userId === undefined) {
    return yield* new AppProfileError({ reason: "platform" });
  }
  const path = yield* Path.Path;
  const baseDir = yield* resolveBaseDir(
    Option.getOrUndefined(Option.orElse(baseDirOverride, () => environment.t3Home)),
  );
  const random = yield* SecureRandom.SecureRandom;
  const request = {
    version: JONES_RENDERER_PROFILE_VERSION,
    requestId: yield* random.uuidV4(),
    type: "jones-renderer-profile",
    durationMs,
    platform,
  } satisfies JonesRendererProfileRequest & { readonly platform: string };
  const response = yield* Effect.tryPromise({
    try: () =>
      sendDesktopAppControlRequest({
        address: resolveDesktopAppControlAddress({
          stateDir: path.join(baseDir, "userdata"),
          platform,
          tempDir: NodeOS.tmpdir(),
          userId,
          joinPath: path.join,
        }),
        userId,
        request,
        isResponse,
        timeoutMs: durationMs + JONES_RENDERER_PROFILE_GRACE_MS + REPLY_MARGIN_MS,
      }),
    catch: (cause) =>
      new AppProfileError({ reason: isMissingSocket(cause) ? "unreachable" : "no-reply", cause }),
  });
  // An older desktop app rejects the unknown request in its activation envelope.
  if (!isProfileResponse(response)) return yield* new AppProfileError({ reason: "unsupported" });
  if (!response.ok) {
    return yield* new AppProfileRefusedError({ code: response.code, detail: response.message });
  }
  return response;
});

type Recorded = Extract<JonesRendererProfileResponse, { readonly ok: true }>;

const share = (part: number, whole: number) =>
  `${(whole === 0 ? 0 : (part / whole) * 100).toFixed(1)}%`;

function formatReport(
  { path, appVersion, mainThread, longTasks }: Recorded,
  cpu: CpuProfileSummary,
) {
  const functions = (rows: CpuProfileSummary["topSelf"]) =>
    rows.map(
      (row) =>
        `  ${row.selfMs.toFixed(1).padStart(9)}  ${row.inclusiveMs.toFixed(1).padStart(9)}  ${row.name}  ${row.url === "" ? "(built in)" : `${row.url}:${row.line}:${row.column}`}`,
    );
  return [
    `Profile: ${path}`,
    `Jones Code ${appVersion}, main window, ${(cpu.sampledMs / 1_000).toFixed(1)} s`,
    ...(mainThread === null
      ? []
      : [
          `Main thread busy: ${share(mainThread.taskMs, mainThread.windowMs)} (script ${mainThread.scriptMs} ms, style ${mainThread.styleMs} ms, layout ${mainThread.layoutMs} ms)`,
        ]),
    `CPU samples busy: ${(cpu.busyShare * 100).toFixed(1)}% (JavaScript ${cpu.javascriptMs} ms, browser ${cpu.nativeMs} ms, garbage collection ${cpu.garbageCollectorMs} ms)`,
    longTasks === null
      ? "Long tasks: not available"
      : `Long tasks (50 ms or more): ${longTasks.count}, longest ${longTasks.longestMs} ms, total ${longTasks.totalMs} ms`,
    "",
    "Top functions by self time (self ms, inclusive ms)",
    ...functions(cpu.topSelf),
    "",
    "Top functions by inclusive time (self ms, inclusive ms)",
    ...functions(cpu.topInclusive),
    "",
    "Heaviest call paths",
    ...cpu.heaviestPaths.map(({ ms, frames }) => `  ${ms.toFixed(1)} ms  ${frames.join(" > ")}`),
  ].join("\n");
}

const profileCommand = Command.make("profile", {
  baseDir: baseDirFlag,
  seconds: Flag.Int("seconds").pipe(
    Flag.withSchema(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(JONES_RENDERER_PROFILE_MIN_MS / 1_000),
        Schema.isLessThanOrEqualTo(JONES_RENDERER_PROFILE_MAX_MS / 1_000),
      ),
    ),
    Flag.withDescription("How long to record, from 1 to 60 seconds. Default: 10."),
    Flag.withDefault(JONES_RENDERER_PROFILE_DEFAULT_MS / 1_000),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the summary as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Record what JavaScript keeps the running desktop app's main window busy. Saves a .cpuprofile on this machine and prints a summary.",
  ),
  Command.withHandler(
    Effect.fn("cli.app.profile")(function* (flags) {
      const recorded = yield* recordProfile(flags.baseDir, flags.seconds * 1_000);
      const fileSystem = yield* FileSystem.FileSystem;
      const cpu = yield* fileSystem.readFileString(recorded.path).pipe(
        Effect.flatMap(decodeProfile),
        Effect.map(summarizeCpuProfile),
        Effect.mapError((cause) => new AppProfileError({ reason: "unreadable", cause })),
      );
      const { path, appVersion, mainThread, longTasks } = recorded;
      yield* Console.log(
        flags.json
          ? yield* encodeJson({ path, appVersion, mainThread, longTasks, cpu })
          : formatReport(recorded, cpu),
      );
    }),
  ),
);

/** `t3 app`, with the Jones subcommand. A folder named `profile` opens with `t3 app ./profile`. */
export const jonesAppCommand = appCommand.pipe(Command.withSubcommands([profileCommand]));
