import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { TextGenerationError } from "@t3tools/contracts/git";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { deepMerge } from "@t3tools/shared/Struct";

import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import {
  hasClaudeManagedMcpConfig,
  makeClaudeEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import {
  readClaudeLaunchArgSettings,
  readClaudeUserSettings,
} from "../provider/Drivers/ClaudeSkills.ts";
import { classifyClaudeEvaluatorLaunchArgs } from "./jones/claudeEvaluatorLaunch.ts";
import { claudeCommandFailure } from "./jones/claudeCommandFailure.ts";
import * as ServerConfig from "../config.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";

const CLAUDE_TIMEOUT_MS = 180_000;
/** `--tools` takes bare names; patterns go in the allow list. */
const CLAUDE_INVESTIGATION_TOOLS = "Read,Grep,Glob,Bash";
/** In dontAsk mode every call outside this list, Bash included, is refused; investigationSettings keeps settings from adding to it. */
const CLAUDE_INVESTIGATION_ALLOWED = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
].join(",");
// Denies override allows; block git --output/-o because allowed trailing args can otherwise write anywhere.
const CLAUDE_INVESTIGATION_DENIED = ["Bash(git * --output*)", "Bash(git * -o *)"].join(",");

/**
 * Settings for an investigation, which runs with `--setting-sources ""`: the user's settings file
 * and the launch argument's settings as Claude Code would merge them, keeping from `permissions`
 * only the deny rules. Allow rules, extra directories and a default mode would approve calls
 * beyond the investigation's own list.
 */
function investigationSettings(
  userSettings: Record<string, unknown> | undefined,
  launchArgSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const { permissions: _, ...settings } = deepMerge(userSettings ?? {}, launchArgSettings ?? {});
  const deny = [userSettings, launchArgSettings].flatMap((source) => {
    const permissions = source?.permissions;
    return Predicate.isObject(permissions) && Array.isArray(permissions.deny)
      ? permissions.deny
      : [];
  });
  return deny.length > 0 ? { ...settings, permissions: { deny: [...new Set(deny)] } } : settings;
}

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
// Claude Code before 2.0.63 exits with this on stderr; those runs retry without the flag.
const NO_SESSION_PERSISTENCE_REJECTED = `error: unknown option '${NO_SESSION_PERSISTENCE}'`;
// Only a rejection of images as such marks a model text-only, not a size or count limit.
const IMAGES_UNSUPPORTED =
  /image[^\n]*(?:not support|unsupported)|(?:not support|unsupported)[^\n]*image/i;

const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.String,
  structured_output: Schema.optionalKey(Schema.Unknown),
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

// Only `success` results carry `result`; error subtypes such as
// error_max_structured_output_retries report through `errors` instead.
const ClaudeErrorResult = Schema.Struct({
  is_error: Schema.Literal(true),
  result: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(Schema.Unknown),
});
const isClaudeErrorResult = Schema.is(ClaudeErrorResult);
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isClaudeResultFrame = Schema.is(Schema.Struct({ type: Schema.Literal("result") }));
const decodeClaudeTerminalFrame = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: Schema.String,
    is_error: Schema.Boolean,
    structured_output: Schema.optionalKey(Schema.Unknown),
    result: Schema.optionalKey(Schema.Unknown),
    errors: Schema.optionalKey(Schema.Unknown),
  }),
);

function decodeClaudeStreamResult(stdout: string) {
  for (const line of stdout.split("\n").reverse()) {
    const frame = Option.getOrUndefined(decodeJsonOption(line));
    if (!isClaudeResultFrame(frame)) continue;
    const result = Option.getOrUndefined(decodeClaudeTerminalFrame(frame));
    return result?.is_error || result?.subtype === "success" ? result : undefined;
  }
  return undefined;
}

