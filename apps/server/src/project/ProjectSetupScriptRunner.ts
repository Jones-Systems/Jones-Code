import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import * as NativeSetup from "../terminal/NativeSetupControl.ts";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { TerminalError, TerminalSessionSnapshot } from "@t3tools/contracts/terminal";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import {
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
  settleProjectScript,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";
import { canonicalLegacyPayload, legacyPayloadHash } from "../orchestration-v2/LegacyBootstrap.ts";
import type {
  LegacyPreparation,
  LegacyOwnedTerminalControl,
} from "../orchestration-v2/RecordedTypes.ts";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectService from "./ProjectService.ts";
import * as WorkspaceDuty from "../jones/workspaceRetirement/Duty.ts";
import * as ProjectProduction from "../jones/workspaceRetirement/ProjectProduction.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";

export interface ProjectSetupScriptRunnerResultNoScript {
  readonly status: "no-script";
}

export interface ProjectSetupScriptRunnerResultStarted {
  readonly status: "started";
  readonly scriptId: string;
  readonly scriptName: string;
  readonly scriptCommand: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly async: boolean;
  /** Readiness and the one guarded write, including its durable outcome acknowledgement. */
  readonly writeCompletion: Effect.Effect<void, ProjectSetupScriptRunnerError>;
  /**
   * The exit code is null when the terminal exited or was closed before the sentinel arrived.
   */
  readonly completion?: Effect.Effect<ProjectSetupScriptCompletion, ProjectSetupScriptRunnerError>;
  /** Waits until the command reaches the shell, which can follow a startup prompt; false if it never does. */
  readonly commandWritten?: Effect.Effect<boolean>;
}

export interface ProjectSetupScriptCompletion {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly skipped?: true;
}

export interface ProjectSetupScriptOutputLine {
  readonly line: string;
}

/**
 * A thread a link below full access started does not run this project's setup
 * script: the script is the user's own code, and such a link only grants T3's
 * tools (see `mcp/linkOrigin.ts`).
 */
export interface ProjectSetupScriptRunnerResultSkippedForLink {
  readonly status: "skipped-for-link";
}

export type ProjectSetupScriptRunnerResult =
  | ProjectSetupScriptRunnerResultNoScript
  | ProjectSetupScriptRunnerResultSkippedForLink
  | ProjectSetupScriptRunnerResultStarted;

type LegacySetupDefinition = Extract<
  LegacyPreparation["setup"],
  { readonly status: "resolved" }
>["definition"];
export interface LegacySetupPreparationHooks {
  /** The whole preparation lifetime, through the required write or completion milestone. */
  readonly lifetime: Scope.Scope;
  readonly binding: LegacyOwnedTerminalControl;
  readonly capturedDefinition?: LegacySetupDefinition;
  readonly noScript: () => Effect.Effect<void, Error>;
  readonly beforeSpawn: (definition: LegacySetupDefinition) => Effect.Effect<void, Error>;
  readonly neverInvoked?: TerminalManager.LegacyTerminalPreparationHooks["neverInvoked"];
  readonly afterSpawn: (
    proof: Parameters<TerminalManager.LegacyTerminalPreparationHooks["afterSpawn"]>[0],
  ) => Effect.Effect<void, Error>;
  readonly beforeWrite: () => Effect.Effect<void, Error>;
  readonly afterWrite: (
    outcome: "accepted" | "unknown",
    inputCount: number,
  ) => Effect.Effect<void, Error>;
  readonly afterCompletion: (
    completion: ProjectSetupScriptCompletion,
  ) => Effect.Effect<void, Error>;
}

export interface NativeSetupPreparationHooks {
  /** The whole preparation lifetime, through attributed setup completion. */
  readonly lifetime: Scope.Scope;
  readonly control: NativeSetup.NativeSetupControl;
  readonly script: ProjectScript;
  readonly beforeSpawn: (
    plan: NativeSetup.NativeSetupSpawnPlan & {
      readonly script: ProjectScript;
      readonly commandLine: string;
      readonly completionToken: string;
    },
  ) => Effect.Effect<void, Error>;
  readonly afterSpawn: NativeSetup.NativeSetupTerminalHooks["afterSpawn"];
  readonly beforeWrite: (input: {
    readonly control: NativeSetup.NativeSetupControl;
    readonly data: string;
  }) => Effect.Effect<void, Error>;
  readonly afterCompletion: (
    completion: ProjectSetupScriptCompletion,
  ) => Effect.Effect<void, Error>;
}

export interface ProjectSetupScriptRunnerInput {
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectCwd?: string;
  readonly worktreePath: string;
  readonly preferredTerminalId?: string;
  readonly legacyPreparation?: LegacySetupPreparationHooks;
  readonly nativePreparation?: NativeSetupPreparationHooks;
  readonly trigger?: "setup" | "settle";
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly project?: {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  };
  readonly observeCompletion?: {
    readonly onOutputLine?: (line: string) => Effect.Effect<void>;
  };
}

export class ProjectSetupScriptOperationError extends Schema.TaggedError<ProjectSetupScriptOperationError>()(
  "ProjectSetupScriptOperationError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
    operation: Schema.Literals([
      "readThread",
      "resolveProject",
      "readSettings",
      "openTerminal",
      "writeCommand",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project setup script operation '${this.operation}' failed for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class ProjectSetupScriptProjectNotFoundError extends Schema.TaggedError<ProjectSetupScriptProjectNotFoundError>()(
  "ProjectSetupScriptProjectNotFoundError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
  },
) {
  override get message(): string {
    return `Project was not found for setup script execution for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class ProjectSetupScriptUnsupportedShellError extends Schema.TaggedError<ProjectSetupScriptUnsupportedShellError>()(
  "ProjectSetupScriptUnsupportedShellError",
  { shell: Schema.String },
) {
  override get message(): string {
    return "Project script completion is not supported in cmd.exe. Install PowerShell and retry.";
  }
}

export const ProjectSetupScriptRunnerError = Schema.Union([
  ProjectSetupScriptOperationError,
  ProjectSetupScriptProjectNotFoundError,
  ProjectSetupScriptUnsupportedShellError,
]);
export type ProjectSetupScriptRunnerError = typeof ProjectSetupScriptRunnerError.Type;

class ProjectSetupScriptTerminalExitedError extends Schema.TaggedError<ProjectSetupScriptTerminalExitedError>()(
  "ProjectSetupScriptTerminalExitedError",
  {},
) {
  override get message(): string {
    return "The setup terminal exited before its command was written";
  }
}

export class ProjectSetupScriptRunner extends Context.Service<
  ProjectSetupScriptRunner,
  {
    readonly runForThread: (
      input: ProjectSetupScriptRunnerInput,
    ) => Effect.Effect<ProjectSetupScriptRunnerResult, ProjectSetupScriptRunnerError>;
  }
>()("t3/project/ProjectSetupScriptRunner") {}

/** @public */
// Random per-run tokens prevent script output from spoofing completion.
const COMPLETION_SENTINEL_PREFIX = "__T3_SETUP_DONE__";
const OUTPUT_LINE_MAX_LENGTH = 400;
const PARTIAL_LINE_MAX_LENGTH = 4_096;

function completionSentinel(token: string): string {
  return `${COMPLETION_SENTINEL_PREFIX}_${token}:`;
}

function completionSentinelPattern(token: string): RegExp {
  return new RegExp(`${COMPLETION_SENTINEL_PREFIX}_${token}:(-?\\d+)`);
}

// ECMA-48: CSI, OSC, then any other escape as intermediates (0x20-0x2F) and one final byte.
// An escape still open at the end continues in the next write, so none of it is text yet.
function stripTerminalControl(text: string): string {
  return text
    .replace(
      /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?|[ -/]*)$|\x1b[ -/]*[0-~]/g,
      "",
    )
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

// Line editors (zsh, fish, nu, bash 5.1+) enable bracketed paste when they start reading a command.
const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";
// Longer than one subprocess poll plus its ps timeout, so a startup prompt is seen as busy first.
const SHELL_QUIET_FALLBACK = "3 seconds";

function lineEditorReading(text: string, previous: boolean): boolean {
  const on = text.lastIndexOf(BRACKETED_PASTE_ON);
  const off = text.lastIndexOf(BRACKETED_PASTE_OFF);
  return on === off ? previous : on > off;
}

type CompletionShell = "posix" | "fish" | "nushell" | "powershell";

function resolveCompletionShell(shell: string): CompletionShell | null {
  const name = (shell.split(/[/\\]/).at(-1) ?? shell).toLowerCase().replace(/\.exe$/, "");
  if (name === "cmd") return null;
  if (name === "fish") return "fish";
  if (name === "nu") return "nushell";
  if (name === "pwsh" || name === "pwsh-preview" || name === "powershell") return "powershell";
  return "posix";
}

const utf8 = new TextEncoder();
// Canonical TTY input (before a line editor starts reading) caps a line below 1 KiB on Linux.
const POSIX_MAX_LINE_BYTES = 1_023;
const POSIX_APPEND = '__t3_command="$__t3_command"';

function encodePosixScript(text: string): string {
  let encoded = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (character === "'") {
      encoded += "'\\''";
    } else if (character === "\\" || code <= 0x1f || code === 0x7f) {
      encoded += `\\0${code.toString(8).padStart(3, "0")}`;
    } else {
      encoded += character;
    }
  }
  return encoded;
}

// Line editors run each submitted line on its own, so every line must be a complete command.
function wrapPosixCommand(command: string, sentinel: string): string {
  const normalized = command.replace(/\r\n/g, "\n");
  // The `_` suffix keeps trailing newlines; the subshell contains exits and syntax errors.
  const evaluate = (payload: string) =>
    `( __t3_command=$(printf '%b_' ${payload}); eval "\${__t3_command%_}" ); printf '\\n${sentinel}%s\\n' "$?"`;
  const inline = evaluate(`'${encodePosixScript(normalized)}'`);
  if (utf8.encode(` ${inline}\r`).byteLength <= POSIX_MAX_LINE_BYTES) return inline;

  const maxChunkBytes = POSIX_MAX_LINE_BYTES - utf8.encode(` ${POSIX_APPEND}''\r`).byteLength;
  const lines: string[] = [];
  let prefix = "__t3_command=";
  let chunk = "";
  let chunkBytes = 0;
  for (const character of normalized) {
    const encoded = encodePosixScript(character);
    const bytes = utf8.encode(encoded).byteLength;
    if (chunkBytes + bytes > maxChunkBytes) {
      lines.push(`${prefix}'${chunk}'`);
      prefix = POSIX_APPEND;
      chunk = "";
      chunkBytes = 0;
    }
    chunk += encoded;
    chunkBytes += bytes;
  }
  lines.push(`${prefix}'${chunk}'`, `${evaluate('"$__t3_command"')}; unset __t3_command`);
  // The leading space gives every line the history suppression a short command gets.
  return lines.join("\r ");
}

function wrapCommandForCompletion(
  command: string,
  shell: CompletionShell,
  sentinel: string,
): string {
  const body = command.replace(/\r?\n/g, "\r");
  switch (shell) {
    case "powershell": {
      // PowerShell also reads typographic apostrophes as single quotes.
      const script = `\r${body}\r`.replace(/['\u2018-\u201b]/g, "$&$&");
      return [
        `$global:LASTEXITCODE = $null; $global:__t3ok = $null; $__t3s = '${script}'`,
        // Parse the script at run time: a syntax error or a throw would otherwise drop the sentinel.
        // Only the script itself sees its `$?`: record it at the end of its last block, inside a named block's braces.
        // A native success leaves `$LASTEXITCODE` at 0 through a later cmdlet failure, so a zero code defers to `$?`.
        // `exit` ends this shell, so a script with one that fits a Windows command line runs in a child.
        "try { $__t3a = [scriptblock]::Create($__t3s).Ast; $__t3e = @($__t3a.EndBlock, $__t3a.ProcessBlock, $__t3a.BeginBlock) | Where-Object { $_ } | Select-Object -First 1; if ($__t3e) { $__t3s = $__t3s.Insert($__t3e.Extent.EndOffset - [int](-not $__t3e.Unnamed), [char]13 + '$global:__t3ok = $?' + [char]13) };\r" +
          // On macOS the terminal holds a line over 1,023 bytes until the shell reads raw. PowerShell then
          // waits for a cursor reply and garbles the line when no viewer sends one, so keep each line shorter.
          "$__t3q = $__t3s -replace '[''\\u2018-\\u201b]', '$0$0'; if ($__t3q.Length -lt 10000 -and $__t3a.Find({ $args[0] -is [System.Management.Automation.Language.ExitStatementAst] }, $true)) { & (Get-Process -Id $PID).Path -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes('$global:LASTEXITCODE = $null; try { & ([scriptblock]::Create(''' + $__t3q + ''')) } catch { $_ | Out-Host; exit 1 }; exit $(if ($LASTEXITCODE) { $LASTEXITCODE } elseif ($false -eq $global:__t3ok) { 1 } else { 0 })'))) } else { & ([scriptblock]::Create($__t3s)) }; $__t3c = if ($LASTEXITCODE) { $LASTEXITCODE } elseif ($false -eq $__t3ok) { 1 } else { 0 } } catch { $_ | Out-Host; $__t3c = 1 }",
        `Write-Host "${sentinel}$__t3c"`,
      ].join("; ");
    }
    case "fish":
      return `begin\r${body}\rend; printf '\\n${sentinel}%s\\n' $status`;
    case "nushell": {
      const escaped = command.replace(/["\\\x00-\x1f]/g, (char) =>
        char === '"' || char === "\\" ? `\\${char}` : `\\u{${char.charCodeAt(0).toString(16)}}`,
      );
      // Nu resolves imports before running cd; source a file rooted in the worktree.
      return [
        "$env.LAST_EXIT_CODE = 0",
        "let __t3f = try { mktemp --tmpdir-path $env.T3CODE_WORKTREE_PATH --suffix .nu .t3-setup-XXXXXXXX } catch {|e| print -e $e.msg; null }",
        `if $__t3f == null { $env.LAST_EXIT_CODE = 1 } else { try { [$"rm --permanent ($__t3f | to nuon)" "${escaped}"] | str join (char newline) | save --force --raw $__t3f; ^$nu.current-exe --login --commands $"cd $env.T3CODE_WORKTREE_PATH; source ($__t3f | to nuon)" } catch {|e| if $e != null and $e.exit_code? == null { print -e $e.msg }; if $env.LAST_EXIT_CODE == 0 { $env.LAST_EXIT_CODE = 1 } } }`,
        "let __t3c = $env.LAST_EXIT_CODE",
        "try { if $__t3f != null and ($__t3f | path exists) { rm --permanent $__t3f } } catch {|e| print -e $e.msg }",
        `print $"\\n${sentinel}($__t3c)"`,
      ].join("; ");
    }
    case "posix":
      return wrapPosixCommand(command, sentinel);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const workspaceDuty = yield* WorkspaceDuty.hooks;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const terminalManager = yield* TerminalManager.TerminalManager;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;

  const observeTerminalCompletion = Effect.fn("ProjectSetupScriptRunner.observeTerminalCompletion")(
    function* (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly sentinel: string;
      readonly sentinelPattern: RegExp;
      /**
       * The shell echoes typed input after its prompt or indent; a line ending with one of these
       * there is the wrapper. Output that only ends like a script line (`}`, `end`) is not.
       */
      readonly echoedWrapperLines: () => ReadonlyArray<string>;
      readonly onOutputLine: ((line: string) => Effect.Effect<void>) | undefined;
    }) {
      const startedAtMs = yield* Clock.currentTimeMillis;
      const done = yield* Deferred.make<ProjectSetupScriptCompletion>();
      // Wait for the prompt redraw; closing earlier mistakes it for activity and preserves an idle shell.
      // A line editor's redraw also needs bracketed paste back on: zsh enables it after drawing the
      // prompt, bash before it, often in a separate write.
      const promptReturned = yield* Deferred.make<void>();
      let lineBuffer = "";
      let settled = false;
      let lineEditor = false;
      let reading = false;
      let carry = "";

      const settle = (exitCode: number | null, skipped?: true) =>
        Effect.suspend(() => {
          if (settled) return Effect.void;
          settled = true;
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) =>
              Deferred.succeed(done, {
                exitCode,
                durationMs: nowMs - startedAtMs,
                ...(skipped === undefined ? {} : { skipped }),
              }),
            ),
            Effect.asVoid,
          );
        });

      const handleLine = (rawLine: string) =>
        Effect.suspend(() => {
          const sentinel = input.sentinelPattern.exec(rawLine);
          if (sentinel) {
            const parsed = Number(sentinel[1]);
            return settle(Number.isFinite(parsed) ? parsed : null);
          }
          const cleaned = stripTerminalControl(rawLine).trimEnd();
          if (
            cleaned.length === 0 ||
            cleaned.includes(input.sentinel) ||
            input
              .echoedWrapperLines()
              .some(
                (echoed) =>
                  cleaned.endsWith(echoed) && /(?:^|\s)$/.test(cleaned.slice(0, -echoed.length)),
              ) ||
            input.onOutputLine === undefined
          ) {
            return Effect.void;
          }
          return input.onOutputLine(graphemePrefix(cleaned, OUTPUT_LINE_MAX_LENGTH));
        });

      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        if (event.type === "output") {
          const text = carry + event.data;
          carry = text.slice(-(BRACKETED_PASTE_ON.length - 1));
          reading = lineEditorReading(text, reading);
          lineBuffer += event.data;
          // Bare CR redraws progress in place; split redraws instead of growing one line.
          const lines = lineBuffer.split(/\r\n|\r|\n/);
          lineBuffer = lines.pop() ?? "";
          // Bound newline-free output; the sentinel has its own line, so retaining the tail is safe.
          if (lineBuffer.length > PARTIAL_LINE_MAX_LENGTH) {
            const start = lineBuffer.length - PARTIAL_LINE_MAX_LENGTH;
            lineBuffer = lineBuffer.slice(
              splitsSurrogatePair(lineBuffer, start) ? start + 1 : start,
            );
          }
          return Effect.forEach(lines, handleLine, { discard: true }).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                settled && (reading || !lineEditor) && stripTerminalControl(lineBuffer).length > 0
                  ? Deferred.succeed(promptReturned, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          );
        }
        if (event.type === "exited" || event.type === "closed") {
          return settle(null).pipe(Effect.andThen(Deferred.succeed(promptReturned, undefined)));
        }
        return Effect.void;
      });

      const completion = Deferred.await(done).pipe(
        // A shell with an empty prompt never prints one; do not wait forever.
        Effect.tap(() => Deferred.await(promptReturned).pipe(Effect.timeoutOption("1 second"))),
        Effect.ensuring(Effect.sync(() => unsubscribe())),
      );
      // A startup prompt waits for input on a line that has no newline yet.
      const flushPartialLine = Effect.suspend(() => {
        const partial = lineBuffer;
        lineBuffer = "";
        return handleLine(partial);
      });
      const abandon = (skipped?: true) =>
        settle(null, skipped).pipe(Effect.andThen(Deferred.succeed(promptReturned, undefined)));
      // Programs the script runs can toggle bracketed paste too, so only the startup prompt decides.
      const expectLineEditor = Effect.sync(() => {
        lineEditor = true;
      });
      return { completion, unsubscribe, flushPartialLine, abandon, expectLineEditor };
    },
  );

  // Input typed during shell startup can be read by an rc-file prompt (fnm, nvm) instead of the
  // shell, which loses the command. Subscribe before the terminal opens so no activity is missed.
  const watchShellReadiness = Effect.fn("ProjectSetupScriptRunner.watchShellReadiness")(
    function* (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly onStartupPrompt: Effect.Effect<void>;
    }) {
      const outcome = yield* Deferred.make<"ready" | "exited">();
      let reading = false;
      let carry = "";
      let busy = false;
      let activity = 0;
      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        activity += 1;
        // A new shell process starts idle; the manager resets its subprocess state without an event.
        if (event.type === "started" || event.type === "restarted") {
          busy = false;
          reading = false;
          carry = "";
        }
        if (event.type === "activity") busy = event.hasRunningSubprocess;
        if (event.type === "output") {
          const text = carry + event.data;
          carry = text.slice(-(BRACKETED_PASTE_ON.length - 1));
          reading = lineEditorReading(text, reading);
        }
        if (event.type === "exited" || event.type === "closed") {
          return Deferred.succeed(outcome, "exited").pipe(Effect.asVoid);
        }
        return reading ? Deferred.succeed(outcome, "ready").pipe(Effect.asVoid) : Effect.void;
      });
      // A startup prompt runs as a child process, so a busy shell keeps waiting for the user.
      const quiet = Effect.gen(function* () {
        while (true) {
          const seen = activity;
          yield* Effect.sleep(SHELL_QUIET_FALLBACK);
          if (activity !== seen) continue;
          if (!busy) return "quiet" as const;
          yield* input.onStartupPrompt;
        }
      });
      // Restored history can hold a previous shell's line editor state, so only live output counts.
      const wait = Deferred.await(outcome).pipe(Effect.raceFirst(quiet));
      return { wait, unsubscribe };
    },
  );

  const runForThread: ProjectSetupScriptRunner["Service"]["runForThread"] = Effect.fn(
    "ProjectSetupScriptRunner.runForThread",
  )(function* (input) {
    const errorContext = {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
    };
    const conversations = yield* Effect.serviceOption(ConversationPolicy.ConversationPolicy);
    if (Option.isSome(conversations))
      yield* conversations.value.assertAttached(input.threadId, input.worktreePath).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectSetupScriptOperationError({
              ...errorContext,
              operation: "readThread",
              cause,
            }),
        ),
      );
    // A thread whose origin cannot be read might be a link's: run nothing.
    const thread = yield* threads.getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "readThread",
            cause,
          }),
      ),
    );
    if (thread?.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin))
      return { status: "skipped-for-link" } as const;
    const native = input.nativePreparation;
    const owned = native !== undefined || input.legacyPreparation !== undefined;
    const preparationLifetime = native?.lifetime ?? input.legacyPreparation?.lifetime;
    if (owned && preparationLifetime === undefined)
      return yield* new ProjectSetupScriptOperationError({
        ...errorContext,
        operation: "openTerminal",
        cause: new Error("Owned setup requires its preparation lifetime"),
      });
    if (
      native !== undefined &&
      (input.legacyPreparation !== undefined ||
        terminalManager.openNativeSetup === undefined ||
        terminalManager.writeNativeSetup === undefined ||
        terminalManager.observeNativeSetup === undefined ||
        native.control.threadId !== input.threadId ||
        native.control.worktreePath !== input.worktreePath)
    )
      return yield* new ProjectSetupScriptOperationError({
        ...errorContext,
        operation: "openTerminal",
        cause: new NativeSetup.NativeSetupControlError({
          operation: "open",
          message: "Native setup terminal owner is unavailable or differs",
        }),
      });
    const suppliedProject = input.project;
    const projectById =
      suppliedProject ??
      (input.projectId
        ? yield* projects.getById(ProjectId.make(input.projectId)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);
    const project =
      suppliedProject ??
      projectById ??
      (input.projectCwd
        ? yield* projects.getByWorkspaceRoot(input.projectCwd).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);

    if (!project) {
      return yield* new ProjectSetupScriptProjectNotFoundError(errorContext);
    }

    const trigger = input.trigger ?? "setup";
    const legacy = input.legacyPreparation;
    const captured = legacy?.capturedDefinition;
    const settings =
      captured === undefined && native === undefined
        ? yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "readSettings",
                  cause,
                }),
            ),
          )
        : undefined;
    const script =
      captured ??
      native?.script ??
      (settings === undefined
        ? undefined
        : trigger === "settle"
          ? settleProjectScript(resolveProjectScripts(settings, project))
          : setupProjectScript(resolveProjectScripts(settings, project)));
    if (!script) {
      if (legacy !== undefined)
        yield* legacy.noScript().pipe(
          Effect.mapError(
            (cause) =>
              new ProjectSetupScriptOperationError({
                ...errorContext,
                operation: "openTerminal",
                cause,
              }),
          ),
        );
      return {
        status: "no-script",
      } as const;
    }

    // Earlier settle shells may still run foreground programs; do not type resumed settles into them.
    const terminalId =
      native?.control.terminalId ??
      legacy?.binding.terminalId ??
      input.preferredTerminalId ??
      (trigger === "settle"
        ? `settle-${script.id}-${(yield* random.uuidV4()).slice(0, 8)}`
        : `setup-${script.id}`);
    if (
      legacy !== undefined &&
      (legacy.binding.threadId !== input.threadId ||
        (input.preferredTerminalId !== undefined && input.preferredTerminalId !== terminalId) ||
        (captured !== undefined &&
          (captured.terminalId !== terminalId ||
            captured.cwd !== input.worktreePath ||
            captured.projectCwd !== project.workspaceRoot ||
            captured.generation !== legacy.binding.generation)))
    )
      return yield* new ProjectSetupScriptOperationError({
        ...errorContext,
        operation: "openTerminal",
        cause: new TerminalManager.LegacyTerminalControlError({
          operation: "open",
          detail: "Captured setup target or generation changed.",
        }),
      });
    if (
      native !== undefined &&
      (native.control.projectCwd !== project.workspaceRoot ||
        (input.preferredTerminalId !== undefined &&
          input.preferredTerminalId !== native.control.terminalId))
    )
      return yield* new ProjectSetupScriptOperationError({
        ...errorContext,
        operation: "openTerminal",
        cause: new NativeSetup.NativeSetupControlError({
          operation: "open",
          message: "Native setup project or terminal target changed",
        }),
      });
    const cwd = input.worktreePath;
    const env = {
      ...projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: input.worktreePath,
      }),
      // Before client attachment, truecolor probes wait for terminal replies nobody can send.
      COLORTERM: "",
      // Project scripts keep the default shell; the preference is for interactive terminals only.
      T3CODE_TERMINAL_SHELL: "",
    };
    const observeRequested =
      input.observeCompletion !== undefined || legacy !== undefined || native !== undefined;
    const observe = input.observeCompletion ?? {};
    const completionToken =
      captured?.completionToken ?? (observe ? (yield* random.uuidV4()).replaceAll("-", "") : null);
    let selectedCompletionShell: CompletionShell = "posix";
    let commandLine =
      captured?.commandLine ??
      (observe && completionToken
        ? wrapCommandForCompletion(
            script.command,
            selectedCompletionShell,
            completionSentinel(completionToken),
          )
        : script.command);

    const openInput = {
      threadId: input.threadId,
      terminalId,
      // Captured and native definitions carry no opt-in; only a project action can ask to stop on settle.
      stopOnSettle: "stopOnSettle" in script ? (script.stopOnSettle ?? false) : false,
      cwd,
      worktreePath: input.worktreePath,
      env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
    };
    const open: Effect.Effect<
      TerminalSessionSnapshot,
      | TerminalError
      | TerminalManager.LegacyTerminalControlError
      | TerminalManager.LegacyTerminalInputValidationError
      | NativeSetup.NativeSetupControlError
    > =
      native !== undefined
        ? terminalManager.openNativeSetup!(openInput, {
            control: native.control,
            beforeSpawn: Effect.fn("ProjectSetupScriptRunner.beforeNativeSpawn")(function* (
              plan: NativeSetup.NativeSetupSpawnPlan,
            ) {
              if (completionToken === null)
                return yield* new NativeSetup.NativeSetupControlError({
                  operation: "open",
                  message: "Native setup completion token is unavailable",
                });
              const shellKind = resolveCompletionShell(plan.shell);
              if (shellKind === null)
                return yield* new NativeSetup.NativeSetupControlError({
                  operation: "open",
                  message: "Setup completion is unsupported in cmd.exe",
                });
              selectedCompletionShell = shellKind;
              commandLine = wrapCommandForCompletion(
                native.script.command,
                shellKind,
                completionSentinel(completionToken),
              );
              yield* native.beforeSpawn({
                ...plan,
                script: native.script,
                commandLine,
                completionToken,
              });
            }),
            afterSpawn: native.afterSpawn,
          })
        : legacy === undefined
          ? terminalManager.open(openInput, { closeOnInterrupt: true })
          : terminalManager.open(openInput, {
              binding: legacy.binding,
              beforeSpawn: Effect.fn("ProjectSetupScriptRunner.beforeLegacySpawn")(function* (
                plan: Parameters<TerminalManager.LegacyTerminalPreparationHooks["beforeSpawn"]>[0],
              ) {
                if (
                  captured !== undefined &&
                  (captured.shell !== plan.shell ||
                    canonicalLegacyPayload(captured.shellArgs) !==
                      canonicalLegacyPayload(plan.shellArgs))
                )
                  return yield* new TerminalManager.LegacyTerminalControlError({
                    operation: "open",
                    detail: "Captured setup shell plan changed.",
                  });
                const actualCompletionShell = resolveCompletionShell(plan.shell);
                if (actualCompletionShell === null)
                  return yield* new TerminalManager.LegacyTerminalControlError({
                    operation: "open",
                    detail: "Setup completion is unsupported in cmd.exe",
                  });
                selectedCompletionShell = actualCompletionShell;
                if (captured === undefined && completionToken !== null)
                  commandLine = wrapCommandForCompletion(
                    script.command,
                    actualCompletionShell,
                    completionSentinel(completionToken),
                  );
                const definition: LegacySetupDefinition = captured ?? {
                  id: script.id,
                  name: script.name,
                  command: script.command,
                  async: script.async !== false,
                  runOnWorktreeCreate: script.runOnWorktreeCreate === true,
                  definitionHash: legacyPayloadHash(
                    canonicalLegacyPayload({
                      id: script.id,
                      name: script.name,
                      command: script.command,
                      async: script.async !== false,
                      runOnWorktreeCreate: script.runOnWorktreeCreate === true,
                    }),
                  ),
                  projectCwd: project.workspaceRoot,
                  cwd,
                  terminalId,
                  generation: legacy.binding.generation,
                  shell: plan.shell,
                  shellArgs: [...plan.shellArgs],
                  commandLine,
                  completionToken,
                  env: {
                    T3CODE_PROJECT_ROOT: project.workspaceRoot,
                    T3CODE_WORKTREE_PATH: input.worktreePath,
                    COLORTERM: "",
                    NO_COLOR: "1",
                    FORCE_COLOR: "0",
                  },
                };
                yield* legacy.beforeSpawn(definition);
              }),
              ...(legacy.neverInvoked === undefined ? {} : { neverInvoked: legacy.neverInvoked }),
              afterSpawn: legacy.afterSpawn,
            });
    const echoedWrapperLines: string[] = [];
    const observed =
      observe && completionToken
        ? yield* observeTerminalCompletion({
            threadId: input.threadId,
            terminalId,
            sentinel: completionSentinel(completionToken),
            sentinelPattern: completionSentinelPattern(completionToken),
            echoedWrapperLines: () => echoedWrapperLines,
            onOutputLine: observe.onOutputLine,
          })
        : undefined;
    // Ordinary setup keeps native completion semantics; its terminal holds the real duty.
    const releaseWorkspaceDuty = !observeRequested
      ? Effect.void
      : yield* workspaceDuty
          .hold(
            input.worktreePath,
            trigger === "settle" ? "settle-script" : "setup",
            input.threadId,
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "openTerminal",
                  cause,
                }),
            ),
          );
    const finishProduction = yield* ProjectProduction.begin({
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      trigger,
      projectId: project.id,
    });
    const lifetime = preparationLifetime ?? serviceScope;
    yield* Scope.addFinalizer(lifetime, finishProduction("cancelled"));
    // Subscribe before opening; owned hooks may resolve a shell different from the host default.
    const readiness = yield* watchShellReadiness({
      threadId: input.threadId,
      terminalId,
      onStartupPrompt: observed?.flushPartialLine ?? Effect.void,
    });

    const opened = yield* open.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "openTerminal",
            cause,
          }),
      ),
      Effect.onError(() =>
        Effect.sync(() => {
          observed?.unsubscribe();
          readiness?.unsubscribe();
        }),
      ),
      // oxlint-disable-next-line effecttsgo/on-exit-failure-to-on-error -- legacy Jones finalizer inspects the whole exit
      Effect.onExit((exit) =>
        Exit.isFailure(exit)
          ? releaseWorkspaceDuty.pipe(
              Effect.orDie,
              Effect.andThen(
                finishProduction(Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failed"),
              ),
            )
          : Effect.void,
      ),
    );
    // A shell that exited can be replaced in the same terminal; closing names the one opened here.
    const openedShell = {
      threadId: input.threadId,
      terminalId,
      ...(opened.pid === null ? {} : { expectedPid: opened.pid }),
    };
    let terminalExitedBeforeShellLookup = false;
    if (!owned) {
      const shell = yield* terminalManager.getShell({ threadId: input.threadId, terminalId }).pipe(
        Effect.catchTags({ TerminalNotRunningError: () => Effect.succeed(null) }),
        Effect.mapError(
          (cause) =>
            new ProjectSetupScriptOperationError({
              ...errorContext,
              operation: "openTerminal",
              cause,
            }),
        ),
      );
      if (shell === null) {
        terminalExitedBeforeShellLookup = true;
        if (observed !== undefined) yield* observed.abandon();
        readiness.unsubscribe();
      } else {
        const actual = resolveCompletionShell(shell);
        if (observe && completionToken !== null) {
          if (actual === null) {
            yield* terminalManager.closeIdle(openedShell);
            return yield* new ProjectSetupScriptUnsupportedShellError({ shell });
          }
          selectedCompletionShell = actual;
          commandLine = wrapCommandForCompletion(
            script.command,
            actual,
            completionSentinel(completionToken),
          );
        } else selectedCompletionShell = actual ?? "powershell";
      }
    }
    echoedWrapperLines.push(...commandLine.split("\r").filter((line) => line.length > 0));
    // Set when the caller's authority to write the command lapsed before it reached the shell.
    let commandSkipped = false;
    const write = (shell: "ready" | "quiet") =>
      Effect.suspend(() => {
        // Keep the captured bytes for owned setup. A live line editor takes the whole
        // line as one paste, so line-editor plugins (zsh-autopair) cannot rewrite typed
        // keys and macOS zsh cannot garble long multiline input.
        const writeInput = {
          threadId: input.threadId,
          terminalId,
          data:
            !owned && shell === "ready" && selectedCompletionShell === "posix"
              ? `\x1b[200~ ${commandLine.replaceAll("\r", "\n")}\x1b[201~\r`
              : projectScriptTerminalInput(commandLine),
        };
        const action: Effect.Effect<
          void,
          | TerminalError
          | TerminalManager.LegacyTerminalControlError
          | NativeSetup.NativeSetupControlError
        > =
          native !== undefined
            ? terminalManager.writeNativeSetup!(
                writeInput,
                native.control,
                native.beforeWrite({ control: native.control, data: writeInput.data }),
              )
            : legacy === undefined
              ? input.canWriteCommand === undefined
                ? terminalManager.write(writeInput)
                : terminalManager.writeAuthorized(writeInput, input.canWriteCommand).pipe(
                    Effect.flatMap((authorized) =>
                      authorized
                        ? Effect.void
                        : Effect.sync(() => {
                            commandSkipped = true;
                          }).pipe(Effect.andThen(observed?.abandon(true) ?? Effect.void)),
                    ),
                  )
              : terminalManager.write(writeInput, {
                  legacyOwnedControl: legacy.binding,
                  beforeWrite: legacy.beforeWrite,
                  afterWrite: legacy.afterWrite,
                });

        return action;
      });

    const cleanupObservation = (observed?.abandon() ?? Effect.void).pipe(
      Effect.andThen(
        Effect.sync(() => {
          observed?.unsubscribe();
          readiness?.unsubscribe();
        }),
      ),
    );
    if (owned) yield* Scope.addFinalizer(lifetime, cleanupObservation);
    const written = yield* Deferred.make<void, ProjectSetupScriptRunnerError>();
    // Return once the terminal exists; each observer awaits this same single write.
    const writer = yield* (
      terminalExitedBeforeShellLookup
        ? Effect.succeed("exited" as const)
        : selectedCompletionShell === "powershell"
          ? Effect.succeed("ready" as const)
          : readiness.wait.pipe(
              Effect.tap((status) =>
                status === "ready" ? (observed?.expectLineEditor ?? Effect.void) : Effect.void,
              ),
            )
    ).pipe(
      Effect.flatMap(
        (
          shell,
        ): Effect.Effect<
          void,
          | ProjectSetupScriptTerminalExitedError
          | TerminalError
          | TerminalManager.LegacyTerminalControlError
          | NativeSetup.NativeSetupControlError
        > =>
          shell === "exited"
            ? Effect.fail(new ProjectSetupScriptTerminalExitedError())
            : write(shell),
      ),
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "writeCommand",
            cause,
          }),
      ),
      Effect.ensuring(Effect.sync(() => readiness?.unsubscribe())),
      Effect.onExit((exit) =>
        (Exit.isFailure(exit) ? cleanupObservation : Effect.void).pipe(
          Effect.andThen(Deferred.done(written, exit)),
          Effect.andThen(
            Exit.isFailure(exit)
              ? finishProduction(Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failed")
              : Effect.void,
          ),
        ),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("project script command was not written", {
              ...errorContext,
              terminalId,
              cause,
            }),
      ),
      Effect.forkIn(lifetime),
    );
    const cancelPendingWrite = Fiber.interrupt(writer).pipe(
      Effect.asVoid,
      Effect.andThen(cleanupObservation),
    );
    const writeCompletion = Deferred.await(written).pipe(
      Effect.onInterrupt(() =>
        owned || input.canWriteCommand !== undefined ? cancelPendingWrite : Effect.void,
      ),
    );

    const observedCompletion = observed?.completion.pipe(
      Effect.tap(() => releaseWorkspaceDuty.pipe(Effect.orDie)),
      Effect.tap((result) =>
        finishProduction(
          result.exitCode === null ? "cancelled" : result.exitCode === 0 ? "succeeded" : "failed",
        ),
      ),
      Effect.tap((result) =>
        native !== undefined
          ? native.afterCompletion(result).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSetupScriptOperationError({
                    ...errorContext,
                    operation: "writeCommand",
                    cause,
                  }),
              ),
            )
          : legacy === undefined
            ? observeRequested && result.exitCode === 0
              ? trigger === "settle" && input.preferredTerminalId === undefined
                ? terminalManager.close(openedShell).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("failed to close settle script terminal", {
                        ...errorContext,
                        terminalId,
                        error: error.message,
                      }),
                    ),
                  )
                : terminalManager.closeIdle(openedShell)
              : Effect.void
            : legacy.afterCompletion(result).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectSetupScriptOperationError({
                      ...errorContext,
                      operation: "writeCommand",
                      cause,
                    }),
                ),
              ),
      ),
    );

    const trackedCompletion =
      observedCompletion === undefined
        ? undefined
        : yield* Effect.cached(
            owned
              ? writeCompletion.pipe(
                  Effect.andThen(observedCompletion),
                  Effect.onInterrupt(() => cancelPendingWrite),
                )
              : observedCompletion,
          );
    if (!owned && trackedCompletion)
      yield* trackedCompletion.pipe(
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(lifetime),
      );
    const completion =
      !owned && observeRequested
        ? trackedCompletion?.pipe(Effect.onInterrupt(() => cancelPendingWrite))
        : trackedCompletion;

    return {
      status: "started",
      writeCompletion,
      scriptId: script.id,
      scriptName: script.name,
      scriptCommand: script.command,
      terminalId,
      cwd,
      async: script.async !== false,
      ...(completion ? { completion } : {}),
      commandWritten: Deferred.await(written).pipe(
        Effect.map(() => !commandSkipped),
        Effect.orElseSucceed(() => false),
      ),
    } as const;
  });

  return ProjectSetupScriptRunner.of({ runForThread });
});

export const layer = Layer.effect(ProjectSetupScriptRunner, make);