// Claude reports JSON errors on stdout; stderr may contain only wrapper notices.
function claudeErrorResult(output: unknown, surfaceErrorList: boolean): string | undefined {
  const messages: ReadonlyArray<unknown> = Array.isArray(output) ? output : [output];
  const errors = messages.filter(isClaudeErrorResult);
  const details = errors.map((message) => {
    if (typeof message.result === "string") return message.result.trim();
    // The errors list is opaque to a remote evaluator, so it never reaches the caller.
    if (!surfaceErrorList || !Array.isArray(message.errors)) return "";
    return (
      message.errors
        .filter((error): error is string => typeof error === "string")
        // error_during_execution mixes CLI telemetry into the list.
        .filter((error) => !error.startsWith("[ede_diagnostic]"))
        .join("\n")
        .trim()
    );
  });
  return (
    details.findLast((detail) => detail.length > 0) ??
    (errors.length > 0 ? "Claude CLI reported an error without details." : undefined)
  );
}

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
  routeModelCatalog: (
    catalog: ClaudeModelCatalog,
    cwd: string,
  ) => Effect.Effect<ClaudeModelCatalog> = Effect.succeed,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );
  // Models that failed with images and then succeeded without them; later runs skip the image attempt.
  const textOnlyModels = new Set<string>();

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  const readImageBlocks = Effect.fn("readImageBlocks")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    const blocks: Array<{
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }> = [];
    for (const attachment of attachments ?? []) {
      if (attachment.type !== "image") continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) continue;
      const bytes = yield* fileSystem
        .readFile(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!bytes) continue;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
          data: Buffer.from(bytes).toString("base64"),
        },
      });
    }
    return blocks;
  });

  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    investigate,
    attachments,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"] | Scope.Scope
  > {
    const isEvaluation = operation === "evaluateRemoteRequest";
    const evaluatorLaunch = isEvaluation
      ? classifyClaudeEvaluatorLaunchArgs(claudeSettings)
      : undefined;
    if (evaluatorLaunch?.qualified === false) {
      return yield* new TextGenerationError({ operation, detail: evaluatorLaunch.detail });
    }
    const workingDirectory =
      operation === "generateThreadTitle" || isEvaluation
        ? yield* fileSystem
            .makeTempDirectoryScoped({
              prefix: isEvaluation ? "t3code-claude-evaluation-" : "t3code-claude-title-",
            })
            .pipe(
              Effect.mapError((cause) =>
                normalizeCliError(
                  "claude",
                  operation,
                  cause,
                  isEvaluation
                    ? "Failed to create evaluation directory"
                    : "Failed to create title directory",
                ),
              ),
            )
        : cwd;
    const catalog = yield* routeModelCatalog(yield* scopedModelCatalog, workingDirectory);
    const resolvedModelSelection = {
      ...modelSelection,
      model: resolveClaudeModelSlug(catalog, modelSelection.model),
    };
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeCatalogModelCapabilities(catalog, resolvedModelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: resolvedModelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(resolvedModelSelection, "effort");
    const resolvedEffort = resolveClaudeCatalogEffort(
      catalog,
      resolvedModelSelection.model,
      rawEffortSelection,
    );
    const cliEffort = normalizeClaudeCatalogEffort(
      catalog,
      resolvedEffort,
      resolvedModelSelection.model,
    );
    const ultracode = findDescriptor("ultracode")?.currentValue;
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    // Only a chosen value; otherwise Claude Code's own default applies, as in chat turns.
    const thinking =
      thinkingDescriptor?.type === "boolean"
        ? getModelSelectionBooleanOptionValue(resolvedModelSelection, "thinking")
        : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const launchArgSettings = isEvaluation
      ? undefined
      : yield* readClaudeLaunchArgSettings({
          settings: claudeSettings,
          cwd,
          fileSystem,
          path,
        }).pipe(
          Effect.mapError(
            (cause) => new TextGenerationError({ operation, detail: cause.message, cause }),
          ),
        );
    const settings = {
      ...(investigate
        ? investigationSettings(
            yield* readClaudeUserSettings(claudeSettings, workingDirectory, claudeEnvironment).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
            launchArgSettings,
          )
        : launchArgSettings),
      disableAllHooks: true,
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      ...(fastMode ? { fastMode: true } : {}),
      ...(typeof ultracode === "boolean" ? { ultracode } : {}),
    };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );
    // Keep credentials out of argv. The request scope removes the file after all attempts.
    const settingsPath = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3code-claude-settings-" })
      .pipe(
        Effect.map((directory) => path.join(directory, "settings.json")),
        Effect.tap((filePath) =>
          fileSystem.writeFileString(filePath, settingsJson, { mode: 0o600, flag: "wx" }),
        ),
        Effect.mapError((cause) =>
          normalizeCliError("claude", operation, cause, "Failed to write Claude CLI settings"),
        ),
      );

    // `claude -p` accepts images only as content blocks of a stream-json user message.
    const apiModelId = resolveClaudeCatalogApiModelId(catalog, resolvedModelSelection);
    const imageBlocks = textOnlyModels.has(apiModelId) ? [] : yield* readImageBlocks(attachments);
    const imageStdin =
      imageBlocks.length > 0
        ? `${yield* encodeJsonForOperation(
            operation,
            {
              type: "user",
              message: { role: "user", content: [{ type: "text", text: prompt }, ...imageBlocks] },
            },
            "Failed to encode Claude CLI input.",
          )}\n`
        : undefined;

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* (
      noSessionPersistence: boolean,
      withImages: boolean,
    ) {
      const streamJson = withImages && imageStdin !== undefined;
      const stdin = streamJson ? imageStdin : prompt;
      const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
      const spawnCommand = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        [
          "-p",
          ...(streamJson
            ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
            : ["--output-format", "json"]),
          "--json-schema",
          jsonSchemaStr,
          "--model",
          apiModelId,
          ...(cliEffort ? ["--effort", cliEffort] : []),
          "--settings",
          settingsPath,
          ...(!isEvaluation && investigate
            ? [
                "--tools",
                CLAUDE_INVESTIGATION_TOOLS,
                "--allowedTools",
                CLAUDE_INVESTIGATION_ALLOWED,
                "--disallowedTools",
                CLAUDE_INVESTIGATION_DENIED,
              ]
            : ["--tools", ""]),
          ...(isEvaluation ? ["--disallowedTools", "mcp__*"] : []),
          "--disable-slash-commands",
          ...(noSessionPersistence ? [NO_SESSION_PERSISTENCE] : []),
          // managed-mcp.json already isolates servers and makes Claude reject this flag.
          ...(managedMcpConfig ? [] : ["--strict-mcp-config"]),
          "--permission-mode",
          "dontAsk",
          ...(evaluatorLaunch?.qualified ? evaluatorLaunch.args : []),
        ],
        { env: claudeEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: claudeEnvironment,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(stdin)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      const output = streamJson
        ? { mode: "stream-json" as const, terminal: decodeClaudeStreamResult(stdout) }
        : { mode: "json" as const, stdout };
      const reportedError = claudeErrorResult(
        output.mode === "stream-json"
          ? output.terminal
          : Option.getOrUndefined(decodeJsonOption(output.stdout)),
        !isEvaluation,
      );
      return { output, stderr, exitCode, reportedError };
    });

    const runClaudeAttempt = (withImages: boolean) =>
      runClaudeCommand(true, withImages).pipe(
        Effect.filterOrElse(
          (result) =>
            result.exitCode === 0 || !result.stderr.includes(NO_SESSION_PERSISTENCE_REJECTED),
          () => runClaudeCommand(false, withImages),
        ),
      );

    const output = yield* runClaudeAttempt(true).pipe(
      // Text-only models (custom models behind Anthropic-compatible endpoints) reject image blocks.
      Effect.filterOrElse(
        (result) => result.exitCode === 0 || imageStdin === undefined,
        (imageResult) =>
          runClaudeAttempt(false).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                const imageFailure = `${imageResult.reportedError ?? ""}\n${imageResult.stderr}`;
                if (result.exitCode === 0 && IMAGES_UNSUPPORTED.test(imageFailure)) {
                  textOnlyModels.add(apiModelId);
                }
              }),
            ),
          ),
      ),
      Effect.flatMap(({ output, stderr, exitCode, reportedError }) => {
        const detail = claudeCommandFailure({
          stdout: output.mode === "json" ? output.stdout : "",
          stderr,
          exitCode,
          reportedError,
        });
        return detail === undefined
          ? Effect.succeed(output)
          : Effect.fail(new TextGenerationError({ operation, detail }));
      }),
      Effect.scoped,
      Effect.timeoutOption(
        isEvaluation ? CLAUDE_TIMEOUT_MS : (investigate?.timeoutMs ?? CLAUDE_TIMEOUT_MS),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    const unexpectedOutput = "Claude CLI returned unexpected output format.";
    let envelope;
    if (output.mode === "stream-json") {
      if (output.terminal === undefined) {
        return yield* new TextGenerationError({ operation, detail: unexpectedOutput });
      }
      envelope = output.terminal;
    } else {
      const json = yield* decodeClaudeOutput(output.stdout).pipe(
        Effect.mapError(
          (cause) => new TextGenerationError({ operation, detail: unexpectedOutput, cause }),
        ),
      );
      envelope = isClaudeOutputEnvelope(json)
        ? json
        : json.findLast((message) => message.type === "result");
    }

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  return TextGenerationOperations.fromRunner(
    "ClaudeTextGeneration",
    <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) =>
      Effect.scoped(runClaudeJson(request)),
    // Jones: tool-less remote request evaluation; upstream: the runner enforces the schema.
    { remoteRequestEvaluation: "tool-less", enforcesOutputSchema: true },
  );
});
