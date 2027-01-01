import { readCodexSilenceTurn } from "../../jones/provider/codex/CodexSilenceHistory.ts";
import {
  recoverSilentCodexTurn,
  makeCodexTurnEvidence,
  makeCodexSilenceFences,
  type SilenceStop,
} from "../../jones/provider/codex/CodexSilenceRecovery.ts";
import { codexContinuityContext } from "../../jones/goals/continuity/codexTransport.ts";
import { RequiredNativeSession } from "../../jones/taskContinuation/requiredNativeSession.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import {
  recordCodexSteers,
  type CodexSteerState,
  type CodexSteerUpdate,
} from "./CodexSteerReceipts.ts";
import {
  CodexInlineHistoryStart,
  HistoryNotApplied,
  historyInjectionRejection,
} from "../../jones/provider/codex/HistoryDeliveryOutcome.ts";
import { codexCommandApprovalOptions } from "../../jones/threadMonitor/codexCommandApprovalOptions.ts";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DocumentText from "../../provider/DocumentText.ts";
import { GoalNotificationNotDelivered } from "../../jones/goals/GoalNotificationDelivery.ts";
import * as CodexFailoverEvidence from "../../jones/codexFailover/CodexFailoverEvidence.ts";
import * as CodexGoalRestart from "../../jones/codexFailover/CodexGoalRestart.ts";
import { makeCodexFailoverNativeEvidence } from "../../jones/codexFailover/CodexFailoverNativeEvidence.ts";
import * as ControlAdmission from "../../jones/orchestration/ControlAdmission.ts";
import {
  CurrentRevalidation,
  CurrentStartedTurnContinuation,
  UnappliedEnsureThread,
} from "../../jones/provider/StartAdmission.ts";
import {
  availableRoutingPolicyStore,
  type RoutingPolicyStore,
} from "../../jones/accountRouting/routingPolicyStore.ts";
import {
  boundedSteer,
  makeInterruptedSteerReads,
  type SteerOrigin,
  isNonApplyingRejection,
  verifyCodexProcessExit,
} from "../../jones/orchestration/LateSteer.ts";
import {
  rootStartWaitMs,
  STOP_CHILD_BUDGET_MS,
  STOP_REQUEST_BUDGET_MS,
} from "../../jones/provider/stopBudgets.ts";
import {
  CODEX_LOCAL_THREAD_STORE_OVERRIDE,
  codexProducerOwnershipIsExclusive,
  makeCodexProducerRetirement,
  makeCodexThreadRetirements,
} from "../../jones/provider/codex/CodexRetirement.ts";
import {
  CanCaptureWriterRetirement,
  type WriterRetirementRuntime,
} from "../../jones/providerRetirement/accountTransferRetirement.ts";
import {
  makeCodexHandoffCompaction,
  HandoffCompactionError,
} from "../../jones/provider/codex/CodexHandoffCompaction.ts";
import { controlCodexGoal } from "../../jones/goals/CodexGoalControl.ts";
import { makeCodexRecovery } from "../../jones/goals/continuity/CodexRecovery.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import {
  AuthorManagedHandoff,
  RetainManagedHandoffSource,
  makeManagedSourceHandoffs,
  type ManagedHandoffAccess,
  type ManagedHandoffRuntime,
} from "../../jones/provider/codex/ManagedSourceHandoffs.ts";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  ThreadId,
  type TurnItemId,
  type ProviderThreadId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { GoalContinuityError } from "@t3tools/contracts/jones/goalContinuity";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2GoalCommand,
  TOOL_STOPPED_AWAITING_APPROVAL,
  OrchestrationV2ProviderGoal,
  parseGoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2PlanStep,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderUserInputAnswers,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type {
  ServerProviderAuth,
  ServerProviderCompatibilityAdvisory,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  type AgentFeedbackMode,
  codexMcpToolApprovalKey,
  CodexSettings,
  type CodexMcpToolApproval,
} from "@t3tools/contracts/settings";
import {
  retainScopedCommand,
  scopedCommandUnit,
} from "../../jones/processPlacement/scopedCommand.ts";
import * as CodexCapturedLifetime from "../../jones/provider/codex/CodexCapturedLifetime.ts";
import { RuntimeUseLifetime } from "../../jones/cleanup/RuntimeUseLifetime.ts";
import type { PhysicalProcessLease } from "@t3tools/provider-core/server/jones/runtimeTypes";
import * as PhysicalProcess from "../../jones/runtime/PhysicalProcessEvidence.ts";
import {
  CODEX_START_ACK_TIMEOUT_MS,
  CodexPendingStartStop,
  CodexQueuedStartStop,
  codexStartReplyObservationOptions,
  makeCodexLateStartRecovery,
  type CodexStartDispatch,
  type CodexStartRejectionProof,
  type CodexStartTerminal,
} from "../../jones/provider/codex/CodexLateStartRecovery.ts";
import { makeCodexPendingStartNotifications } from "../../jones/provider/codex/CodexPendingStartNotifications.ts";
import {
  isNonApplyingStartupRejection,
  codexTurnStartError,
  makeCodexStartup,
} from "../../jones/provider/codex/CodexStartup.ts";
import * as NativeProvider from "../../jones/nativeCreation/NativeCreationProviderGuard.ts";
import * as BackgroundLiveness from "../../jones/provider/observations/ProviderSessionBackgroundLiveness.ts";
import type * as RuntimeObservation from "../../jones/provider/observations/ProviderThreadRuntimeObservation.ts";
import * as ProviderEventOrigin from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import { readCodexGoalState, unknownProviderGoal } from "../../provider/providerGoal.ts";
import {
  revertCodexThread,
  revertCodexThreadAfterTurn,
  revertCodexThreadFromKnownTurns,
} from "../../provider/CodexThreadRevert.ts";
import * as ProcessAttribution from "../../jones/resourceTelemetry/ProcessAttribution.ts";
import {
  codexCapacityRetryPolicy,
  makeCodexCapacityContinuation,
  makeCodexCapacityRetryFacts,
  reduceCodexCapacityContinuation,
  type CodexCapacityCancellationReason,
  type CodexCapacityContinuationState,
  type CodexCapacityContinuationSignal,
} from "./CodexCapacityContinuation.ts";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { makeProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
  promptSuggestionSource,
  PROMPT_SUGGESTION_INSTRUCTION,
} from "@t3tools/provider-core/server/promptSuggestion";
import {
  mcpToolPresentation,
  type McpToolPresentation,
} from "../../provider/CodexToolPresentation.ts";
import {
  makeCodexTurnTokenUsageState,
  getCodexTurnAccumulator,
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  type CodexTurnTokenUsageState,
} from "../../provider/CodexTurnTokenUsage.ts";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import type { CodexEffectiveRuntime } from "../../provider/CodexManagedRuntime.ts";
import { classifyCodexManagedError } from "../../provider/CodexManagedErrors.ts";
import {
  buildCodexInitializeParams,
  codexAppServerEnvironment,
  codexDefaultReasoningEffortOverride,
  isNativeCodexAutoRoute,
  makeCodexPluginSkillsReady,
  resolveCodexAppServerArgs,
} from "../../provider/CodexProvider.ts";
import {
  codexRateLimitsToUpdate,
  mergeCodexRateLimits,
  codexMessageResetAt,
  codexTimeZone,
  codexUsageLimitResetAt,
  activeCodexUsageLimit,
  type CodexRateLimitSnapshot,
} from "../../provider/codexUsageLimits.ts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { matchSkillMentions, SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { trackAgentProcess, AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  COMPUTER_USE_TOOL_SOURCE,
  dynamicToolSurface,
  dynamicToolTitle,
} from "@t3tools/shared/toolActivity";
import { getModelSelectionStringOptionValue, modelSelectionsEqual } from "@t3tools/shared/model";
import { codexModelFamily, normalizeModelSlug } from "@t3tools/shared/model";
import {
  appendGeneratedImageEmbeds,
  generatedMediaEmbed,
} from "@t3tools/shared/generatedImageMarkdown";
import { parseSemver } from "@t3tools/shared/semver";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import { mcpToolResultOutput } from "@t3tools/shared/toolOutput";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as CodexClient from "effect-codex-app-server/client";
import { accountIdentityDigest } from "../../jones/accountRouting/accountBinding.ts";
import {
  recordCodexExhaustion,
  CodexRoutedAccountUsageLimit,
} from "../../jones/accountRouting/codexEvidence.ts";
import { CodexAccountVerificationError } from "@t3tools/provider-core/server/jones/startRefusal";
import { withRequestAdmission } from "effect-codex-app-server/protocol";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexRpc from "effect-codex-app-server/rpc";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  attachmentFileExtension,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as WindowsProcessEnvironment from "../../process/windowsProcessEnvironment.ts";
import { getCodexServiceTierOptionValue } from "../../codexModelOptions.ts";
import {
  codexSoundDeliveryFailure,
  codexSoundResult,
  codexSoundText,
  isCodexSoundTool,
  saveCodexSound,
  type CodexSoundClip,
} from "../../provider/CodexSound.ts";
import {
  codexAudioExtensions,
  codexDecodedAudioBudget,
  codexDecodedAudioBytes,
  isCodexAudio,
} from "../../provider/CodexAudio.ts";
import { ServerConfig } from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { buildAppIdentityInstructions } from "../../jones/runtimeIdentity/AppIdentity.ts";
import {
  codexThreadSettings,
  makeCodexObservability,
} from "../../jones/threadConfiguration/CodexObservability.ts";
import { buildCodexAdditionalContext } from "../../provider/CodexDeveloperInstructions.ts";
import {
  describeMcpElicitation,
  persistableCodexMcpTool,
  toMcpElicitationResponse,
} from "../../provider/CodexMcpElicitation.ts";
import {
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "../../provider/Drivers/CodexHomeLayout.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { resolveCodexLaunchArgs } from "../../provider/codexLaunchArgs.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  MCP_APP_OUTPUT_KEY,
  MCP_APP_RESOURCE_SCHEME,
} from "@t3tools/shared/mcpApp";
import { snapshotMcpApp } from "../../mcpApps/McpAppSnapshot.ts";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import { isExpectedCodexBackgroundTermination } from "../../jones/provider/codex/CodexBackgroundCompletion.ts";
import { codexUndecodableLifecycleOptions } from "../../jones/provider/codex/CodexUndecodableLifecycle.ts";
import {
  CODEX_TURN_SILENT,
  codexTurnSilenceMessage,
  makeCodexTurnSilenceGuard,
} from "../../jones/provider/codex/CodexTurnSilence.ts";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
} from "@t3tools/provider-core/server/failure";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import {
  ProviderRuntimeBindingError,
  requestedRuntimeIdentity,
  unobservedRuntimeIdentity,
  identityForRequest,
  runtimeBinding,
  ProviderAdapterTurnStartError,
  type ProviderAdapterEvent,
  type ProviderAdapterRuntimePolicy,
  type ProviderAdapterInterruptInput,
  type ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { buildWorkspaceInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { brokenRuntimeError } from "../../provider/providerCompatibility.ts";

import {
  CODEX_DRIVER_KIND,
  CodexAppServerClientFactory,
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
  type CodexAppServerClientFactoryShape,
  type CodexAppServerClientOpenInput,
  enabledSkillNames,
} from "./CodexAdapterSupport.ts";

const CODEX_PROVIDER = CODEX_DRIVER_KIND;

// Jones hook: the retry count is an owner choice in the Jones capacity policy module.
const CODEX_CAPACITY_MAX_RETRIES = codexCapacityRetryPolicy.maxRetries;
const CODEX_LATE_INTERRUPT_MAX_RETRIES = 2;
// How long Stop waits for Codex to end the turn before the user is offered Force stop.
const CODEX_STOP_CONFIRM_TIMEOUT_MS = 10_000;

type CodexFileChangeKinds = Readonly<Record<string, CodexSchema.V2PatchChangeKind>>;

// Codex cannot edit a goal; setting "edit <text>" would replace the current one.
function parseCodexGoalCommand(
  message: Parameters<typeof parseGoalCommand>[0],
): OrchestrationV2GoalCommand | null {
  const command = parseGoalCommand(message);
  return command?.type === "set" && /^edit\s/iu.test(command.objective)
    ? { type: "show" }
    : command;
}

// Always quoted, so whitespace in a path stays inside its token.
function quotedPatchPath(path: string): string {
  const quoted = quoteGitPatchPath(path);
  return quoted.startsWith('"') ? quoted : `"${quoted}"`;
}

// Diff parsers split at Git headers once one exists, so each file of a multi-file patch needs its own.
function codexFileChangePatch(changes: ReadonlyArray<CodexSchema.V2FileUpdateChange>): string {
  return changes
    .map(({ path, kind, diff }) => {
      const oldPath = path;
      const newPath = (kind.type === "update" && kind.move_path) || path;
      // Without Git's rename headers, Pierre shows a move as an edit of the new path.
      const rename =
        newPath === oldPath
          ? ""
          : `similarity index ${/^@@/m.test(diff) ? 0 : 100}%\nrename from ${quoteGitPatchPath(oldPath)}\nrename to ${quoteGitPatchPath(newPath)}\n`;
      const git = `diff --git ${quotedPatchPath(`a/${oldPath}`)} ${quotedPatchPath(`b/${newPath}`)}\n${rename}`;
      if (kind.type === "update" && diff.startsWith("diff --git ")) return diff;
      if (kind.type === "update" && diff.startsWith("--- ")) return `${git}${diff}`;
      let hunks = diff;
      // Codex records added and deleted files as their raw contents; Git gives an empty one no hunk.
      if (kind.type !== "update" && diff.length > 0) {
        const lines = diff.split("\n");
        const hasFinalNewline = diff.endsWith("\n");
        if (hasFinalNewline) lines.pop();
        const added = kind.type === "add";
        const range = `1,${lines.length}`;
        hunks = `@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@\n${lines.map((line) => `${added ? "+" : "-"}${line}`).join("\n")}\n${hasFinalNewline ? "" : "\\ No newline at end of file\n"}`;
      }
      const before = kind.type === "add" ? "/dev/null" : quotedPatchPath(`a/${oldPath}`);
      const after = kind.type === "delete" ? "/dev/null" : quotedPatchPath(`b/${newPath}`);
      const mode =
        kind.type === "update"
          ? ""
          : `${kind.type === "add" ? "new" : "deleted"} file mode 100644\n`;
      return `${git}${mode}--- ${before}\n+++ ${after}\n${hunks}`;
    })
    .map((section) => (section.endsWith("\n") ? section : `${section}\n`))
    .join("");
}

// The prompt states the operation being approved; Codex's `reason` goes to the item's `reason`.
function codexFileChangeApprovalPrompt(input: {
  readonly grantRoot?: string | null;
  readonly fileChanges?: CodexFileChangeKinds;
}): string | undefined {
  const entries = Object.entries(input.fileChanges ?? {}).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  // The card scrolls, so every path is listed.
  const described = entries.map(([path, change]) => {
    const movePath = change.type === "update" ? change.move_path : undefined;
    return movePath ? `${change.type} ${path} -> ${movePath}` : `${change.type} ${path}`;
  });
  const grantRoot = input.grantRoot?.trim();
  return [...described, ...(grantRoot ? [`write ${grantRoot}`] : [])].join("\n") || undefined;
}

function codexCommandApprovalPrompt(
  input: Pick<
    CodexSchema.CommandExecutionRequestApprovalParams,
    "command" | "cwd" | "networkApprovalContext"
  >,
): string | undefined {
  const network = input.networkApprovalContext;
  return (
    [
      ...(input.command?.trim() ? [input.command] : []),
      ...(input.cwd?.trim() ? [`cwd ${input.cwd}`] : []),
      ...(network ? [`network ${network.protocol} ${network.host}`] : []),
    ].join("\n") || undefined
  );
}

function codexFileSystemPathLabel(path: CodexSchema.V2FileSystemPath): string {
  if (path.type === "path") return path.path;
  if (path.type === "glob_pattern") return path.pattern;
  const special = path.value;
  switch (special.kind) {
    case "root":
      return "/ (entire filesystem)";
    case "slash_tmp":
      return "/tmp";
    case "tmpdir":
      return "temporary directory";
    case "minimal":
      return "minimal system paths";
    case "project_roots":
      return ["project roots", special.subpath].filter(Boolean).join("/");
    case "unknown":
      return [special.path, special.subpath].filter(Boolean).join("/") || "unknown path";
  }
}

function codexPermissionsApprovalPrompt(
  permissions: CodexSchema.PermissionsRequestApprovalParams["permissions"],
): string | undefined {
  // Codex may list a path both in the legacy `read`/`write` lists and in `entries`.
  const lines = new Set<string>();
  for (const access of ["read", "write"] as const) {
    for (const path of permissions.fileSystem?.[access] ?? []) lines.add(`${access} ${path}`);
  }
  for (const entry of permissions.fileSystem?.entries ?? []) {
    lines.add(`${entry.access} ${codexFileSystemPathLabel(entry.path)}`);
  }
  if (permissions.network?.enabled) lines.add("network");
  return [...lines].join("\n") || undefined;
}

export function normalizeCodexThreadLoadModelSelection(selection: ModelSelection): ModelSelection {
  // Effort and speed are sent on turn/start, so changing either can reuse the loaded thread.
  const { options, ...rest } = selection;
  const loadOptions = options?.filter(
    ({ id }) => id !== "reasoningEffort" && id !== "serviceTier" && id !== "fastMode",
  );
  return { ...rest, ...(loadOptions?.length ? { options: loadOptions } : {}) };
}

// Reasoning-effort changes preserve the tokenizer and context window; other changes need fresh telemetry.
// Jones: exported for the restored provider-switch integration test.
export function canReuseCodexContextUsage(previous: ModelSelection, next: ModelSelection): boolean {
  return modelSelectionsEqual(
    {
      ...previous,
      options: (previous.options ?? []).filter((option) => option.id !== "reasoningEffort"),
    },
    { ...next, options: (next.options ?? []).filter((option) => option.id !== "reasoningEffort") },
  );
}

export function codexProviderTurnTokenUsage(
  tokenUsage: CodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  updatedAt: string,
) {
  return {
    usedTokens: Math.max(0, tokenUsage.last.totalTokens),
    maxTokens: tokenUsage.modelContextWindow ?? null,
    inputTokens: Math.max(0, tokenUsage.last.inputTokens),
    cachedInputTokens: Math.max(0, tokenUsage.last.cachedInputTokens),
    outputTokens: Math.max(0, tokenUsage.last.outputTokens),
    reasoningOutputTokens: Math.max(0, tokenUsage.last.reasoningOutputTokens),
    updatedAt,
  };
}
const CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS = 50;
// Plan flushes store three copies; use the client's assistant-text cadence.
const CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS = 400;
const CodexBackgroundTerminalTerminateResponse = Schema.Struct({
  terminated: Schema.Boolean,
});
const CodexBackgroundTerminalsListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      processId: Schema.String,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
type CodexBackgroundTerminalsListPage = typeof CodexBackgroundTerminalsListResponse.Type;
const decodeCodexBackgroundTerminalTerminateResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalTerminateResponse,
);
const decodeCodexBackgroundTerminalsListResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalsListResponse,
);
// Initialize normally answers in under a second; leave room for a slow first launch.
const CODEX_INITIALIZE_TIMEOUT = "30 seconds";
const CodexThreadSampleResponse = Schema.Struct({ text: Schema.NullOr(Schema.String) });
const decodeCodexThreadSampleResponse = Schema.decodeUnknownEffect(CodexThreadSampleResponse);
const CODEX_CLIENT_CAPABILITIES = {
  experimentalApi: true,
  optOutNotificationMethods: ["turn/diff/updated"],
  extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
} as const;

function toProtocolError(
  detail: string,
  payload?: unknown,
): ProviderAdapter.ProviderAdapterProtocolError {
  return new ProviderAdapter.ProviderAdapterProtocolError({
    driver: CODEX_PROVIDER,
    detail,
    ...(payload === undefined ? {} : { payload }),
  });
}

export const readRoutedCodexAccount = Effect.fn("CodexAdapter.readRoutedAccount")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined,
  environment: NodeJS.ProcessEnv,
  retryTransientRead = false,
  store?: RoutingPolicyStore["Service"],
) {
  if (policy?.autoAccountDigest === undefined) return;
  let stage: CodexAccountVerificationError["stage"] = "configuration";
  let reason: CodexAccountVerificationError["reason"] = "unverified";
  const verify = Effect.gen(function* () {
    stage = "configuration";
    if (!isNativeCodexAutoRoute({}, environment)) return undefined;
    stage = "login";
    const account = yield* client.request("account/read", {});
    if (!account.requiresOpenaiAuth || account.account?.type !== "chatgpt") return undefined;
    stage = "configuration";
    const config = yield* client.request("config/read", {
      includeLayers: false,
      ...(policy.cwd === null ? {} : { cwd: policy.cwd }),
    });
    if (!isNativeCodexAutoRoute(config.config, environment)) return undefined;
    stage = "usage";
    const quota = yield* client.request("account/rateLimits/read", null);
    const accountId = quota.accountId?.trim();
    if (!accountId) return undefined;
    if (accountIdentityDigest("codex", accountId) !== policy.autoAccountDigest) {
      reason = "mismatch";
      return undefined;
    }
    if (quota.ordinaryUsageAllowed === false) {
      const now = yield* DateTime.now;
      yield* recordCodexExhaustion(
        policy.autoAccountDigest,
        // Preserve an elapsed reset so the recorder can distinguish it from an unknown one.
        codexUsageLimitResetAt(quota.rateLimitsByLimitId?.codex ?? quota.rateLimits),
        DateTime.toEpochMillis(now),
        store?.limits,
      );
    }
    return typeof quota.ordinaryUsageAllowed === "boolean" ? quota.ordinaryUsageAllowed : undefined;
  });
  // Only the read-only proof can repeat. Re-read all three facts on the same
  // producer, then let the caller recheck Stop and ownership before turn/start.
  const read = verify.pipe(Effect.timeout("10 seconds"), Effect.result);
  let result = yield* read;
  if (
    retryTransientRead &&
    result._tag === "Failure" &&
    (result.failure._tag === "TimeoutError" ||
      (result.failure._tag === "CodexAppServerRequestError" && result.failure.code === -32001))
  ) {
    yield* Effect.logWarning("Retrying Codex Auto subscription verification", { stage });
    yield* Effect.sleep("250 millis");
    result = yield* read;
  }
  if (result._tag === "Success" && result.success !== undefined) return result.success;
  if (result._tag === "Failure")
    reason =
      result.failure._tag === "TimeoutError"
        ? "timeout"
        : result.failure._tag === "CodexAppServerRequestError" && result.failure.code === -32001
          ? "overloaded"
          : result.failure._tag === "CodexAppServerProcessExitedError"
            ? "process_exit"
            : "unavailable";
  const cause = new CodexAccountVerificationError({ stage, reason });
  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
    driver: CODEX_PROVIDER,
    detail: cause.message,
    cause,
  });
});

const CODEX_THREAD_IN_USE_MESSAGE =
  "This conversation is open in another Codex client, such as the Codex app, the Codex CLI, or an IDE extension. Codex lets one client write to a conversation at a time. Quit that client, then send your message again.";

const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

// Codex holds a per-thread writer lock for as long as a thread stays loaded in
// any app-server sharing the same CODEX_HOME, and reports a conflict this way.
function isCodexActiveWriterError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.code === -32600 &&
    error.errorMessage.includes("already has an active writer")
  );
}

// How a Codex without goals answers a goal request: the feature is off, or the method is unknown.
function isCodexGoalsUnsupportedError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    (error.code === -32601 ||
      (error.code === -32600 &&
        (error.errorMessage === "goals feature is disabled" ||
          error.errorMessage.startsWith("Invalid request: unknown variant"))))
  );
}

function isCodexThreadNotFoundError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.code === -32600 &&
    error.errorMessage.startsWith("thread not found:")
  );
}

// Codex refuses a request this way before reading it, so whatever it asked for did not happen.
function isCodexOverloadedError(error: unknown): boolean {
  return isCodexAppServerRequestError(error) && error.code === -32001;
}

function codexTimestamp(seconds: number | null | undefined): DateTime.Utc {
  return seconds === null || seconds === undefined
    ? DateTime.nowUnsafe()
    : DateTime.makeUnsafe(seconds * 1000);
}

function codexUserMessageText(content: ReadonlyArray<CodexSchema.V2UserInput>): string {
  return content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
}

function mapCodexTurnStatus(
  status: CodexSchema.V2TurnStatus,
): OrchestrationV2ProviderTurn["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "inProgress":
      return "running";
  }
}

function completionProvesQueuedInput(turn: CodexSchema.V2TurnCompletedNotification["turn"]) {
  return (
    (turn.status === "completed" && turn.startedAt != null) ||
    turn.items.some((item) => item.type === "userMessage")
  );
}

function providerTurnStatusToTerminal(
  status: OrchestrationV2ProviderTurn["status"],
): Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "pending":
    case "running":
      return "failed";
  }
}

function codexItemStatus(status: "inProgress" | "completed" | "failed" | "declined"): {
  readonly node: OrchestrationV2ExecutionNode["status"];
  readonly turnItem: OrchestrationV2TurnItem["status"];
  readonly completed: boolean;
} {
  switch (status) {
    case "inProgress":
      return { node: "running", turnItem: "running", completed: false };
    case "completed":
      return {
        node: "completed",
        turnItem: "completed",
        completed: true,
      };
    case "failed":
      return { node: "failed", turnItem: "failed", completed: true };
    case "declined":
      return {
        node: "cancelled",
        turnItem: "cancelled",
        completed: true,
      };
  }
}

/**
 * The composers let a skill be typed with any currency sigil (`€review`), but
 * Codex only parses `$name` as a skill mention.
 */
function codexSkillMentionText(text: string): string {
  return text.replace(SKILL_MENTION_PATTERN, "$1$$$2");
}

function mentionsCodexSkill(text: string, skillNames: ReadonlySet<string>): boolean {
  return matchSkillMentions(text).some(({ name }) => skillNames.has(name));
}

/** A skill named only in a quoted reply is not invoked. Quotes are removed only after a match. */
function steerInvokesCodexSkill(text: string, skillNames: ReadonlySet<string>): boolean {
  return (
    mentionsCodexSkill(text, skillNames) &&
    mentionsCodexSkill(userTextOfExpandedCitations(text), skillNames)
  );
}

const BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH = 200;
const BACKGROUND_COMMAND_DETAIL_OUTPUT_TAIL_MAX_LENGTH = 1_000;

function codexBackgroundCommandDetail(item: {
  readonly command: string;
  readonly exitCode?: number | null | undefined;
  readonly aggregatedOutput?: string | null | undefined;
}): string {
  // Codex rejects a turn/start with a lone surrogate and never answers it, so cut on code points.
  let commandEnd = BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH;
  const finalCommandUnit = item.command.charCodeAt(commandEnd - 1);
  if (finalCommandUnit >= 0xd800 && finalCommandUnit <= 0xdbff) commandEnd -= 1;
  const command =
    item.command.length > BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH
      ? `${item.command.slice(0, commandEnd)}...`
      : item.command;
  const exit =
    item.exitCode === null || item.exitCode === undefined ? "" : ` (exit ${item.exitCode})`;
  const output = (item.aggregatedOutput ?? "").trimEnd();
  let outputStart = output.length - BACKGROUND_COMMAND_DETAIL_OUTPUT_TAIL_MAX_LENGTH;
  const firstOutputUnit = output.charCodeAt(outputStart);
  if (firstOutputUnit >= 0xdc00 && firstOutputUnit <= 0xdfff) outputStart += 1;
  const outputTail = outputStart > 0 ? `...${output.slice(outputStart)}` : output;
  const header = `Background command completed${exit}: ${command}`;
  return outputTail.length === 0 ? header : `${header}\n\nOutput tail:\n${outputTail}`;
}

// Codex spawns can omit the prompt, which registers as an empty string.
function codexNativeSubagentLabel(task: OrchestrationV2Subagent): string | undefined {
  return task.title?.trim() || task.prompt.trim() || undefined;
}

function codexNativeSubagentDetail(task: OrchestrationV2Subagent): string {
  const header = `Subagent ${task.status}: ${codexNativeSubagentLabel(task) ?? task.id}`;
  return task.result == null || task.result.length === 0
    ? header
    : `${header}\n\nResult:\n${task.result}`;
}

export interface CodexDynamicToolProjection extends McpToolPresentation {
  readonly toolName: string;
  readonly title?: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly status: OrchestrationV2TurnItem["status"];
}

function codexMcpToolOutput(
  item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
): unknown | undefined {
  const resultOutput =
    item.result == null
      ? undefined
      : isCodexSoundTool(item)
        ? codexSoundText(item.result)
        : mcpToolResultOutput(item.result);

  if (item.error === null || item.error === undefined) {
    return resultOutput;
  }
  return resultOutput === undefined
    ? { error: item.error.message }
    : { error: item.error.message, result: resultOutput };
}

// A hung MCP resource read must not hold run ingestion open.
const MCP_APP_CAPTURE_TIMEOUT = "20 seconds";
// Config reads are read-only. Native starts keep their own acknowledgement and reconciliation budgets.
const CODEX_CONFIG_READ_DEADLINE = "2 minutes";
// An app-server request with no answer by then has an unknown outcome and fails its producer.
const CODEX_APP_SERVER_REQUEST_DEADLINE = "2 minutes";

class CodexAppServerUnresponsiveError extends Schema.TaggedError<CodexAppServerUnresponsiveError>()(
  "CodexAppServerUnresponsiveError",
  { method: Schema.String },
) {
  override get message() {
    return `Codex app-server did not answer ${this.method} within ${CODEX_APP_SERVER_REQUEST_DEADLINE}.`;
  }
}

class CodexAppServerRetiredError extends Schema.TaggedError<CodexAppServerRetiredError>()(
  "CodexAppServerRetiredError",
  {},
) {
  override get message() {
    return "Codex app-server was retired and accepts no new work.";
  }
}

function codexMcpAppResourceUri(item: CodexDynamicToolItem): string | undefined {
  if (item.type !== "mcpToolCall") return undefined;
  const uri = item.mcpAppUi?.resourceUri ?? item.mcpAppResourceUri ?? item.appContext?.resourceUri;
  return typeof uri === "string" && uri.startsWith(MCP_APP_RESOURCE_SCHEME) ? uri : undefined;
}

const CODEX_IMAGE_DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

function codexDynamicToolOutput(
  item: Extract<CodexDynamicToolItem, { readonly type: "dynamicToolCall" }>,
): unknown | undefined {
  if (item.contentItems !== null && item.contentItems !== undefined) {
    return item.contentItems.map((content) => {
      if (content.type !== "inputImage") return content;
      const match = CODEX_IMAGE_DATA_URL.exec(content.imageUrl);
      return match?.[1] && match[2]
        ? { type: "image", mimeType: match[1].toLowerCase(), data: match[2] }
        : content;
    });
  }
  return item.success === false ? { success: false } : undefined;
}

export const projectCodexDynamicToolItem = Effect.fn("CodexAdapter.projectDynamicToolItem")(
  function* (
    item: CodexDynamicToolItem,
  ): Effect.fn.Return<CodexDynamicToolProjection, never, Digest.Digest> {
    const output =
      item.type === "mcpToolCall" ? codexMcpToolOutput(item) : codexDynamicToolOutput(item);
    const toolName =
      item.type === "mcpToolCall"
        ? `${item.server}.${item.tool}`
        : [trimText(item.namespace), item.tool].filter(Boolean).join(".");
    const presentation: McpToolPresentation =
      item.type === "mcpToolCall" ? yield* mcpToolPresentation(item) : {};
    const title =
      dynamicToolTitle(toolName, item.arguments, presentation.title) ?? presentation.title;
    const toolSurface = presentation.toolSurface ?? dynamicToolSurface(toolName, item.arguments);
    const toolSource =
      toolSurface === "computer" && presentation.toolSource?.kind !== "computer"
        ? COMPUTER_USE_TOOL_SOURCE
        : presentation.toolSource;
    const projection: CodexDynamicToolProjection = {
      ...presentation,
      ...(toolSurface ? { toolSurface } : {}),
      ...(toolSource ? { toolSource } : {}),
      toolName,
      ...(title ? { title } : {}),
      input: item.arguments,
      status: codexItemStatus(item.status).turnItem,
    };
    return output === undefined ? projection : { ...projection, output };
  },
);

function codexNativeItemRef(nativeItemId: string) {
  return {
    driver: CODEX_PROVIDER,
    nativeId: nativeItemId,
    strength: "strong" as const,
  };
}

function trimText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function nonEmptyText(value: string | null | undefined, fallback: string): string {
  return trimText(value) ?? fallback;
}

function codexPlanStepStatus(
  status: CodexSchema.V2TurnPlanStepStatus,
): OrchestrationV2PlanStep["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "inProgress":
      return "running";
    case "pending":
      return "pending";
  }
}

function approvalDecisionToLegacyReviewDecision(
  decision: ProviderApprovalDecision,
): CodexSchema.ReviewDecision {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
    case "acceptAlways":
      return "approved_for_session";
    case "decline":
      return { denied: { rejection: "User declined the request." } };
    case "cancel":
      return "abort";
  }
}

function providerRequestKindFromPermissions(
  permissions: CodexSchema.PermissionsRequestApprovalParams["permissions"],
): ProviderRequestKind {
  // Codex leaves the legacy `read`/`write` lists out when a path is a glob or
  // special path, and is replacing them with `entries`.
  const requests = (access: "read" | "write") =>
    (permissions.fileSystem?.[access]?.length ?? 0) > 0 ||
    permissions.fileSystem?.entries?.some((entry) => entry.access === access);
  if (requests("write")) {
    return "file-change";
  }
  if (requests("read")) {
    return "file-read";
  }
  return "command";
}

function permissionsResponseFromDecision(input: {
  readonly decision: ProviderApprovalDecision;
  readonly permissions: CodexSchema.PermissionsRequestApprovalParams["permissions"];
}): CodexSchema.PermissionsRequestApprovalResponse {
  if (input.decision !== "accept" && input.decision !== "acceptForSession") {
    return { permissions: {}, scope: "turn" };
  }

  return {
    permissions: input.permissions,
    scope: input.decision === "acceptForSession" ? "session" : "turn",
  };
}

function answerValueToStrings(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    return [value];
  }
  if (value === null || value === undefined) {
    return [];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  return [JSON.stringify(value)];
}

function toCodexUserInputAnswers(
  answers: ProviderUserInputAnswers,
  nativeQuestionIds: ReadonlyMap<string, string>,
): CodexSchema.ToolRequestUserInputResponse["answers"] {
  return Object.fromEntries(
    Object.entries(answers).flatMap(([questionId, value]) => {
      const nativeId = nativeQuestionIds.get(questionId);
      return nativeId === undefined
        ? []
        : [[nativeId, { answers: [...answerValueToStrings(value)] }]];
    }),
  );
}

function compactStrings(values: ReadonlyArray<string | null | undefined>): ReadonlyArray<string> {
  // Codex derives the item's `query` from its action, so it often repeats an action value.
  return [
    ...new Set(
      values.flatMap((value) => {
        const trimmed = trimText(value);
        return trimmed === undefined ? [] : [trimmed];
      }),
    ),
  ];
}

function webSearchPatterns(item: CodexWebSearchItem): ReadonlyArray<string> {
  if (item.action === null || item.action === undefined) {
    return compactStrings([item.query]);
  }

  switch (item.action.type) {
    case "search":
      return compactStrings([...(item.action.queries ?? []), item.action.query, item.query]);
    case "openPage":
      return compactStrings([item.action.url, item.query]);
    case "findInPage":
      return compactStrings([item.action.pattern, item.action.url, item.query]);
    case "other":
      return compactStrings([item.query]);
  }
}

const decodeTurnApprovalPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2AskForApproval, Schema.Null]),
);
const decodeTurnSandboxPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2SandboxPolicy, Schema.Null]),
);
const decodeTurnReasoningEffort = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2ReasoningEffort, Schema.Null]),
);

type CodexTurnStartParams = typeof CodexClient.V2TurnStartParams.Type;
const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);
const isProviderMcpSignInError = Schema.is(ProviderMcpSignInError);
const isProviderAdapterRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);

function codexRuntimeModeTurnDefaults(runtimeMode: RuntimeMode): {
  readonly approvalPolicy: CodexSchema.V2AskForApproval;
  readonly approvalsReviewer: CodexSchema.V2ApprovalsReviewer;
  readonly sandboxPolicy: CodexSchema.V2SandboxPolicy;
} {
  switch (runtimeMode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "readOnly",
        },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "full-access":
      return {
        // `never` also rejects browser and app access prompts before the client sees them.
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      };
  }
}

const codexTurnPermissions = Effect.fnUntraced(function* (
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
) {
  const runtimeModeDefaults = codexRuntimeModeTurnDefaults(runtimePolicy.runtimeMode);
  const approvalPolicy =
    runtimePolicy.approvalPolicy === undefined
      ? runtimeModeDefaults.approvalPolicy
      : yield* decodeTurnApprovalPolicy(runtimePolicy.approvalPolicy);
  const baseSandboxPolicy =
    runtimePolicy.sandboxPolicy === undefined
      ? runtimeModeDefaults.sandboxPolicy
      : yield* decodeTurnSandboxPolicy(runtimePolicy.sandboxPolicy);
  const extraRoots = runtimePolicy.workspace?.extraRoots ?? [];
  const sandboxPolicy =
    baseSandboxPolicy?.type === "workspaceWrite" && extraRoots.length > 0
      ? {
          ...baseSandboxPolicy,
          writableRoots: [...new Set([...(baseSandboxPolicy.writableRoots ?? []), ...extraRoots])],
        }
      : baseSandboxPolicy;
  return {
    approvalPolicy,
    approvalsReviewer: runtimeModeDefaults.approvalsReviewer,
    sandboxPolicy,
  };
});

/**
 * A run's permissions as `thread/resume` takes them. Codex continues an active goal on load with
 * the thread's last permissions, before the run's turn can set them. A load takes a sandbox mode
 * only, and a mode reads its details from the user's config, so any sandbox but full access
 * loads read-only: the turn Codex starts must never get more than the run's turn gets.
 */
const codexLoadPermissions = Effect.fnUntraced(function* (
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
) {
  const { approvalPolicy, approvalsReviewer, sandboxPolicy } =
    yield* codexTurnPermissions(runtimePolicy);
  return {
    approvalsReviewer,
    // A null policy leaves the choice to Codex, on a turn and on a load alike.
    ...(approvalPolicy == null ? {} : { approvalPolicy }),
    ...(sandboxPolicy == null
      ? {}
      : {
          sandbox: sandboxPolicy.type === "dangerFullAccess" ? "danger-full-access" : "read-only",
        }),
  };
});

const isCodexCyberAccessProgram = Schema.is(CodexSchema.V2CyberAccessProgram);

function codexCyberAccess(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): { readonly defaultProgram: string | undefined } | undefined {
  const descriptor = models
    .find((candidate) => candidate.slug === model)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "cyberAccessProgram");
  return descriptor?.type === "select" ? { defaultProgram: descriptor.currentValue } : undefined;
}

// Without an explicit effort Codex falls back to config.toml, which may name one the model rejects.
function codexReasoningEffort(
  models: ReadonlyArray<ServerProviderModel>,
  modelSelection: ModelSelection,
): string | undefined {
  const descriptor = models
    .find((candidate) => candidate.slug === modelSelection.model)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "reasoningEffort");
  return (
    getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
    (descriptor?.type === "select" ? descriptor.currentValue : undefined) ??
    codexDefaultReasoningEffortOverride(modelSelection.model)
  );
}

// Retries and resumes can reuse the original message without a new submission.
function codexTurnTrigger(
  turn: ProviderAdapter.ProviderAdapterTurnInput,
): "user" | "automation" | "agent" | undefined {
  if (turn.resume === true || turn.restartContinuationOfRunId !== undefined) return undefined;
  const { createdBy, creationSource, scheduledTaskId, senderThreadId } = turn.message;
  // A task inherits its author's identity, including on manual and webhook runs.
  if (scheduledTaskId !== undefined) return "automation";
  if (createdBy === "agent" && (senderThreadId !== undefined || creationSource === "mcp")) {
    return "agent";
  }
  // T3's own notifications, such as pull request watch updates and delegated task results.
  if (createdBy === "agent" && creationSource === "server") return "automation";
  if (createdBy === "user" && (creationSource === "web" || creationSource === "mobile")) {
    return "user";
  }
  return undefined;
}

export const buildCodexTurnStartParams = Effect.fn("CodexAdapter.buildCodexTurnStartParams")(
  function* (input: {
    readonly nativeThreadId: string;
    readonly codexInput: ReadonlyArray<CodexSchema.V2UserInput>;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly modelSelection: ModelSelection;
    readonly configuredReasoningEffort?: string;
    readonly models?: ReadonlyArray<ServerProviderModel>;
    readonly hasT3Mcp?: boolean;
    readonly agentFeedback?: AgentFeedbackMode;
    readonly browserToolsAvailable?: boolean;
    readonly deviceToolsAvailable?: boolean;
    readonly homeWidgetsAvailable?: boolean;
    readonly subscriptionSharing?: boolean;
    readonly omitServiceTier?: boolean;
    readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
    /** Set only for a model that offers Cyber Access; custom models never do. */
    readonly cyberAccess?: { readonly defaultProgram: string | undefined } | undefined;
    /** The user's `model_reasoning_summary` from the Codex config, when set. */
    readonly configuredReasoningSummary?: CodexSchema.V2ReasoningSummary;
  }) {
    const { approvalPolicy, approvalsReviewer, sandboxPolicy } = yield* codexTurnPermissions(
      input.runtimePolicy,
    );
    const selectedEffort =
      getModelSelectionStringOptionValue(input.modelSelection, "reasoningEffort") ??
      input.configuredReasoningEffort ??
      (input.models === undefined
        ? undefined
        : codexReasoningEffort(input.models, input.modelSelection));
    const effort =
      selectedEffort === undefined ? undefined : yield* decodeTurnReasoningEffort(selectedEffort);
    // ChatGPT subscription sharing rejects service tiers.
    const serviceTier =
      input.subscriptionSharing === true || input.omitServiceTier === true
        ? undefined
        : getCodexServiceTierOptionValue(input.modelSelection);
    // A chosen program goes as is, even one the model lacks, so Codex rejects it visibly.
    const cyberAccessProgram =
      input.cyberAccess === undefined
        ? undefined
        : [
            getModelSelectionStringOptionValue(input.modelSelection, "cyberAccessProgram"),
            input.cyberAccess.defaultProgram,
          ].find(isCodexCyberAccessProgram);
    // MCP-written app context must be quoted user input, not developer instructions.
    const appContext = Object.fromEntries(
      (input.appContext ?? []).map((entry) => [
        entry.key,
        { kind: "untrusted" as const, value: entry.text },
      ]),
    );
    const t3Context =
      input.hasT3Mcp === true
        ? buildCodexAdditionalContext(
            {
              model: input.modelSelection.model,
              reasoningEffort: effort ?? undefined,
              agentFeedback: input.agentFeedback ?? "off",
            },
            {
              browser: input.browserToolsAvailable ?? true,
              device: input.deviceToolsAvailable ?? false,
              nativeSubagents: input.subscriptionSharing !== true,
              homeWidgets: input.homeWidgetsAvailable === true,
            },
          )
        : {
            jones_code_identity: {
              kind: "application" as const,
              value: buildAppIdentityInstructions(),
            },
          };
    const workspaceInstructions = buildWorkspaceInstructions(input.runtimePolicy);
    const workspaceContext =
      workspaceInstructions === ""
        ? undefined
        : { t3_code_workspace: { kind: "application" as const, value: workspaceInstructions } };
    const additionalContext =
      t3Context === undefined &&
      workspaceContext === undefined &&
      Object.keys(appContext).length === 0
        ? undefined
        : { ...t3Context, ...workspaceContext, ...appContext };
    return yield* decodeCodexTurnStartParams({
      threadId: input.nativeThreadId,
      input: input.codexInput,
      ...(additionalContext ? { additionalContext } : {}),
      cwd: input.runtimePolicy.cwd,
      model: input.modelSelection.model,
      // Catalogues can default summaries to "none", and turn/start overrides the user's config,
      // so pass theirs through or `auto`: some providers (Amazon Bedrock) reject `detailed`.
      summary: input.configuredReasoningSummary ?? "auto",
      // Omitting the reviewer on resume preserves the previous Auto reviewer.
      approvalsReviewer,
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      ...(effort === undefined ? {} : { effort }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      // Codex keeps no per-thread choice for this, so every turn must carry it.
      ...(cyberAccessProgram === undefined ? {} : { cyberAccessProgram }),
      // Codex supplies its own mode instructions; send both modes to clear Plan on exit.
      collaborationMode: {
        mode: input.runtimePolicy.interactionMode,
        settings: {
          model: input.modelSelection.model,
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
        },
      },
    });
  },
);

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: CodexProviderCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

/** Codex names an expired sign-in, but a missing one only in text that says to run `codex mcp login`. */
const codexMcpStartupNeedsSignIn = (payload: {
  readonly failureReason?: string | null;
  readonly error?: string | null;
}) =>
  payload.failureReason === "reauthenticationRequired" ||
  (payload.error ?? "").includes("mcp login");

/** A sign-in Codex started, waiting for its callback page on this machine to be opened. */
interface CodexMcpSignIn {
  readonly producer: CodexRuntimeProducer;
  readonly redirectUri: string;
  readonly state: string;
  readonly succeeded: Deferred.Deferred<boolean>;
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

const getNativeThreadId = Effect.fn("CodexAdapter.getNativeThreadId")(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (
    providerThread.nativeThreadRef?.driver !== CODEX_PROVIDER ||
    typeof nativeThreadId !== "string" ||
    nativeThreadId.trim().length === 0
  ) {
    return yield* toProtocolError(
      `Provider thread ${providerThread.id} is missing a valid native Codex thread id.`,
    );
  }
  return nativeThreadId;
});

function providerThreadFromCodexThread(input: {
  readonly appThreadId: ThreadId | null;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly ownerNodeId: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly thread: {
    readonly createdAt: number;
    readonly forkedFromId?: string | null;
    readonly id: string;
    readonly updatedAt: number;
  };
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_PROVIDER,
      nativeThreadId: input.thread.id,
    }),
    driver: CODEX_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId,
    nativeThreadRef: {
      driver: CODEX_PROVIDER,
      nativeId: input.thread.id,
      strength: "strong" as const,
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    createdAt: codexTimestamp(input.thread.createdAt),
    updatedAt: codexTimestamp(input.thread.updatedAt),
  };
}

// /goal control turns never reach Codex and must not count toward native rollback.
const isTerminalProviderTurn = (turn: OrchestrationV2ProviderTurn): boolean =>
  turn.nativeTurnRef !== null &&
  (turn.status === "completed" ||
    turn.status === "interrupted" ||
    turn.status === "failed" ||
    turn.status === "cancelled");

class CodexGoalObjectiveTooLongError extends Schema.TaggedError<CodexGoalObjectiveTooLongError>()(
  "CodexGoalObjectiveTooLongError",
  { length: Schema.Number, limit: Schema.Number },
) {
  override get message() {
    return `The goal objective is ${this.length} characters; Codex supports at most ${this.limit}. Shorten it and send /goal again. The current goal was not changed.`;
  }
}

function validateCodexGoalObjective(objective: string) {
  let length = 0;
  for (const _ of objective) length++;
  return length > CodexSchema.MAX_THREAD_GOAL_OBJECTIVE_CHARS
    ? Effect.fail(
        new CodexGoalObjectiveTooLongError({
          length,
          limit: CodexSchema.MAX_THREAD_GOAL_OBJECTIVE_CHARS,
        }),
      )
    : Effect.void;
}

type CodexThreadGoal = CodexSchema.V2ThreadGoalUpdatedNotification["goal"];

const CODEX_GOAL_STATUSES = {
  active: "active",
  paused: "paused",
  blocked: "blocked",
  usageLimited: "usage_limited",
  budgetLimited: "budget_limited",
  complete: "complete",
} as const satisfies Record<CodexThreadGoal["status"], OrchestrationV2ProviderGoal["status"]>;

function providerGoalFromCodex(goal: CodexThreadGoal): OrchestrationV2ProviderGoal | null {
  const objective = goal.objective.trim();
  if (objective.length === 0) return null;
  return CodexGoalRestart.withRevision(
    {
      objective,
      status: CODEX_GOAL_STATUSES[goal.status],
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(goal.createdAt * 1_000)),
      tokensUsed: Math.max(0, goal.tokensUsed),
      tokenBudget: goal.tokenBudget ?? null,
      timeUsedSeconds: Math.max(0, goal.timeUsedSeconds),
    },
    goal,
  );
}

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));
const providerRuntimeBindingsEqual = Schema.toEquivalence(ProviderRuntimeBinding);

function describeCodexGoal(goal: OrchestrationV2ProviderGoal): string {
  return `Goal ${goal.status.replace("_", " ")}: ${goal.objective}`;
}

/**
 * The message for the turn that continues a goal after a restart. Codex records the stopped turns
 * as interrupted on purpose, so an empty turn reads to the agent as a request to stop the goal.
 */
function withRestartGoalContext(
  message: ProviderAdapter.ProviderAdapterTurnMessage,
  goal: OrchestrationV2ProviderGoal,
) {
  const context = `This thread's goal was not paused or changed, and it is still active. Do not call create_goal. For context, the goal is: ${goal.objective}`;
  return {
    message: { ...message, text: message.text === "" ? context : `${message.text}\n\n${context}` },
  };
}

// Codex starts the next goal turn milliseconds after the last one completes.
const CODEX_GOAL_CONTINUATION_GRACE = "5 seconds";

const providerTurnsForThread = (
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerThread: OrchestrationV2ProviderThread,
): ReadonlyArray<OrchestrationV2ProviderTurn> =>
  providerTurns.filter((turn) => turn.providerThreadId === providerThread.id);

const terminalTurnsAfterBoundary = (
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerTurnId: ProviderTurnId,
): ReadonlyArray<OrchestrationV2ProviderTurn> | null => {
  const boundaryTurn = providerTurns.find((turn) => turn.id === providerTurnId);
  if (boundaryTurn === undefined) {
    return null;
  }

  return providerTurns.filter(
    (turn) => turn.ordinal > boundaryTurn.ordinal && isTerminalProviderTurn(turn),
  );
};

const resolveCodexForkRollbackTurnCount = Effect.fn("CodexAdapter.resolveForkRollbackTurnCount")(
  function* (input: ProviderAdapter.ProviderAdapterForkThreadInput) {
    if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
      return 0;
    }

    const rollbackTurns = terminalTurnsAfterBoundary(
      providerTurnsForThread(input.sourceProviderTurns, input.sourceProviderThread),
      input.providerTurnId,
    );
    if (rollbackTurns === null) {
      return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: CODEX_PROVIDER,
        providerThreadId: input.sourceProviderThread.id,
        cause: `Cannot fork Codex thread from provider turn ${input.providerTurnId}: source turn was not found in provider thread ${input.sourceProviderThread.id}.`,
      });
    }

    return rollbackTurns.length;
  },
);

/** Codex lastTurnId is inclusive, atomically omitting later turns even in paginated threads. */
export const resolveCodexForkBoundary = Effect.fn("CodexAdapter.resolveForkBoundary")(function* (
  input: ProviderAdapter.ProviderAdapterForkThreadInput,
) {
  const rollbackTurnCount = yield* resolveCodexForkRollbackTurnCount(input);
  if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
    return { lastTurnId: undefined, rollbackTurnCount };
  }

  const boundaryTurn = providerTurnsForThread(
    input.sourceProviderTurns,
    input.sourceProviderThread,
  ).find((turn) => turn.id === input.providerTurnId);
  const nativeTurnId = boundaryTurn?.nativeTurnRef?.nativeId;
  if (nativeTurnId === null || nativeTurnId === undefined) {
    return { lastTurnId: undefined, rollbackTurnCount };
  }

  return { lastTurnId: nativeTurnId, rollbackTurnCount: 0 };
});

const isCodexThreadList = Schema.is(
  Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);

// The generated thread/list params omit includedThreadIds. Older servers can ignore
// the filter, so only a matching ID confirms an archive from a previous session.
const wasArchivedByCodex = Effect.fn("CodexAdapter.wasArchivedByCodex")(function* (
  raw: Pick<CodexClient.CodexAppServerClient["Service"]["raw"], "request">,
  threadId: string,
) {
  const result = yield* raw
    .request("thread/list", {
      archived: true,
      includedThreadIds: [threadId],
      modelProviders: [],
      useStateDbOnly: true,
      limit: 1,
    })
    .pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => null),
    );
  return isCodexThreadList(result) && result.data.some((thread) => thread.id === threadId);
});

/** Generated thread/read schemas omit historyMode; probe through the raw request channel. */
const CodexThreadHistoryMetadata = Schema.Struct({
  thread: Schema.Struct({
    historyMode: Schema.optionalKey(Schema.Literals(["legacy", "paginated"])),
    status: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
    cwd: Schema.optionalKey(Schema.String),
  }),
});
const decodeCodexThreadHistoryMetadata = Schema.decodeUnknownEffect(CodexThreadHistoryMetadata);

const readCodexThreadHistoryMetadata = Effect.fn("CodexAdapter.readThreadHistoryMetadata")(
  function* (
    raw: Pick<CodexClient.CodexAppServerClient["Service"]["raw"], "request">,
    threadId: string,
  ) {
    const response = yield* raw.request("thread/read", { threadId, includeTurns: false });
    const metadata = yield* decodeCodexThreadHistoryMetadata(response).pipe(
      Effect.mapError((error) =>
        CodexErrors.CodexAppServerRequestError.invalidPayload(
          "thread/read",
          "decode-payload",
          error,
        ),
      ),
    );
    return {
      historyMode: metadata.thread.historyMode,
      loaded: metadata.thread.status?.type !== "notLoaded",
      cwd: metadata.thread.cwd,
    };
  },
);

const resolveCodexRollbackTurns = Effect.fn("CodexAdapter.resolveRollbackTurns")(function* (
  input: ProviderAdapter.ProviderAdapterRollbackThreadInput,
) {
  const providerTurns = input.providerThreadTurns;
  switch (input.target.type) {
    case "thread_start":
      return providerTurns.filter(isTerminalProviderTurn);
    case "provider_turn": {
      if (input.target.providerTurn.providerThreadId !== input.providerThread.id) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CODEX_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Codex thread ${input.providerThread.id} to provider turn ${input.target.providerTurn.id}: target turn belongs to provider thread ${input.target.providerTurn.providerThreadId}.`,
        });
      }

      const rollbackTurns = terminalTurnsAfterBoundary(providerTurns, input.target.providerTurn.id);
      if (rollbackTurns === null) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CODEX_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Codex thread ${input.providerThread.id} to provider turn ${input.target.providerTurn.id}: target turn was not found in durable provider turn history.`,
        });
      }

      return rollbackTurns;
    }
  }
});

export const resolveCodexRollbackTurnCount = Effect.fn("CodexAdapter.resolveRollbackTurnCount")(
  (input: ProviderAdapter.ProviderAdapterRollbackThreadInput) =>
    resolveCodexRollbackTurns(input).pipe(Effect.map((turns) => turns.length)),
);

function parseCodexRetryProgress(
  message: string,
): Pick<OrchestrationV2ProviderRetry, "attempt" | "maxAttempts"> | null {
  const match = /\b(\d+)\s*\/\s*(\d+)\b/u.exec(message);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  const attempt = Number.parseInt(match[1], 10);
  const maxAttempts = Number.parseInt(match[2], 10);
  if (attempt < 1 || maxAttempts < 1) {
    return null;
  }
  return { attempt, maxAttempts };
}

// A proxy can reject an interrupt after its response ended. Codex reads that
// error on the next request, after recording the steer in the thread.
const decodeLateInterrupt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("error"),
      status: Schema.Literal(400),
      error: Schema.Struct({
        type: Schema.Literal("invalid_request_error"),
        message: Schema.Literal("no active upstream websocket for response.interrupt"),
      }),
    }),
  ),
);

function codexErrorInfoCode(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return Object.keys(value)[0] ?? null;
}

type CodexErrorInfo = CodexSchema.V2CodexErrorInfo;

/**
 * Retry exhaustion only says why it failed through the last attempt's HTTP
 * status. Exhaustion on 429 is a usage or rate limit, so it keeps the Limited
 * state and resume controls; other statuses stay provider or transport errors.
 */
function codexExhaustionHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  return typeof errorInfo === "object" &&
    errorInfo !== null &&
    "responseTooManyFailedAttempts" in errorInfo
    ? (errorInfo.responseTooManyFailedAttempts.httpStatusCode ?? null)
    : null;
}

function codexErrorHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  const detail =
    typeof errorInfo === "object" && errorInfo !== null ? Object.values(errorInfo)[0] : undefined;
  return typeof detail === "object" &&
    detail !== null &&
    "httpStatusCode" in detail &&
    typeof detail.httpStatusCode === "number"
    ? detail.httpStatusCode
    : null;
}

function codexUsageLimitError(
  code: string | null,
  errorInfo: CodexErrorInfo | null | undefined,
): boolean {
  return (
    code === "usageLimitExceeded" ||
    code === "rateLimitExceeded" ||
    codexExhaustionHttpStatus(errorInfo) === 429
  );
}

function codexTerminalFailureClass(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  if (codexUsageLimitError(code, errorInfo)) return "usage_limit";
  if (typeof errorInfo === "object" && errorInfo !== null) {
    const transport =
      "responseStreamDisconnected" in errorInfo
        ? errorInfo.responseStreamDisconnected
        : "responseStreamConnectionFailed" in errorInfo
          ? errorInfo.responseStreamConnectionFailed
          : "httpConnectionFailed" in errorInfo
            ? errorInfo.httpConnectionFailed
            : undefined;
    if (transport !== undefined && transport.httpStatusCode == null) return "transport_error";
  }
  return "provider_error";
}

function codexTerminalErrorNeedsEvidence(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  return (
    code === "other" ||
    (code === "responseTooManyFailedAttempts" && codexExhaustionHttpStatus(errorInfo) === null)
  );
}

/**
 * Codex wraps structured service failures in generic turn errors. Preserve the
 * inner code and safe message; sharing allowance limits also change the class.
 */
function withCodexManagedFailure(
  failure: OrchestrationV2ProviderFailure,
  nativeError: unknown,
): OrchestrationV2ProviderFailure {
  const managed = classifyCodexManagedError(nativeError);
  return managed === undefined
    ? failure
    : {
        ...failure,
        message: managed.message,
        code: managed.code,
        ...(managed.usageLimit ? { class: "usage_limit" } : {}),
      };
}

function failureResetAt(
  failure: OrchestrationV2ProviderFailure,
  snapshot: CodexRateLimitSnapshot | undefined,
  /** Read the failure text against when Codex reported it; omit to use the snapshot only. */
  text?: { readonly failedAt: DateTime.Utc; readonly zone: DateTime.TimeZone },
) {
  // Sharing caps have no reset timestamp in the ordinary Codex allowance snapshot.
  if (classifyCodexManagedError(failure.code)?.usageLimit) return null;
  return (
    activeCodexUsageLimit(snapshot, text?.failedAt)?.resetAt ??
    (text === undefined ? null : codexMessageResetAt(failure.message, text.failedAt, text.zone))
  );
}

interface QueuedCodexRootStop {
  readonly producer: CodexRuntimeProducer;
  readonly closed: Deferred.Deferred<void>;
  readonly wasStopped: Effect.Effect<boolean>;
  readonly authorized: Deferred.Deferred<void>;
  delivery: "pending" | "requesting" | "dispatched" | "acknowledged";
}

interface ActiveCodexTurnContext extends CodexSteerState {
  /** Keep a rejected native successor addressable for Stop, never for steering. */
  readonly rejectedSuccessor?: true;
  sourceHandoffTerminal?: (completed: boolean) => void;
  promptPending?: boolean;
  readonly silenceEvidence?: ReturnType<typeof makeCodexTurnEvidence> & {
    readonly generation: string;
    recovered?: boolean;
  };
  queuedRootStop?: QueuedCodexRootStop;
  queuedInlineDelivery?: {
    readonly producer: CodexRuntimeProducer;
    readonly record: Effect.Effect<void>;
  };
  modelOutputSinceLateInterrupt?: true;
  hookStopReason?: string;
  appliedServiceTier?: string;
  capacityRetryAttempt?: number;
  lateInterruptRetryAttempt?: number;
  capacityRetryPending?: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
  closedCommandItemIds?: ReadonlySet<string>;
  cancelledImageItemIds?: Set<string>;
  /** Auto-review rationale by the command it denied; the declined item arrives after it. */
  autoReviewDenials?: Map<string, string>;
  recoveredProviderRetries?: number;
  /** The latest non-async reply to show text or complete; earlier unfinished ones are dropped. */
  latestAgentMessageId?: string;
  latestProviderFailure?: {
    readonly needsQuotaCheck?: boolean;
    readonly nativeMessage: string;
    readonly nativeCode: string | null;
    readonly errorInfo?: CodexErrorInfo | null;
    readonly failure: OrchestrationV2ProviderFailure;
  };
  readonly nativeStartReady?: Deferred.Deferred<void>;
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly projectionAppThread: OrchestrationV2AppThread;
  readonly projectionThreadId: ThreadId;
  readonly projectionRunId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly nativeTurnId: string;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly reportedModel?: (() => string | undefined) | undefined;
  readonly providerTurnOrdinal: number;
  readonly providerNodeId: OrchestrationV2ExecutionNode["id"];
  readonly providerNodeStartedAt: DateTime.Utc | null;
  readonly itemParentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly subagent: CodexSubagentThreadContext | null;
  readonly startedAt: DateTime.Utc;
  latestContextUsage?: ReturnType<typeof codexProviderTurnTokenUsage>;
  readonly compactionStartUsage: Map<string, { readonly usedTokens: number } | null>;
  readonly runningWebSearchItems: Map<string, CodexWebSearchItem>;
  readonly runningFileChangeItems: Map<
    string,
    Extract<CodexSchema.V2ThreadItem, { type: "fileChange" }>
  >;
  // Modern approval requests omit paths; keep the kinds without retaining patch bodies.
  readonly fileChangeKindsByItem: Map<string, CodexFileChangeKinds>;
  /** Items whose approval Stop found unanswered, so they never ran. */
  stoppedAwaitingApprovalItemIds?: Set<string>;
  readonly messagePhases: Map<string, "commentary" | "partial_answer" | "final_answer">;
  readonly asyncMessageIds: Set<string>;
  readonly finalAnswerItemIds: Set<string>;
  readonly completedFinalAnswerTexts: Set<string>;
  readonly itemPositions: Map<
    string,
    { readonly ordinal: number; readonly startedAt: DateTime.Utc }
  >;
}

function isDuplicateFinalAnswer(context: ActiveCodexTurnContext, itemId: string, text: string) {
  const completed = context.completedFinalAnswerTexts;
  // Non-OpenAI models can leave every message untagged, including intentional repeats.
  return (
    completed.size > 0 &&
    (text.length === 0 ||
      (context.messagePhases.get(itemId) === "final_answer" && completed.has(text)))
  );
}

interface ActiveCodexProviderRetry {
  readonly context?: ActiveCodexTurnContext;
  readonly nativeMessage: string;
  readonly nativeCode: string | null;
  readonly nativeDetails?: string;
  readonly errorInfo?: CodexErrorInfo | null;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
  readonly id: TurnItemId | undefined;
}

// Each retry episode after a recovery gets its own row, placed after the turn's progress so far.
function codexFailureItemKey(context: ActiveCodexTurnContext): string {
  const key = `terminal-failure:${context.providerTurnId}`;
  return context.recoveredProviderRetries === undefined
    ? key
    : `${key}:${context.recoveredProviderRetries}`;
}

function codexFailureItemId(context: ActiveCodexTurnContext): TurnItemId | undefined {
  return context.recoveredProviderRetries === undefined
    ? undefined
    : IdAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: codexFailureItemKey(context),
      });
}

function codexRetryTurnItem(
  activeContext: ActiveCodexTurnContext,
  state: ActiveCodexProviderRetry,
  status: Parameters<typeof makeProviderRetryTurnItem>[0]["status"],
  updatedAt: DateTime.Utc,
) {
  // A continuation keeps the retry row attached to the native turn that failed.
  const context = state.context ?? activeContext;
  return makeProviderRetryTurnItem({
    ...(state.id === undefined ? {} : { id: state.id }),
    driver: CODEX_PROVIDER,
    threadId: context.projectionThreadId,
    runId: context.projectionRunId,
    nodeId: context.providerNodeId,
    providerThreadId: context.providerThread.id,
    providerTurnId: context.providerTurnId,
    itemOrdinal: state.itemOrdinal,
    failure: state.failure,
    retry: state.retry,
    status,
    startedAt: state.startedAt,
    updatedAt,
  });
}

interface TrackedRunningCommandItem {
  readonly id: string;
  readonly command: string;
  readonly aggregatedOutput?: string;
  readonly processId?: string;
}

function isPersistentCodexDynamicTool(item: CodexDynamicToolItem): boolean {
  const input = item.arguments;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

type CodexRootTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "turn.terminal" }
>;

interface CodexGoalHold {
  readonly context: ActiveCodexTurnContext;
  /** Continue with the same accepted settings and producer, without rebuilding input. */
  readonly capacityContinuation?: {
    readonly params: CodexTurnStartParams;
    readonly runtimeGeneration: string;
  };
  readonly event: Extract<CodexRootTerminalEvent, { readonly failure: null }>;
  readonly completedTurn: OrchestrationV2ProviderTurn;
  readonly next: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
}

interface DeferredCodexRootTerminal {
  readonly context: ActiveCodexTurnContext;
  readonly event: CodexRootTerminalEvent;
}

interface CodexSubagentThreadContext {
  parentContext: ActiveCodexTurnContext;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly childThread: OrchestrationV2AppThread;
  readonly subagentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  readonly nativeTurnIds: Set<string>;
  startedAt: DateTime.Utc;
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  task: OrchestrationV2Subagent;
}

const approvalOwnerCodexTurn = (
  context: ActiveCodexTurnContext,
): {
  readonly owner: ActiveCodexTurnContext;
  readonly subagent: CodexSubagentThreadContext | null;
} => {
  let owner = context;
  let subagent: CodexSubagentThreadContext | null = null;
  while (owner.subagent !== null) {
    subagent = owner.subagent;
    owner = owner.subagent.parentContext;
  }
  return { owner, subagent };
};

const isDescendantCodexTurn = (
  candidate: ActiveCodexTurnContext,
  ancestor: ActiveCodexTurnContext,
): boolean => {
  let parent = candidate.subagent?.parentContext;
  while (parent !== undefined) {
    if (parent === ancestor) {
      return true;
    }
    parent = parent.subagent?.parentContext;
  }
  return false;
};

const isSubagentOfProviderThread = (
  candidate: ActiveCodexTurnContext,
  providerThreadId: string,
): boolean => {
  let parent = candidate.subagent?.parentContext;
  while (parent !== undefined) {
    if (parent.providerThread.id === providerThreadId) return true;
    parent = parent.subagent?.parentContext;
  }
  return false;
};

interface PendingCodexSubagentTurnStarted {
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
}

type PendingCodexRuntimeRequest =
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ProviderApprovalDecision, never>;
      /** The command or file change that cannot start before this is answered. */
      readonly gatedItem?: { readonly context: ActiveCodexTurnContext; readonly itemId: string };
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers, never>;
    };

type CodexWebSearchItem = {
  readonly id: string;
  readonly type: "webSearch";
  readonly query?: string | null;
  readonly action?: CodexSchema.V2WebSearchAction | null;
};

export type CodexDynamicToolItem = Extract<
  CodexSchema.V2ThreadItem,
  { readonly type: "mcpToolCall" | "dynamicToolCall" }
>;

type CodexCollabAgentToolCallItem = Extract<
  CodexSchema.V2ThreadItem,
  { readonly type: "collabAgentToolCall" }
>;

type CodexSubAgentActivityItem = Extract<
  CodexSchema.V2ThreadItem,
  { readonly type: "subAgentActivity" }
>;

/** MCP startup grace in milliseconds; the 1 s default excludes cold npx/uvx servers from the first model request. */
export const CODEX_THREAD_CONFIG = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
  // Tool calls stop waiting on the detailed reasoning summary. Codex applies it only to its
  // built-in OpenAI provider and sends each summary section whole, not as token deltas.
  "features.concurrent_reasoning_summaries": true,
} as const;

// Without this feature Codex ignores tools/list_changed, so a thread keeps the MCP tools it started
// with. It is under development, so Codex would warn about it on every thread.
const CODEX_MCP_TOOL_REFRESH_CONFIG = {
  "features.mcp_tool_list_changed": true,
  suppress_unstable_features_warning: true,
} as const;

// Codex compacts beside the turn and swaps the result in at a step boundary, keeping what came
// after its cut. It decides when to start and drops a result the thread has moved past. The
// feature is under development, so Codex would warn about it on every thread.
const CODEX_BACKGROUND_COMPACTION_CONFIG = {
  "features.async_compaction": true,
  suppress_unstable_features_warning: true,
} as const;

// Codex starts compacting at 65% of the context window and has to stop the turn for it at 90%.
// Starting at 85% compacts about as rarely as the 90% limit and still finishes beside the turn;
// at 90% it would never run in the background. Codex 0.162 and the first 0.163 prereleases fail
// to load a thread whose feature is a table.
const CODEX_LATE_BACKGROUND_COMPACTION_CONFIG = {
  ...CODEX_BACKGROUND_COMPACTION_CONFIG,
  "features.async_compaction": { enabled: true, model_async_compact_threshold_percent: 85 },
} as const;

// request_secret can wait an hour; keep Codex's MCP timeout above that.
const CODEX_T3_MCP_TOOL_TIMEOUT_SEC = 65 * 60;
const CODEX_T3_MCP_SERVER = "t3-code";
// Holds T3 tools Codex must call directly, never from Code Mode. Calls arrive as
// `t3-code-direct.<tool>`; t3McpToolPresentation.ts must keep resolving that form.
const CODEX_T3_DIRECT_MCP_SERVER = "t3-code-direct";
// The names this adapter registers T3's MCP server under, and so the ones Codex gives for it.
const CODEX_T3_MCP_SERVERS: ReadonlySet<string> = new Set([
  CODEX_T3_MCP_SERVER,
  CODEX_T3_DIRECT_MCP_SERVER,
]);
const CODEX_DIRECT_ONLY_T3_TOOLS = [...McpProviderSession.CODEX_DIRECT_ONLY_T3_TOOLS];

/**
 * A command and its arguments, one per line, where a package runner starts the Playwright or Chrome
 * DevTools MCP server itself: only flags without a value stand before the package. A gateway that
 * gets the package as an argument, or as the value of an option, is another server.
 */
const BROWSER_MCP_START =
  /^(?:.*[\\/])?(?:npx|bunx|(?:pnpm|yarn)\ndlx|npm\nexec)\n(?:(?:-y|--yes|-q|--quiet|--bun|--)\n)*(?:@playwright\/mcp|chrome-devtools-mcp)(?:@[\w.^~-]+)?(?:\n|$)/;
/**
 * Codex saves a server's tool list under its env and then starts it only when an agent calls it,
 * but a thread's id in the env hides that list from every other thread. These two never read the
 * id. All others keep it: servers made for T3 Code read it, and it ties a dev server that one of
 * them starts to its thread.
 */
const isBrowserMcpServer = (server: { readonly command?: unknown; readonly args?: unknown }) =>
  Array.isArray(server.args) &&
  BROWSER_MCP_START.test(
    [String(server.command).replace(/\.(?:cmd|exe)$/, ""), ...server.args].join("\n"),
  );

/** One number per thread. Entries are never removed, so no number is given twice. */
const browserThreads = new Map<ThreadId, number>();
/**
 * Keeps a browser server private to its thread, as the id does for the others. Codex shares a
 * server that speaks MCP 2026-07-28 between threads with equal settings for it. The start limit
 * counts for that, but not for the saved list, so each thread adds its number in microseconds to
 * the limit its config sets, or to Codex's 30 seconds.
 */
const ownStartLimit = (threadId: ThreadId, seconds = 30) => {
  const number = browserThreads.get(threadId) ?? browserThreads.size + 1;
  browserThreads.set(threadId, number);
  return seconds + number / 1e6;
};

interface CodexMcpServerNames {
  /** The stdio servers, the ones Codex starts per thread. */
  readonly stdio: ReadonlyArray<string>;
  /** The browser servers, with the start limit in seconds that their config sets. */
  readonly browsers?: ReadonlyMap<string, number | undefined>;
  /** Every server, the ones a per-name override can reach. */
  readonly all: ReadonlyArray<string>;
  /**
   * The config was read and leaves `model_auto_compact_token_limit` unset. Codex stops the turn
   * to compact at that limit, so a background start above it would never run.
   */
  readonly defaultCompactLimit: boolean;
}

const NO_CODEX_MCP_SERVER_NAMES: CodexMcpServerNames = {
  stdio: [],
  all: [],
  defaultCompactLimit: false,
};

/** Names of the MCP servers in a `config/read` config. */
function codexMcpServerNames(config: {
  readonly mcp_servers?: unknown;
  readonly model_auto_compact_token_limit?: number | null;
}): CodexMcpServerNames {
  const defaultCompactLimit = config.model_auto_compact_token_limit == null;
  const mcpServers = config.mcp_servers;
  if (mcpServers === null || typeof mcpServers !== "object")
    return { ...NO_CODEX_MCP_SERVER_NAMES, defaultCompactLimit };
  // Codex splits config override keys on every dot.
  const entries = Object.entries(mcpServers).filter(
    ([name, server]) => !name.includes(".") && server !== null && typeof server === "object",
  );
  return {
    stdio: entries
      .filter(([, server]) => typeof Reflect.get(server, "command") === "string")
      .map(([name]) => name),
    browsers: new Map(
      entries
        .filter(([, server]) => isBrowserMcpServer(server))
        .map(([name, server]) => [
          name,
          Reflect.get(server, "startup_timeout_sec") ??
            (Reflect.get(server, "startup_timeout_ms") / 1000 || undefined),
        ]),
    ),
    all: entries.map(([name]) => name),
    defaultCompactLimit,
  };
}

export function codexThreadRuntimeParams(input: {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly mcpServerNames?: CodexMcpServerNames;
  readonly modelSelection?: ModelSelection;
  readonly includeServiceTier?: boolean;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly reasoningEffort?: string | undefined;
  /** Upstream labs flag; omitted where Jones has not threaded the live setting. */
  readonly backgroundCompaction?: boolean;
  readonly lateBackgroundCompaction?: boolean;
  readonly mcpToolRefresh?: boolean;
}): {
  readonly cwd?: string;
  readonly model?: string;
  readonly serviceTier?: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
} {
  const { mcpSession, threadId } = input;
  const serviceTier = input.includeServiceTier
    ? getCodexServiceTierOptionValue(input.modelSelection)
    : undefined;
  const t3Server =
    mcpSession === undefined
      ? undefined
      : {
          url: mcpSession.endpoint,
          tool_timeout_sec: CODEX_T3_MCP_TOOL_TIMEOUT_SEC,
          http_headers: { Authorization: mcpSession.authorizationHeader },
        };
  const tools = mcpSession?.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  const mcpServerConfig: Record<string, Schema.Json> =
    t3Server === undefined
      ? {}
      : {
          // Override only T3's servers so launch-argument MCP servers survive;
          // the user's servers go in the same way, one key each.
          ...codexUserMcpServers(tools.servers, threadId, input.mcpServerNames),
          [`mcp_servers.${CODEX_T3_MCP_SERVER}`]: {
            ...t3Server,
            disabled_tools: CODEX_DIRECT_ONLY_T3_TOOLS,
          },
          // Code Mode runs a blocking wait or delegate wait as a nested call, and the model
          // keeps polling it. A second, direct-only registration makes it a plain tool call.
          [`mcp_servers.${CODEX_T3_DIRECT_MCP_SERVER}`]: {
            ...t3Server,
            http_headers: {
              ...t3Server.http_headers,
              [McpProviderSession.MCP_DIRECT_TOOLS_HEADER]: "1",
            },
            enabled_tools: CODEX_DIRECT_ONLY_T3_TOOLS,
            omit_tools_from: ["code_mode", "deferred"],
          },
        };
  return {
    ...(input.runtimePolicy?.cwd == null ? {} : { cwd: input.runtimePolicy.cwd }),
    ...(input.modelSelection === undefined ? {} : { model: input.modelSelection.model }),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    config: {
      ...CODEX_THREAD_CONFIG,
      ...(input.mcpToolRefresh ? CODEX_MCP_TOOL_REFRESH_CONFIG : {}),
      ...(!input.backgroundCompaction
        ? {}
        : input.lateBackgroundCompaction && input.mcpServerNames?.defaultCompactLimit === true
          ? CODEX_LATE_BACKGROUND_COMPACTION_CONFIG
          : CODEX_BACKGROUND_COMPACTION_CONFIG),
      ...(input.reasoningEffort === undefined
        ? {}
        : { model_reasoning_effort: input.reasoningEffort }),
      // One app-server serves many threads, so the id goes in per-thread shell config, not its env.
      ...(threadId === null
        ? {}
        : {
            [`shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`]: threadId,
            // The workspace's own variables, such as the GitHub login for its repository. Protocol
            // logging redacts keys that end in a secret's name, as `GH_TOKEN` does.
            ...Object.fromEntries(
              Object.entries(ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy)).map(
                ([name, value]) => [`shell_environment_policy.set.${name}`, value],
              ),
            ),
            // Codex starts the user's stdio MCP servers per thread, outside the shell policy.
            ...Object.fromEntries(
              (input.mcpServerNames?.stdio ?? [])
                // Codex can apply overlapping parent and child overrides in either order.
                .filter((name) => !Object.hasOwn(mcpServerConfig, `mcp_servers.${name}`))
                .flatMap((name) => [
                  input.mcpServerNames?.browsers?.has(name)
                    ? [
                        `mcp_servers.${name}.startup_timeout_sec`,
                        ownStartLimit(threadId, input.mcpServerNames.browsers.get(name)),
                      ]
                    : [`mcp_servers.${name}.env.${PortScanner.AGENT_THREAD_ENV}`, threadId],
                  // Codex gives each one a process group of its own; this tells its ports apart.
                  [`mcp_servers.${name}.env.${PortScanner.AGENT_MCP_SERVER_ENV}`, "1"],
                ]),
            ),
          }),
      ...mcpServerConfig,
      // A partial entry for a server Codex has no definition of fails the thread, so only the
      // names its config defines are switched off.
      ...Object.fromEntries(
        (tools.disabledAgentMcpServers ?? [])
          .filter(
            (name) =>
              (input.mcpServerNames?.all ?? []).includes(name) &&
              !Object.hasOwn(mcpServerConfig, `mcp_servers.${name}`),
          )
          .map((name) => [`mcp_servers.${name}.enabled`, false]),
      ),
      // Thread config is Codex's session-flags layer, which its skill rules
      // read alongside the user's config.toml; a later name rule wins.
      ...(tools.disabledSkills.length === 0
        ? {}
        : {
            skills: {
              config: tools.disabledSkills.map((name) => ({ name, enabled: false })),
            },
          }),
    },
  };
}

// What Codex passes on to a command server; it keeps the rest of its environment to itself.
// https://github.com/openai/codex/blob/main/codex-rs/rmcp-client/src/utils.rs
const CODEX_MCP_SERVER_VARIABLES =
  /^(?:HOME|LOGNAME|PATH|SHELL|USER|__CF_USER_TEXT_ENCODING|LANG|LC_ALL|TERM|TMPDIR|TZ|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|USERNAME|USERDOMAIN|USERPROFILE|HOMEDRIVE|HOMEPATH|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|LOCALAPPDATA|APPDATA|TEMP|TMP|POWERSHELL|PWSH)$/i;
const codexMcpServerEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(([name]) => CODEX_MCP_SERVER_VARIABLES.test(name)),
  );

/** The user's MCP servers as `mcp_servers.<name>` keys, which leave other servers alone. */
function codexUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
  threadId: ThreadId | null,
  codexServers: CodexMcpServerNames | undefined,
): Record<string, Schema.Json> {
  // Codex refuses a command and a URL merged under one name, so its own entry wins there.
  const mergeable = servers.filter(
    ({ name, transport }) =>
      !codexServers?.all.includes(name) ||
      codexServers.stdio.includes(name) === (transport.type === "stdio"),
  );
  return Object.fromEntries(
    mergeable.map((server) => [
      `mcp_servers.${server.name}`,
      server.transport.type === "stdio"
        ? {
            command: server.transport.command,
            args: [...server.transport.args],
            env: {
              ...mcpServerVariableRecord(server.transport.env),
              ...(threadId === null
                ? {}
                : {
                    ...(isBrowserMcpServer(server.transport) && !server.eager
                      ? {}
                      : { [PortScanner.AGENT_THREAD_ENV]: threadId }),
                    [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
                  }),
            },
            ...(threadId !== null && isBrowserMcpServer(server.transport) && !server.eager
              ? { startup_timeout_sec: ownStartLimit(threadId) }
              : {}),
          }
        : {
            url: server.transport.url,
            http_headers: mcpServerVariableRecord(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    client_id: server.transport.oauth.clientId,
                    ...(server.transport.oauth.clientSecret?.value
                      ? { client_secret: server.transport.oauth.clientSecret.value }
                      : {}),
                  },
                }),
          },
    ]),
  );
}

const decodeCodexResumeMetadata = Schema.decodeUnknownEffect(
  Schema.Struct({
    thread: Schema.Struct({ id: Schema.String, updatedAt: Schema.Number }),
    model: Schema.optional(Schema.NullOr(Schema.String)),
    modelProvider: Schema.optional(Schema.NullOr(Schema.String)),
    serviceTier: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);

const CodexChildSelection = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String }),
  model: Schema.NullOr(Schema.String),
  reasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
  serviceTier: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeCodexChildModel = Schema.decodeUnknownEffect(CodexChildSelection);

const decodeCodexChildThread = Schema.decodeUnknownEffect(
  Schema.Struct({
    thread: Schema.Struct({
      id: Schema.String,
      model: Schema.optional(Schema.NullOr(Schema.String)),
      reasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
);

// Without a deadline the spawner waits indefinitely for a process that ignores SIGTERM.
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds";

export const makeCodexAppServerSpawnCommand = Effect.fn(
  "CodexAdapter.makeCodexAppServerSpawnCommand",
)(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly threadId?: string | undefined;
}) {
  const agentScope = yield* AgentScope;
  const launch = yield* agentScope.wrap({
    command: input.command,
    args: input.args,
    name: "codex",
    threadId: input.threadId,
    env: input.env,
    shared: true,
  });
  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, {
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
  });
  return retainScopedCommand(
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
      shell: spawnCommand.shell,
      forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
    }),
    agentScope,
    launch,
  );
});

function readCodexProtocolPath(value: unknown, ...path: ReadonlyArray<string>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

/** Codex sets this on every command it starts, to that command's item id. */
const CODEX_COMMAND_ITEM_ENV = "CODEX_TOOL_CALL_ID";
const CODEX_THREAD_ENV_CONFIG_KEY = `shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`;

/**
 * One app-server serves every Codex thread on an instance, so each frame is routed to the
 * T3 thread it belongs to. Frames tied to no thread, such as `initialize`, go to the global log.
 */
function makeCodexProtocolThreadRouter() {
  const threadIdsByNativeId = new Map<string, ThreadId>();
  const threadIdsByRequest = new Map<string, ThreadId>();
  return (direction: "incoming" | "outgoing", frame: unknown): ThreadId | null => {
    const id = readCodexProtocolPath(frame, "id");
    const method = readCodexProtocolPath(frame, "method");
    const isRequest = typeof method === "string";
    const requestKey =
      typeof id === "string" || typeof id === "number"
        ? `${isRequest === (direction === "outgoing") ? "client" : "server"}:${id}`
        : undefined;
    if (!isRequest) {
      if (requestKey === undefined) return null;
      const threadId = threadIdsByRequest.get(requestKey);
      threadIdsByRequest.delete(requestKey);
      const nativeThreadId = readCodexProtocolPath(frame, "result", "thread", "id");
      if (threadId !== undefined && typeof nativeThreadId === "string") {
        threadIdsByNativeId.set(nativeThreadId, threadId);
      }
      return threadId ?? null;
    }

    const params = readCodexProtocolPath(frame, "params");
    const configuredThreadId = readCodexProtocolPath(params, "config", CODEX_THREAD_ENV_CONFIG_KEY);
    const nativeThreadId =
      readCodexProtocolPath(params, "threadId") ?? readCodexProtocolPath(params, "thread", "id");
    let threadId =
      typeof configuredThreadId === "string"
        ? ThreadId.make(configuredThreadId)
        : typeof nativeThreadId === "string"
          ? threadIdsByNativeId.get(nativeThreadId)
          : undefined;
    if (threadId === undefined && typeof nativeThreadId === "string") {
      const parentNativeThreadId = readCodexProtocolPath(
        params,
        "thread",
        "source",
        "subAgent",
        "thread_spawn",
        "parent_thread_id",
      );
      threadId =
        typeof parentNativeThreadId === "string"
          ? threadIdsByNativeId.get(parentNativeThreadId)
          : undefined;
      if (threadId !== undefined) threadIdsByNativeId.set(nativeThreadId, threadId);
    }
    if (threadId !== undefined && requestKey !== undefined) {
      threadIdsByRequest.set(requestKey, threadId);
    }
    return threadId ?? null;
  };
}

export function makeCodexAppServerProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): CodexClient.CodexAppServerClientOptions["logger"] | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  const routeThread = makeCodexProtocolThreadRouter();
  const privateRequests = new Set<number | string>();
  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    if (event.stage === "decoded") {
      const id = readCodexProtocolPath(event.payload, "id");
      const method = readCodexProtocolPath(event.payload, "method");
      if (
        event.direction === "outgoing" &&
        (method === "account/read" ||
          method === "account/rateLimits/read" ||
          method === "config/read")
      ) {
        // Config values can contain secrets under arbitrary MCP environment and header names.
        if (typeof id === "number" || typeof id === "string") privateRequests.add(id);
        return Effect.void;
      }
      if (
        event.direction === "incoming" &&
        method === undefined &&
        (typeof id === "number" || typeof id === "string") &&
        privateRequests.delete(id)
      )
        return Effect.void;
    }
    const threadId = event.stage === "decoded" ? routeThread(event.direction, event.payload) : null;
    return nativeEventLogger
      .write(
        {
          provider: CODEX_PROVIDER,
          protocol: "codex.app-server",
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: redactCodexProtocolValue(boundProviderEventForLogging(event)),
        },
        threadId,
      )
      .pipe(Effect.ignore);
  };
}

function redactCodexProtocolValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactCodexProtocolValue);
  }
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") {
      return value;
    }
    if (/^Bearer\s+/i.test(value)) {
      return "[REDACTED]";
    }
    const trimmed = value.trim();
    if (!(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )) {
      return value;
    }
    try {
      return Function.pipe(
        JSON.parse(trimmed) as unknown,
        boundProviderEventForLogging,
        redactCodexProtocolValue,
        JSON.stringify,
      );
    } catch {
      return value;
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [
      key,
      isSensitiveCodexProtocolKey(key)
        ? "[REDACTED]"
        : isVariableMap(key, nested)
          ? Object.fromEntries(Object.keys(nested).map((name) => [name, "[REDACTED]"]))
          : redactCodexProtocolValue(nested),
    ]),
  );
}

// Any value in an MCP server's env or headers may be a secret, whatever its name.
function isVariableMap(key: string, value: unknown): value is Record<string, unknown> {
  return (
    (key === "env" || key === "http_headers") &&
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isSensitiveCodexProtocolKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return (
    key === "openai/downloadUrl" ||
    normalized.endsWith("authorization") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("token") ||
    normalized.endsWith("password") ||
    normalized.endsWith("secret") ||
    normalized === "accountid" ||
    normalized === "email"
  );
}

export const registerCodexAppServerProcess = Effect.fn("registerCodexAppServerProcess")(
  function* (input: {
    readonly pid: number;
    readonly threadId: ThreadId;
    readonly processAttribution: ProcessAttribution.ProcessAttribution["Service"];
  }) {
    yield* input.processAttribution.registerProviderRoot({
      pid: input.pid,
      threadId: input.threadId,
      provider: CODEX_PROVIDER,
    });
  },
);

/** The native Codex behind `pid`: a launcher becomes it or, like npm's, runs it as a child. */
const findCodexProgram = Effect.fn("CodexAdapter.findCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const programs: Array<string> = [];
  if (platform === "linux") {
    const children = yield* fileSystem
      .readFileString(`/proc/${pid}/task/${pid}/children`)
      .pipe(Effect.orElseSucceed(() => ""));
    for (const candidate of [pid, ...children.split(" ").filter(Boolean)]) {
      const link = yield* fileSystem
        .readLink(`/proc/${candidate}/exe`)
        .pipe(Effect.orElseSucceed(() => ""));
      programs.push(link);
    }
  } else if (platform === "darwin") {
    // Codex leads its own process group. `ps` can show a bare "codex" where lsof has the path.
    // The limit is for lsof, which closes every possible fd. The locale keeps non-ASCII paths readable.
    const files = yield* spawner
      .string(
        ChildProcess.make("/bin/sh", [
          "-c",
          'ulimit -n 256 2>/dev/null; LC_ALL=en_US.UTF-8 exec /usr/sbin/lsof "$@"',
          "lsof",
          "-nP",
          "-w",
          "-a",
          "-g",
          String(pid),
          "-d",
          "txt",
          "-Fn",
        ]),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
    for (const line of files.split("\n")) if (line.startsWith("n")) programs.push(line.slice(1));
  }
  const program = programs.find((path) =>
    /^\/(?:.*\/)?codex(?:-[^/]*)?(?: \(deleted\))?$/.test(path),
  );
  if (program === undefined) return undefined;
  return yield* fileSystem.realPath(program).pipe(Effect.orElseSucceed(() => program));
});

const watchCodexProgram = Effect.fn("CodexAdapter.watchCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const program = yield* findCodexProgram(pid, fileSystem, spawner);
  if (program === undefined) return Effect.succeed(false);
  const identify = fileSystem.stat(program).pipe(
    Effect.map(
      ({ ino, size, mtime }) =>
        `${Option.getOrUndefined(ino)}:${size}:${Option.getOrUndefined(mtime)?.getTime()}`,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? "gone" : undefined)),
  );
  const launched = yield* identify;
  const onLinux = (yield* HostProcess.Platform) === "linux";
  // Linux marks a deleted program. Asked last, or `launched` could already be the new program.
  if (onLinux && (yield* findCodexProgram(pid, fileSystem, spawner))?.endsWith(" (deleted)")) {
    return Effect.succeed(true);
  }
  // A path missing without that mark is inside a container.
  if (launched === "gone") return Effect.succeed(!onLinux);
  return identify.pipe(
    Effect.map(
      (current) => current !== undefined && launched !== undefined && current !== launched,
    ),
  );
});

export const openCodexAppServerClient: (
  input: CodexAppServerClientOpenInput,
) => Effect.Effect<
  Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>,
  ProviderAdapter.ProviderAdapterOpenSessionError,
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
  | ProcessAttribution.ProcessAttribution
> = Effect.fn("CodexAdapter.open")(function* (input: CodexAppServerClientOpenInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const agentScope = yield* AgentScope;
  const processAttribution = yield* ProcessAttribution.ProcessAttribution;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  if (
    input.captureProducerLifetime !== undefined &&
    (input.runtimeGeneration === undefined || input.runtimeGeneration.length === 0)
  )
    return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: CODEX_PROVIDER,
      providerSessionId: input.providerSessionId,
      cause: "Original producer generation is required for lifetime evidence.",
    });
  const scope = yield* Scope.Scope;
  const environment = {
    ...codexAppServerEnvironment(input.environment),
    ...(input.settings.homePath ? { CODEX_HOME: input.settings.homePath } : {}),
  };
  const binaryPath = input.settings.binaryPath || "codex";
  const args = yield* resolveCodexAppServerArgs({
    binaryPath,
    launchArgs: resolveCodexLaunchArgs(input.settings.launchArgs, input.environment),
    cwd: yield* HostProcess.WorkingDirectory,
    environment,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  // Jones: the retained scoped command owns its scope stop; no separate finalizer is added here.
  const command = yield* makeCodexAppServerSpawnCommand({
    command: binaryPath,
    args:
      input.settings.setupMode === "managed"
        ? [...args, "-c", CODEX_LOCAL_THREAD_STORE_OVERRIDE]
        : args,
    env: environment,
    threadId: input.threadId,
  }).pipe(Effect.provideService(AgentScope, agentScope));
  yield* input.beforeSpawn ?? Effect.void;
  const handle = yield* spawner.spawn(command).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause,
        }),
    ),
  );
  // Windows has no scope to launch into: hold the running app-server in its job object.
  yield* trackAgentProcess(agentScope, scope, handle.pid, "codex");
  const unit = scopedCommandUnit(command, agentScope);
  if (unit !== undefined) yield* agentScope.hold(unit, handle.pid);
  input.captureProcessExit?.(verifyCodexProcessExit(handle));
  if (input.captureProducerLifetime !== undefined && input.runtimeGeneration !== undefined) {
    const lifetime = yield* CodexCapturedLifetime.captureCodexProducerLifetime({
      identity: {
        driver: "codex",
        instanceId: input.instanceId,
        providerSessionId: input.providerSessionId,
        threadId: input.threadId,
        generation: input.runtimeGeneration,
      },
      command,
      owner: agentScope,
      handle,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: CODEX_PROVIDER,
            providerSessionId: input.providerSessionId,
            cause,
          }),
      ),
    );
    if (lifetime !== undefined) input.captureProducerLifetime(lifetime);
  }
  const launcherRead = yield* PhysicalProcess.readLocalProcess(Number(handle.pid)).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
  );
  yield* registerCodexAppServerProcess({
    pid: Number(handle.pid),
    threadId: input.threadId,
    processAttribution,
  });

  // Its shells carry each thread's T3CODE_THREAD_ID, so port discovery reads listeners' threads.
  yield* Effect.acquireRelease(Effect.sync(portDiscovery.trackAgent), (release) =>
    Effect.sync(release),
  );
  const protocolLogger = makeCodexAppServerProtocolLogger({
    nativeEventLogger,
    providerSessionId: input.providerSessionId,
  });
  const context = yield* Layer.build(
    CodexClient.layerChildProcess(handle, {
      ...codexUndecodableLifecycleOptions,
      ...codexStartReplyObservationOptions(input.observeDecodedReply, protocolLogger),
      ...(input.onTermination === undefined ? {} : { onTermination: input.onTermination }),
    }),
  );
  const client = {
    ...(yield* Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context))),
    watchProgram: watchCodexProgram(handle.pid, fileSystem, spawner),
  };
  const jobPids = agentScope.windowsJobPids;
  const opened =
    unit === undefined || jobPids === undefined
      ? client
      : {
          ...client,
          windowsShellThreads: Effect.gen(function* () {
            const binding = yield* WindowsProcessEnvironment.NativeBinding;
            if (binding === null) return [];
            // MCP servers also inherit T3CODE_THREAD_ID. Codex stamps CODEX_THREAD_ID on its shells.
            const processes = WindowsProcessEnvironment.readNativeWindowsProcessEnvironments(
              binding,
              jobPids(unit),
              "CODEX_THREAD_ID",
            );
            if (!processes) return [];
            return [...processes.values()].flatMap(({ value }) => (value ? [value] : []));
          }),
        };
  // Jones: launcher attribution is keyed by the client object callers receive.
  yield* processAttribution.bindLauncher(
    opened,
    launcherRead.status === "observed" ? launcherRead.identity : null,
  );
  return opened;
});

export const createCodexAdapter = Effect.fn("CodexAdapter.createCodexAdapter")(function* (
  {
    instanceId,
    environment,
    enabled,
    config,
    viewedIdlePolicy,
  }: ProviderAdapterDriverCreateInput<CodexSettings> &
    Pick<CodexAdapterOptions, "viewedIdlePolicy">,
  hooks: Pick<
    CodexAdapterOptions,
    | "onUsageLimits"
    | "usageLogin"
    | "resolveRuntime"
    | "compatibility"
    | "models"
    | "skillNamesByCwd"
    | "managedHandoffAccess"
  > = {},
) {
  const clientFactory = yield* CodexAppServerClientFactory;
  const processAttribution = yield* Effect.serviceOption(ProcessAttribution.ProcessAttribution);
  const failoverEvidence = yield* Effect.serviceOption(CodexFailoverEvidence.CodexFailoverEvidence);
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const serverConfig = yield* ServerConfig;
  const homeLayout = yield* resolveCodexHomeLayout(config);

  yield* materializeCodexShadowHome(homeLayout).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterDriverCreateError({
          driver: CODEX_DRIVER_KIND,
          instanceId,
          detail: "Failed to materialize the Codex shadow home.",
          cause,
        }),
    ),
  );

  const settings = {
    ...config,
    enabled,
    binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    homePath: homeLayout.effectiveHomePath ?? "",
    launchArgs: codexHomeLaunchArgs(yield* Path.Path, homeLayout, config.launchArgs),
  } satisfies CodexSettings;

  const mergedEnvironment = withCodexSqliteHome(
    homeLayout,
    yield* mergeProviderInstanceEnvironment(environment, hostEnvironment),
  );
  return yield* makeCodexAdapter({
    instanceId,
    settings,
    // Managed setup runs its private runtime, so only an existing Codex looks on the vendor PATH.
    environment:
      config.setupMode === "managed"
        ? mergedEnvironment
        : yield* withVendorCliInstallPath(mergedEnvironment),
    clientFactory,
    digest,
    fileSystem,
    idAllocator,
    serverConfig,
    sampleUsage: yield* CodexSampleUsage.CodexSampleUsage,
    continuationRequests,
    watchCommandStops: portDiscovery.watchAgentCommandStops,
    ...(Option.isNone(processAttribution) ? {} : { processAttribution: processAttribution.value }),
    ...(Option.isNone(failoverEvidence) ? {} : { failoverEvidence: failoverEvidence.value }),
    ...(viewedIdlePolicy ? { viewedIdlePolicy } : {}),
    ...hooks,
  });
}, Effect.provide(CodexSampleUsage.layer));

export interface CodexAdapterOptions {
  readonly startupBudgetMs?: number;
  readonly sampleUsage: CodexSampleUsage.CodexSampleUsage["Service"];
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly instanceId: ProviderInstanceId;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly clientFactory: CodexAppServerClientFactoryShape;
  readonly processAttribution?: ProcessAttribution.ProcessAttribution["Service"];
  readonly failoverEvidence?: CodexFailoverEvidence.CodexFailoverEvidence["Service"];
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  readonly usageLogin?: () => { readonly account: string };
  /** The provider's published models, read per turn for catalog defaults. */
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  /** Enabled skills per workspace, shared with the driver's scan for the composer. */
  readonly skillNamesByCwd?: Map<string, ReadonlySet<string>>;
  readonly resolveRuntime?: Effect.Effect<CodexEffectiveRuntime, ProviderSetupError, Scope.Scope>;
  readonly managedHandoffAccess?: ManagedHandoffAccess;
  readonly compatibility?: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly digest: Digest.Digest["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly serverConfig: ServerConfig["Service"];
  /** Omitting this leaves late completions projection-only. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  /** Omitting this reports a command the user stopped as one that finished by itself. */
  readonly watchCommandStops?: PortScanner.PortDiscovery["Service"]["watchAgentCommandStops"];
}

class CodexInterruptAcknowledgementTimeout extends Schema.TaggedError<CodexInterruptAcknowledgementTimeout>()(
  "CodexInterruptAcknowledgementTimeout",
  { nativeThreadId: Schema.String, nativeTurnId: Schema.String },
) {
  override get message(): string {
    return `Codex did not acknowledge interruption of turn ${this.nativeTurnId} within three seconds; the turn may still be running.`;
  }
}

interface CodexRuntimeProducer {
  readonly continuityProducerId: string;
  readonly eventProducer: ProviderEventOrigin.ProviderEventProducer;
  readonly generation: string;
  readonly client: Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>;
  readonly scope: Scope.Closeable;
  readonly resolvedRuntime: CodexEffectiveRuntime | undefined;
  readonly bindings: Map<string, OrchestrationV2ProviderThread>;
  readonly unloadedThreads: Set<string>;
  readonly pendingReroutes: Map<string, ReadonlyArray<string>>;
  readonly observability: ReturnType<typeof makeCodexObservability>;
  readonly termination: Deferred.Deferred<
    CodexErrors.CodexAppServerError | CodexAppServerUnresponsiveError
  >;
  readonly terminalDrain: Deferred.Deferred<void>;
  readonly processExit: Effect.Effect<void, CodexErrors.CodexAppServerError> | undefined;
  readonly capturedLifetime: CodexCapturedLifetime.CapturedCodexProducerLifetime | undefined;
  readonly retirement: Effect.Success<ReturnType<typeof makeCodexProducerRetirement>>;
  readonly pluginSkillsReady: Effect.Effect<void>;
  /** Whether the program this process runs was replaced on disk. */
  programReplaced: Effect.Effect<boolean>;
  active: boolean;
  physicalProcess?: PhysicalProcessLease;
}

class CodexProducerContext extends Context.Reference<CodexRuntimeProducer | undefined>(
  "t3/CodexAdapter/ProducerContext",
  { defaultValue: () => undefined },
) {}

class CodexStartReplayDispatch extends Context.Reference<CodexStartDispatch | undefined>(
  "t3/CodexAdapter/StartReplayDispatch",
  { defaultValue: () => undefined },
) {}

class CodexAdmissionTargetContext extends Context.Reference<
  ControlAdmission.ControlAdmissionTarget | undefined
>("t3/CodexAdapter/AdmissionTarget", { defaultValue: () => undefined }) {}

class CodexTerminatingProducer extends Context.Reference<CodexRuntimeProducer | undefined>(
  "t3/CodexAdapter/TerminatingProducer",
  { defaultValue: () => undefined },
) {}

function codexObservedRuntimeIdentity(
  source: "thread/start" | "thread/resume" | "thread/fork",
  response: {
    readonly model?: string | null | undefined;
    readonly modelProvider?: string | null | undefined;
    readonly reasoningEffort?: string | null | undefined;
    readonly serviceTier?: string | null | undefined;
  },
) {
  const reported = (value: string | null | undefined, dimension: string) =>
    value?.trim()
      ? { status: "observed" as const, value: value.trim(), sourceEvent: "codex.thread/open" }
      : {
          status: "unavailable" as const,
          reason: `The thread-open response did not report ${dimension}.`,
        };
  return {
    backend: reported(response.modelProvider, "a backend"),
    model: reported(response.model, "a model"),
    account: {
      status: "unavailable" as const,
      reason: "The thread-open response does not bind an account to this runtime.",
    },
    serviceTier: reported(response.serviceTier, "a service tier"),
    threadSettings: codexThreadSettings(source, response.model, response.reasoningEffort),
  };
}
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapterTurnStartError);

export const makeCodexAdapter = Effect.fn("makeCodexAdapter")(function* (
  adapterOptions: CodexAdapterOptions,
) {
  const routingStore = yield* availableRoutingPolicyStore;
  const requireRoutedCodexUsage = Effect.fn("CodexAdapter.requireRoutedUsage")(function* (
    client: CodexClient.CodexAppServerClient["Service"],
    policy: ProviderAdapterRuntimePolicy | undefined,
    environment: NodeJS.ProcessEnv,
    retryTransientRead = false,
  ) {
    if (
      (yield* readRoutedCodexAccount(
        client,
        policy,
        environment,
        retryTransientRead,
        routingStore,
      )) === false
    )
      return yield* new CodexRoutedAccountUsageLimit();
  });

  const continuityEnvironment = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  const controlAdmission = yield* ControlAdmission.ControlAdmission;
  const assertControlAdmission = (target: ControlAdmission.ControlAdmissionTarget) =>
    controlAdmission.assertOpen(target).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderRuntimeBindingError({
            driver: CODEX_PROVIDER,
            detail: "A native request for this conversation has an unknown outcome.",
            cause,
          }),
      ),
    );
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // The elicitation handler shows T3 Code's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
  const gatewaySignInRequired = (threadId: ThreadId, server: string) =>
    mcpSessions
      .read(threadId)
      .pipe(
        Effect.flatMap((session) =>
          session?.gatewaySignInRequired === undefined
            ? Effect.succeed(false)
            : session.gatewaySignInRequired(server),
        ),
      );
  const { clientFactory, digest, fileSystem, idAllocator, serverConfig } = adapterOptions;
  const random = yield* SecureRandom.SecureRandom;
  const continuationRequests = adapterOptions.continuationRequests;
  const skillNamesByCwd = adapterOptions.skillNamesByCwd ?? new Map<string, ReadonlySet<string>>();
  // Lets promotion find a loaded thread's skills without I/O.
  const threadCwds = new Map<ProviderThreadId, string>();
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CODEX_PROVIDER,
    checksVersionAtHandshake: adapterOptions.compatibility !== undefined,
    requiresInstallationWhileRunning: true,
    viewedIdlePolicy: adapterOptions.viewedIdlePolicy ?? codexViewedIdlePolicy,
    getCapabilities: Effect.fn("CodexAdapter.getCapabilities")(function () {
      return Effect.succeed(CodexProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("CodexAdapter.planSelectionTransition")(function () {
      return Effect.succeed({
        type: "apply_on_next_turn",
        keepActiveSteeringSelection: true,
      } as const);
    }),
    needsOwnTurn: Effect.fn("CodexAdapter.needsOwnTurn")(function ({ text, providerThreadId }) {
      const skillNames = skillNamesByCwd.get(threadCwds.get(providerThreadId) ?? "");
      return Effect.succeed(skillNames !== undefined && steerInvokesCodexSkill(text, skillNames));
    }),
    openSession: Effect.fn("CodexAdapter.openSession")(
      function* (input) {
        const usageLogin = adapterOptions.usageLogin?.();
        const isUsageLoginCurrent = (retryLogin?: ServerProviderAuth) => {
          const current = adapterOptions.usageLogin?.();
          // A sibling can confirm a new login before this alias finishes probing.
          const confirmed =
            retryLogin?.email && retryLogin.workspaceId
              ? `${retryLogin.email}\0${retryLogin.workspaceId}`
              : undefined;
          if (confirmed && usageLogin?.account && usageLogin.account !== confirmed) return false;
          if (usageLogin === current) return true;
          if (!usageLogin?.account) return false;
          // During credential renewal a timed retry still belongs to the last
          // confirmed login. Never use that fallback for terminal or usage data.
          if (current?.account) return usageLogin.account === current.account;
          return usageLogin.account === confirmed;
        };
        const scope = yield* Scope.Scope;
        const sourceHandoffs = makeManagedSourceHandoffs(
          adapterOptions.managedHandoffAccess,
          adapterOptions.managedHandoffAccess !== undefined && Option.isSome(continuityEnvironment)
            ? yield* continuityEnvironment.value.getEnvironmentId
            : undefined,
        );
        yield* Effect.addFinalizer(() => Effect.sync(sourceHandoffs.clear));
        const runtimeUseLifetime = yield* Effect.serviceOption(RuntimeUseLifetime);
        const assertRuntimeUseActive = Option.isSome(runtimeUseLifetime)
          ? runtimeUseLifetime.value.assertActive.pipe(
              Effect.mapError((cause) =>
                toProtocolError("The original workspace use no longer admits work.", cause),
              ),
            )
          : Effect.void;
        const nativeCreationGuard = input.nativeCreationGuard;
        if (nativeCreationGuard !== undefined && input.runtimeLifecycle === undefined)
          return yield* toProtocolError(
            "Native creation requires the receiving runtime binding owner.",
          );
        yield* NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
          threadId: input.threadId,
          cwd: input.runtimePolicy.cwd,
        });

        const reserveGeneration = (threadId: ThreadId) =>
          input.runtimeLifecycle?.reserve(threadId) ??
          idAllocator.allocate.event({ threadId, providerSessionId: input.providerSessionId }).pipe(
            Effect.map(String),
            Effect.mapError((cause) =>
              toProtocolError("Cannot reserve a Codex process generation.", cause),
            ),
          );
        const producers = new Map<string, CodexRuntimeProducer>();
        let exclusiveStop: { generation: string; publish: Effect.Effect<void> } | undefined;
        const finishExclusiveStop = (generation: string) =>
          Effect.uninterruptible(
            Effect.suspend(() => {
              if (exclusiveStop?.generation !== generation) return Effect.void;
              const { publish } = exclusiveStop;
              exclusiveStop = undefined;
              return publish;
            }),
          );
        const startup = makeCodexStartup(adapterOptions.startupBudgetMs, controlAdmission);
        const handoffCompaction = makeCodexHandoffCompaction();
        const lateStarts =
          makeCodexLateStartRecovery<NonNullable<CodexTurnStartParams["additionalContext"]>>(
            handoffCompaction,
          );
        // Jones: ends an acknowledged turn that then goes silent for the whole budget.
        const turnSilence = yield* makeCodexTurnSilenceGuard();
        const silenceFences = makeCodexSilenceFences<CodexRuntimeProducer>();
        const threadRetirements = makeCodexThreadRetirements<CodexRuntimeProducer>();
        const admissionTarget = (
          threadId: string | null,
          nativeThreadId: string | null,
          producer: CodexRuntimeProducer = currentProducer,
        ): ControlAdmission.ControlAdmissionTarget => ({
          instanceId: adapterOptions.instanceId,
          threadId,
          nativeThreadId,
          producer: {
            instanceId: adapterOptions.instanceId,
            providerSessionId: input.providerSessionId,
            runtimeGeneration: producer.generation,
          },
        });
        const providerThreadTarget = (
          thread: OrchestrationV2ProviderThread,
          threadId = thread.appThreadId ?? input.threadId,
        ) => {
          const nativeId = thread.nativeThreadRef?.nativeId;
          return admissionTarget(threadId, nativeId?.trim() ? nativeId : null);
        };
        const lifecyclePermit = yield* Semaphore.make(1);
        const admitThread = (producer: CodexRuntimeProducer, threadId: ThreadId) =>
          Effect.suspend(() => {
            const detail = hasUnknownNativeStart()
              ? "Codex cannot admit a thread while a native start is unconfirmed."
              : !producer.active || producer !== currentProducer
                ? "Codex cannot admit a thread to an inactive or replaced runtime producer."
                : [...producer.bindings].some(
                      ([nativeId, bound]) =>
                        bound.appThreadId === threadId &&
                        threadRetirements.owns(producer, nativeId),
                    )
                  ? "Codex cannot rejoin a conversation committed to writer transfer in this producer."
                  : undefined;
            return detail !== undefined
              ? Effect.fail(new ProviderRuntimeBindingError({ driver: CODEX_PROVIDER, detail }))
              : assertControlAdmission(
                  admissionTarget(
                    threadId,
                    [...producer.bindings].find(
                      ([, bound]) => bound.appThreadId === threadId,
                    )?.[0] ?? null,
                    producer,
                  ),
                ).pipe(
                  Effect.andThen(assertRuntimeUseActive),
                  Effect.andThen(
                    input.runtimeLifecycle?.admit({
                      runtimeGeneration: producer.generation,
                      threadId,
                    }) ?? Effect.void,
                  ),
                );
          });
        const openProducer = (threadId: ThreadId, runtimePolicy: ProviderAdapterRuntimePolicy) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
                threadId,
                cwd: runtimePolicy.cwd,
              });
              const generation = yield* reserveGeneration(threadId);
              const useProducer = Option.isSome(runtimeUseLifetime)
                ? yield* runtimeUseLifetime.value
                    .beginProducer({
                      driver: "codex",
                      instanceId: adapterOptions.instanceId,
                      providerSessionId: input.providerSessionId,
                      threadId,
                      generation,
                    })
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapter.ProviderAdapterOpenSessionError({
                            driver: CODEX_PROVIDER,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                    )
                : undefined;
              const producerScope = yield* Scope.make();
              const retirement = yield* makeCodexProducerRetirement(
                Scope.close(producerScope, Exit.void),
                controlAdmission.retireGeneration({
                  instanceId: adapterOptions.instanceId,
                  providerSessionId: input.providerSessionId,
                  runtimeGeneration: generation,
                }),
              );
              const termination = yield* Deferred.make<
                CodexErrors.CodexAppServerError | CodexAppServerUnresponsiveError
              >();
              const terminalDrain = yield* Deferred.make<void>();
              let capturedLifetime: CodexCapturedLifetime.CapturedCodexProducerLifetime | undefined;
              let lifetimeConflict = false;
              const opened = yield* restore(
                Effect.gen(function* () {
                  const resolvedRuntime =
                    adapterOptions.resolveRuntime === undefined
                      ? undefined
                      : yield* adapterOptions.resolveRuntime;
                  yield* NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
                    threadId,
                    cwd: runtimePolicy.cwd,
                  });
                  const actualClient = yield* clientFactory.open({
                    instanceId: adapterOptions.instanceId,
                    threadId,
                    providerSessionId: input.providerSessionId,
                    runtimePolicy,
                    settings: resolvedRuntime?.config ?? adapterOptions.settings,
                    environment: resolvedRuntime?.environment ?? adapterOptions.environment,
                    onTermination: (error) =>
                      Deferred.succeed(termination, error).pipe(Effect.asVoid),
                    observeDecodedReply: (frame) => {
                      lateStarts.observeFrame(generation, frame);
                      turnSilence.observeFrame(generation, frame);
                    },
                    captureProcessExit: retirement.captureProcessExit,
                    runtimeGeneration: generation,
                    ...(useProducer === undefined
                      ? {}
                      : {
                          beforeSpawn: useProducer.beforeSpawn.pipe(
                            Effect.mapError(
                              (cause) =>
                                new ProviderAdapter.ProviderAdapterOpenSessionError({
                                  driver: CODEX_PROVIDER,
                                  providerSessionId: input.providerSessionId,
                                  cause,
                                }),
                            ),
                          ),
                        }),
                    captureProducerLifetime: (receipt) => {
                      if (capturedLifetime !== undefined && capturedLifetime !== receipt)
                        lifetimeConflict = true;
                      capturedLifetime ??= receipt;
                    },
                  });
                  return {
                    eventProducer: ProviderEventOrigin.makeProviderEventProducer({
                      driver: CODEX_PROVIDER,
                      instanceId: adapterOptions.instanceId,
                      providerSessionId: input.providerSessionId,
                      runtimeGeneration: generation,
                    }),
                    generation,
                    continuityProducerId: yield* random.uuidV4(),
                    termination,
                    terminalDrain,
                    processExit: retirement.processExit?.pipe(
                      Effect.tap(() => finishExclusiveStop(generation)),
                    ),
                    capturedLifetime: lifetimeConflict ? undefined : capturedLifetime,
                    retirement,
                    client: actualClient,
                    scope: producerScope,
                    resolvedRuntime,
                    bindings: new Map<string, OrchestrationV2ProviderThread>(),
                    unloadedThreads: new Set<string>(),
                    pendingReroutes: new Map<string, ReadonlyArray<string>>(),
                    observability: makeCodexObservability(),
                    pluginSkillsReady: yield* makeCodexPluginSkillsReady(actualClient),
                    programReplaced: Effect.succeed(false),
                    active: true,
                  } satisfies CodexRuntimeProducer;
                }).pipe(Effect.provideService(Scope.Scope, producerScope)),
              ).pipe(Effect.exit);
              if (useProducer !== undefined && !lifetimeConflict)
                yield* useProducer.capture(capturedLifetime).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("jones.runtime-use-capture-unavailable", {
                      generation,
                      cause,
                    }),
                  ),
                );
              yield* retirement.observeProcessExit;
              if (opened._tag === "Failure") {
                yield* retirement.close.pipe(Effect.orDie);
                yield* input.runtimeLifecycle?.abandon(generation) ?? Effect.void;
                return yield* Effect.failCause(opened.cause);
              }
              producers.set(generation, opened.value);
              return opened.value;
            }),
          );
        let currentProducer: CodexRuntimeProducer = yield* openProducer(
          input.threadId,
          input.runtimePolicy,
        );
        const codexProducerEnvironment = (producer: CodexRuntimeProducer) =>
          producer.resolvedRuntime?.environment ?? adapterOptions.environment;
        // Upstream's reset lookup may outlive native completion. Retain the exact terminal
        // until publication so retirement cannot strand it or let a replacement publish it.
        const pendingRootPublications = new Map<
          CodexRuntimeProducer,
          Map<
            ProviderTurnId,
            {
              readonly context: ActiveCodexTurnContext;
              readonly event: CodexRootTerminalEvent;
            }
          >
        >();
        const registrations: Array<(producer: CodexRuntimeProducer) => Effect.Effect<void>> = [];
        const pendingStartNotifications =
          makeCodexPendingStartNotifications<
            Effect.Effect<void, CodexErrors.CodexAppServerError>
          >();
        const requestThreadResume = (
          producer: CodexRuntimeProducer,
          threadId: string,
          params: Record<string, unknown>,
        ) =>
          Effect.suspend(() =>
            threadRetirements.owns(producer, threadId)
              ? CodexErrors.CodexAppServerRequestError.invalidRequest(
                  "This Codex conversation is committed to writer transfer.",
                )
              : threadRetirements.trackReload(
                  producer,
                  threadId,
                  producer.client.raw.request("thread/resume", { threadId, ...params }),
                ),
          );
        const queuedRootStops = new Map<ActiveCodexTurnContext, QueuedCodexRootStop>();
        const observedNativeTerminals = new WeakSet<ActiveCodexTurnContext>();
        const nativeStopsEnqueued = new WeakSet<ActiveCodexTurnContext>();
        const settleQueuedRootStop = (turn: ActiveCodexTurnContext) => {
          const stop = queuedRootStops.get(turn);
          if (stop === undefined) return;
          queuedRootStops.delete(turn);
          Deferred.doneUnsafe(stop.closed, Effect.void);
        };
        const findQueuedRootStopTurn = (
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
          nativeTurnId: string,
        ) => {
          const context = Ref.getUnsafe(activeTurns).get(nativeTurnId);
          if (
            context?.providerThread.nativeThreadRef?.nativeId === nativeThreadId &&
            queuedRootStops.get(context)?.producer === producer
          )
            return context;
          // Local lineage cleanup may remove the root before native input or its terminal arrives.
          for (const [turn, stop] of queuedRootStops) {
            if (
              stop.producer === producer &&
              turn.nativeTurnId === nativeTurnId &&
              turn.providerThread.nativeThreadRef?.nativeId === nativeThreadId
            )
              return turn;
          }
          return undefined;
        };
        const handleServerNotification: CodexRuntimeProducer["client"]["handleServerNotification"] =
          (method, handler) => {
            const install = (producer: CodexRuntimeProducer) =>
              producer.client.handleServerNotification(method, (payload) =>
                Effect.gen(function* () {
                  // Unload evidence belongs to the captured producer, even while it retires.
                  if (
                    (method === "thread/closed" || method === "thread/archived") &&
                    typeof payload === "object" &&
                    payload !== null
                  ) {
                    const nativeId = Reflect.get(payload, "threadId");
                    if (typeof nativeId === "string") {
                      if (method === "thread/archived")
                        return yield* threadRetirements.observeArchived(producer, nativeId);
                      const observed = yield* threadRetirements.observeClosed(
                        producer,
                        nativeId,
                        (owned) =>
                          Effect.gen(function* () {
                            producer.unloadedThreads.add(nativeId);
                            producer.observability.close(nativeId);
                            // Release exact native ownership before a detach or transfer waiter wakes.
                            if (!owned) return;
                            lateStarts.retireThread({
                              runtimeGeneration: producer.generation,
                              nativeThreadId: nativeId,
                            });
                            for (const [turn, stop] of queuedRootStops) {
                              if (
                                stop.producer === producer &&
                                turn.providerThread.nativeThreadRef?.nativeId === nativeId
                              ) {
                                yield* forgetClosedQueuedRoot(turn, stop);
                                settleQueuedRootStop(turn);
                              }
                            }
                          }),
                      );
                      if (!observed) return;
                      silenceFences.closed(producer, nativeId);
                    }
                  }
                  return yield* producer.active && producer === currentProducer
                    ? deferPendingStartNotification(
                        producer,
                        method,
                        payload,
                        handler(payload).pipe(
                          Effect.provideService(CodexProducerContext, producer),
                        ),
                      )
                    : Effect.void;
                }),
              );
            registrations.push(install);
            return install(currentProducer);
          };
        const handleServerRequest: CodexRuntimeProducer["client"]["handleServerRequest"] = (
          method,
          handler,
        ) => {
          const install = (producer: CodexRuntimeProducer) =>
            producer.client.handleServerRequest(method, (payload) =>
              Effect.suspend(() =>
                producer.active && producer === currentProducer
                  ? // Jones: Codex is quiet while an approval or question waits for an answer.
                    turnSilence.holdWhileHandling(
                      producer.generation,
                      payload,
                      handler(payload).pipe(Effect.provideService(CodexProducerContext, producer)),
                    )
                  : Effect.fail(
                      CodexErrors.CodexAppServerRequestError.invalidRequest(
                        "The Codex request belongs to a retired runtime.",
                      ),
                    ),
              ),
            );
          registrations.push(install);
          return install(currentProducer);
        };
        const requestAdmission = Effect.fn("CodexAdapter.requestAdmission")(function* (
          method: unknown,
          params: unknown,
          targetProducer?: CodexRuntimeProducer,
        ) {
          if (!ControlAdmission.isCodexMutation(method, params)) return;
          const producer = targetProducer ?? (yield* CodexProducerContext) ?? currentProducer;
          const nativeId =
            typeof params === "object" &&
            params !== null &&
            "threadId" in params &&
            typeof params.threadId === "string"
              ? params.threadId
              : null;
          const bound = nativeId === null ? undefined : producer.bindings.get(nativeId);
          const operationTarget = yield* CodexAdmissionTargetContext;
          yield* controlAdmission
            .assertOpen(
              admissionTarget(
                bound?.appThreadId ??
                  operationTarget?.threadId ??
                  (nativeId === null ? input.threadId : null),
                nativeId,
                producer,
              ),
            )
            .pipe(
              Effect.mapError((cause) =>
                CodexErrors.CodexAppServerRequestError.internalError(
                  "Native mutation is held pending conversation reconciliation.",
                  undefined,
                  { cause },
                ),
              ),
            );
        });
        const client = new Proxy(currentProducer.client, {
          get(_target, property) {
            if (property === "raw")
              return new Proxy(currentProducer.client.raw, {
                get(_raw, key) {
                  const raw = currentProducer.client.raw;
                  if (key === "request") {
                    const request: CodexRuntimeProducer["client"]["raw"]["request"] = Effect.fn(
                      "CodexAdapter.rawRequest",
                    )(function* (
                      method: string,
                      params?: unknown,
                    ): Effect.fn.Return<unknown, CodexErrors.CodexAppServerError> {
                      const producer = (yield* CodexProducerContext) ?? currentProducer;
                      yield* requestAdmission(method, params, producer);
                      return yield* producer.client.raw.request(method, params);
                    });
                    return request;
                  }
                  const member = Reflect.get(raw, key);
                  return typeof member === "function"
                    ? (...args: unknown[]) => Reflect.apply(member, raw, args)
                    : member;
                },
              });
            if (property === "handleServerNotification") return handleServerNotification;
            if (property === "handleServerRequest") return handleServerRequest;
            const actual = currentProducer.client;
            if (property === "request") {
              const request: CodexRuntimeProducer["client"]["request"] = Effect.fn(
                "CodexAdapter.request",
              )(function* <M extends CodexRpc.ClientRequestMethod>(
                method: M,
                params: CodexRpc.ClientRequestParamsByMethod[M],
              ): Effect.fn.Return<
                CodexRpc.ClientRequestResponsesByMethod[M],
                CodexErrors.CodexAppServerError
              > {
                const producer = (yield* CodexProducerContext) ?? currentProducer;
                yield* requestAdmission(method, params, producer);
                return yield* producer.client.request(method, params);
              });
              return request;
            }
            const member = Reflect.get(actual, property);
            return typeof member === "function"
              ? (...args: unknown[]) => Reflect.apply(member, actual, args)
              : member;
          },
        });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            currentProducer.active = false;
            currentProducer.eventProducer.drain();
            yield* currentProducer.retirement.close;
            yield* input.runtimeLifecycle?.abandon(currentProducer.generation) ?? Effect.void;
          }).pipe(Effect.orDie),
        );
        const codexZone = codexTimeZone(
          currentProducer.resolvedRuntime?.environment ?? adapterOptions.environment,
        );
        const rejectIfRetired = Effect.gen(function* () {
          const producer = (yield* CodexProducerContext) ?? currentProducer;
          if (
            !producer.active ||
            producer !== currentProducer ||
            (yield* Deferred.isDone(producer.termination))
          )
            return yield* new CodexAppServerRetiredError();
        });
        const threadsAwaitingContextRestore = yield* Ref.make(new Set<string>());
        let compactionKeepsAdditionalContext = false;
        let supportsRestartSteerReceipts = false;
        let supportsCompactionThreshold = false;
        let supportsMcpToolRefresh = false;
        // Older Codex drops client developer messages during compaction but only
        // resends additionalContext when it changes.
        const injectAdditionalContext = Effect.fn("CodexAdapter.injectAdditionalContext")(
          function* (
            threadId: string,
            targetClient: CodexRuntimeProducer["client"] = client,
            canEnqueue?: () => boolean,
          ) {
            const context = lateStarts.acceptedContext(threadId);
            if (!context) return;
            yield* requestAdmission("thread/inject_items", { threadId });
            const request = targetClient.request("thread/inject_items", {
              threadId,
              items: Object.entries(context).map(([key, entry]) =>
                entry.kind === "untrusted"
                  ? {
                      type: "message",
                      role: "user",
                      content: [
                        {
                          type: "input_text",
                          text: `<external_${key}>${entry.value}</external_${key}>`,
                        },
                      ],
                    }
                  : {
                      type: "message",
                      role: "developer",
                      content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
                    },
              ),
            });
            yield* canEnqueue === undefined
              ? request
              : withRequestAdmission(request, { canEnqueue });
          },
        );
        const restoreAdditionalContext = Effect.fn("CodexAdapter.restoreAdditionalContext")(
          (threadId: string, targetClient: CodexRuntimeProducer["client"]) =>
            injectAdditionalContext(threadId, targetClient),
          Effect.timeout("10 seconds"),
          Effect.catch((cause) =>
            Effect.logWarning("Failed to restore Codex additional context after compaction.", {
              cause,
            }),
          ),
        );
        const events = yield* Queue.unbounded<
          ProviderAdapter.ProviderAdapterEvent,
          ProviderAdapter.ProviderAdapterEventStreamError | Cause.Done
        >();
        const initialized = yield* Ref.make(false);
        // After a timeout the session is retiring; waiters must not re-send to the hung app-server.
        const initializeTimeout = yield* Ref.make<
          ProviderAdapter.ProviderAdapterEventStreamError | undefined
        >(undefined);
        // Codex rejects a second initialize on the shared app-server.
        const initializePermit = yield* Semaphore.make(1);
        const ensureInitialized = initializePermit.withPermit(
          Effect.gen(function* () {
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            const alreadyInitialized = yield* Ref.get(initialized);
            if (alreadyInitialized) {
              return;
            }
            const timedOut = yield* Ref.get(initializeTimeout);
            if (timedOut !== undefined) return yield* timedOut;

            yield* NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
              threadId: input.threadId,
              cwd: input.runtimePolicy.cwd,
            });
            const userAgent = yield* startup
              .observe(
                producer,
                producer.client.request("initialize", {
                  clientInfo: buildCodexInitializeParams().clientInfo,
                  capabilities: CODEX_CLIENT_CAPABILITIES,
                }),
                "reply",
                "initialize",
              )
              .pipe(
                Effect.map((response) => response.userAgent),
                Effect.catchTags({
                  // Codex can already be initialized when this connection first handshakes.
                  CodexAppServerRequestError: (error) =>
                    error.code === -32600 && error.errorMessage === "Already initialized"
                      ? Effect.succeed(null)
                      : Effect.fail(error),
                }),
                // A hung app-server never answers, and every thread on this shared
                // session waits behind the permit. Failing the event stream retires
                // the session, so the next turn spawns a fresh app-server.
                Effect.timeoutOrElse({
                  duration: CODEX_INITIALIZE_TIMEOUT,
                  orElse: () => {
                    const error = new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: CODEX_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      cause: `Codex app-server did not answer initialize within ${CODEX_INITIALIZE_TIMEOUT}.`,
                    });
                    return Ref.set(initializeTimeout, error).pipe(
                      Effect.andThen(Queue.fail(events, error)),
                      Effect.andThen(Effect.fail(error)),
                    );
                  },
                }),
              );
            const version = userAgent && /\/(\S+)/u.exec(userAgent)?.[1];
            const parsedVersion = version ? parseSemver(version) : null;
            if (parsedVersion) {
              compactionKeepsAdditionalContext =
                parsedVersion.major > 0 || parsedVersion.minor >= 171;
              supportsRestartSteerReceipts = parsedVersion.major > 0 || parsedVersion.minor >= 166;
              // The first 0.163 prereleases still take only a boolean.
              supportsCompactionThreshold =
                parsedVersion.major > 0 ||
                parsedVersion.minor > 163 ||
                (parsedVersion.minor === 163 && parsedVersion.prerelease.length === 0);
              // Older Codex warns about the unknown feature, or fails the thread under --strict-config.
              supportsMcpToolRefresh =
                parsedVersion.major > 0 ||
                parsedVersion.minor > 164 ||
                (parsedVersion.minor === 164 && parsedVersion.prerelease.length === 0);
            }
            const advisory =
              version && adapterOptions.compatibility
                ? yield* adapterOptions.compatibility(version)
                : undefined;
            const refused =
              version &&
              brokenRuntimeError({
                instanceId: adapterOptions.instanceId,
                name: "Codex",
                version,
                advisory,
              });
            if (refused) return yield* refused;
            yield* client.notify("initialized", undefined);
            // Nothing waits for this lookup. Until it ends, the program counts as not replaced.
            if (producer.client.watchProgram !== undefined) {
              yield* producer.client.watchProgram.pipe(
                Effect.map((check) => {
                  producer.programReplaced = check;
                }),
                Effect.forkIn(producer.scope),
              );
            }
            yield* Ref.set(initialized, true);
            const launcher =
              adapterOptions.processAttribution === undefined
                ? null
                : yield* adapterOptions.processAttribution.launcherFor(producer.client);
            producer.physicalProcess = PhysicalProcess.makePhysicalProcessLease({
              runtimeGeneration: producer.generation,
              launcher,
              enabled: CODEX_CLIENT_CAPABILITIES.experimentalApi,
              isCurrent: () => producer.active && producer === currentProducer,
              request: () => producer.client.raw.request("server/diagnostics", {}),
              readProcess: (pid) =>
                PhysicalProcess.readLocalProcess(pid).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                ),
            });
          }),
        );
        // A failed open is discarded, so the next turn spawns the updated binary.
        if (adapterOptions.compatibility !== undefined) yield* ensureInitialized;
        const now = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now,
        });
        const readCodexConfig = Effect.fn("CodexAdapter.readCodexConfig")(function* (
          cwd: string | null | undefined,
          beforeTurn = false,
        ) {
          const producer = (yield* CodexProducerContext) ?? currentProducer;
          yield* rejectIfRetired;
          return yield* producer.client
            .request("config/read", {
              ...(cwd === undefined ? {} : { cwd }),
              includeLayers: false,
            })
            .pipe(
              Effect.map(({ config }) => config),
              Effect.catchIf(
                (cause) => !beforeTurn || cause._tag !== "CodexAppServerProcessExitedError",
                (cause) =>
                  Effect.logDebug("Codex configuration is unavailable.", {
                    category: cause._tag,
                  }).pipe(Effect.as(undefined)),
              ),
              Effect.timeoutOrElse({
                duration: CODEX_CONFIG_READ_DEADLINE,
                orElse: () => {
                  const error = new CodexAppServerUnresponsiveError({ method: "config/read" });
                  return Deferred.succeed(producer.termination, error).pipe(
                    Effect.andThen(Effect.fail(error)),
                  );
                },
              }),
            );
        });
        // The outcome of an unanswered request is unknown, so it fails rather than retries.
        const withAppServerDeadline =
          (method: string) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.gen(function* () {
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              return yield* effect.pipe(
                Effect.timeoutOrElse({
                  duration: CODEX_APP_SERVER_REQUEST_DEADLINE,
                  orElse: () => {
                    const error = new CodexAppServerUnresponsiveError({ method });
                    return Deferred.succeed(producer.termination, error).pipe(
                      Effect.andThen(Effect.fail(error)),
                    );
                  },
                }),
              );
            });
        // Read per thread: a workspace's project config can add its own servers.
        const readMcpServerNames = (cwd: string | null | undefined) =>
          ensureInitialized.pipe(
            Effect.andThen(readCodexConfig(cwd ?? undefined)),
            // An unread config cannot show the default compact limit.
            Effect.map((config) =>
              config === undefined ? NO_CODEX_MCP_SERVER_NAMES : codexMcpServerNames(config),
            ),
          );
        // An administrator can allow servers by command, which Codex sees only if it starts them.
        const unmanaged = yield* Effect.cached(
          ensureInitialized.pipe(
            Effect.andThen(client.request("configRequirements/read", undefined)),
            Effect.map(({ requirements }) => requirements == null),
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => false),
          ),
        );
        /** The session as Codex gets it. Only what builds a thread's config needs this one. */
        const readThreadMcpSession = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          cwd: string | null | undefined,
          codexServers: CodexMcpServerNames,
        ) {
          if (threadId === null) return undefined;
          const session = yield* mcpSessions.read(threadId);
          // Codex merges our entry into its own of that name, and one with both a command and a URL
          // fails the thread. Without its config, any name could clash.
          const clashes = (name: string) =>
            codexServers === NO_CODEX_MCP_SERVER_NAMES || codexServers.all.includes(name);
          const servers = session?.tools?.servers.map((server) =>
            clashes(server.name) ? { ...server, eager: true } : server,
          );
          const hasCommands = servers?.some(
            ({ transport, eager }) => transport.type === "stdio" && !eager,
          );
          if (!session?.tools || !servers || !session.relayCommands || !hasCommands) return session;
          if (!(yield* unmanaged)) return session;
          const relayed = { ...session, tools: { ...session.tools, servers } };
          return yield* McpProviderSession.withCommandsOnFirstUse(relayed, {
            agent: "codex",
            cwd: cwd ?? process.cwd(),
            environment: codexMcpServerEnvironment(adapterOptions.environment),
          });
        });
        const waitForMentionedPlugin = (text: string) =>
          text.includes(":") &&
          text.matchAll(SKILL_MENTION_PATTERN).some((match) => match[2]?.includes(":"))
            ? Effect.suspend(() => currentProducer.pluginSkillsReady)
            : Effect.void;
        const readSkillNames = Effect.fn("CodexAdapter.readSkillNames")(
          function* (cwd: string | null, text: string) {
            yield* waitForMentionedPlugin(text);
            const response = yield* client
              .request("skills/list", { cwds: cwd === null ? [] : [cwd] })
              .pipe(Effect.timeout("5 seconds"));
            const skillNames = enabledSkillNames(response.data.flatMap((entry) => entry.skills));
            if (cwd !== null) skillNamesByCwd.set(cwd, skillNames);
            return skillNames;
          },
          // A lookup that fails must not lose the steer.
          Effect.catch(() =>
            Effect.logDebug("Codex skills read failed.").pipe(Effect.as(new Set<string>())),
          ),
        );
        const rateLimitSnapshot = yield* Ref.make<CodexRateLimitSnapshot | undefined>(undefined);
        const limitedTurnItems = yield* Ref.make(
          new Map<ProviderThreadId, Extract<OrchestrationV2TurnItem, { type: "error" }>>(),
        );
        const activeTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
        // Codex reports MCP startup on thread start, usually before the turn context exists.
        const pendingMcpStartup = new Map<string, Map<string, boolean | null>>();
        // By native thread. An ended load stays until the next one, so late reports find it ended.
        const mcpStartupLoads = new Map<string, McpProviderSessions.StartupLoad>();
        /** The new load, or undefined when the thread already has a live one. */
        const beginMcpStartupLoad = (nativeThreadId: string) => {
          if (mcpStartupLoads.get(nativeThreadId)?.ended === false) return undefined;
          const load: McpProviderSessions.StartupLoad = { ended: false };
          mcpStartupLoads.set(nativeThreadId, load);
          return load;
        };
        const endMcpStartupLoad = (nativeThreadId: string) => {
          pendingMcpStartup.delete(nativeThreadId);
          const load = mcpStartupLoads.get(nativeThreadId);
          if (load !== undefined) load.ended = true;
        };
        // By server name: the shared app-server signs a server in for every thread at once.
        const mcpSignIns = new Map<string, CodexMcpSignIn>();
        const failoverNativeEvidence = makeCodexFailoverNativeEvidence<ActiveCodexTurnContext>();
        yield* Effect.addFinalizer(() => Effect.sync(() => failoverNativeEvidence.clear()));
        const turnTokenUsageByThread = new Map<string, CodexTurnTokenUsageState>();
        const usageStateForThread = (nativeThreadId: string) => {
          let state = turnTokenUsageByThread.get(nativeThreadId);
          if (!state) {
            state = makeCodexTurnTokenUsageState();
            turnTokenUsageByThread.set(nativeThreadId, state);
          }
          return state;
        };
        const beginTurnTokenUsage = (context: ActiveCodexTurnContext) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (!nativeThreadId) return;
          const state = usageStateForThread(nativeThreadId);
          if (state.activeTurnId !== context.nativeTurnId) {
            state.byTurnId.clear();
            state.activeTurnId = context.nativeTurnId;
            getCodexTurnAccumulator(state, context.nativeTurnId);
          }
        };
        const markSubagentUsage = (context: ActiveCodexTurnContext) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (!nativeThreadId) return;
          getCodexTurnAccumulator(
            usageStateForThread(nativeThreadId),
            context.nativeTurnId,
          ).hasSubagents = true;
        };
        const pendingRootTurns = yield* Ref.make(
          new Map<
            string,
            {
              readonly turnInput: ProviderAdapterTurnInput;
              readonly hasPrompt?: boolean;
              readonly startSent?: boolean;
            }
          >(),
        );
        // Jones start owner: one request per native turn/start, retaining the
        // effective settings so upstream's capacity continuation never re-resolves them.
        type CapacityRequest = {
          state: CodexCapacityContinuationState;
          readonly input: ProviderAdapterTurnInput;
          readonly params: CodexTurnStartParams;
          readonly earlyErrors: Map<string, CodexSchema.V2ErrorNotification>;
          readonly earlyCompletions: Map<string, CodexSchema.V2TurnCompletedNotification>;
          readonly earlyStarts: Map<string, CodexSchema.V2TurnStartedNotification>;
          /** The failed turn this promptless start continues (upstream capacity retry). */
          readonly continuationOf?: ActiveCodexTurnContext;
          /** The root an original start's ACK registered; it owns any later local terminal. */
          acknowledgedContext?: ActiveCodexTurnContext;
          startDispatched: boolean;
          /**
           * Jones: turn/start was handed to the original producer. Clearing
           * startDispatched after a definitive reply preserves this fact.
           */
          startSent: boolean;
          lateStartDispatch?: CodexStartDispatch | undefined;
          reconcileLateInline?: Effect.Effect<void> | undefined;
          forwardPendingStartStop?: Effect.Effect<boolean> | undefined;
          stopRequested?: true;
          pendingStartCancelled?: Deferred.Deferred<void> | undefined;
          terminalEmitted: boolean;
        };
        const makeCapacityRequest = (
          turnInput: ProviderAdapterTurnInput,
          params: CodexTurnStartParams,
          nativeThreadId: string,
          runtimeGeneration: string,
          continuation?: {
            readonly of: ActiveCodexTurnContext;
            readonly retryOrdinal: number;
            readonly retiredNativeTurnIds: ReadonlyArray<string>;
          },
        ): CapacityRequest => ({
          state: makeCodexCapacityContinuation(
            {
              runId: turnInput.runId,
              attemptId: turnInput.attemptId,
              providerThreadId: turnInput.providerThread.id,
              nativeThreadId,
              runtimeGeneration,
            },
            continuation,
          ),
          input: turnInput,
          params,
          earlyErrors: new Map(),
          earlyCompletions: new Map(),
          earlyStarts: new Map(),
          ...(continuation === undefined ? {} : { continuationOf: continuation.of }),
          terminalEmitted: false,
          startDispatched: false,
          startSent: false,
        });
        const capacityByThread = new Map<string, CapacityRequest>();
        const capacityByTurn = new Map<string, CapacityRequest>();
        const capacityRetryFacts = makeCodexCapacityRetryFacts<ActiveCodexTurnContext>();
        let capacityScopeClosed = false;
        let nativeStartUnknown = false;
        const hasUnknownNativeStart = () =>
          nativeStartUnknown || lateStarts.blocked || handoffCompaction.blocked;
        const ownsNativeBinding = (
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
          providerThreadId: string,
        ) =>
          !capacityScopeClosed &&
          producer.active &&
          producer === currentProducer &&
          !Deferred.isDoneUnsafe(producer.termination) &&
          producer.bindings.get(nativeThreadId)?.id === providerThreadId &&
          !threadRetirements.owns(producer, nativeThreadId);
        const requestRootInterrupt = Effect.fn("CodexAdapter.requestRootInterrupt")(function* (
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
          nativeTurnId: string,
          admission: { readonly canEnqueue: () => boolean; readonly onEnqueued: () => void },
        ) {
          const enqueued = yield* Deferred.make<void>();
          yield* withRequestAdmission(
            producer.client.request("turn/interrupt", {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
            }),
            {
              canEnqueue: admission.canEnqueue,
              onEnqueued: () => {
                admission.onEnqueued();
                Deferred.doneUnsafe(enqueued, Effect.void);
              },
            },
          ).pipe(
            Effect.raceFirst(
              Deferred.await(enqueued).pipe(
                // Protocol logging can suspend before queue admission.
                Effect.andThen(Effect.sleep(STOP_REQUEST_BUDGET_MS)),
                Effect.andThen(
                  new CodexInterruptAcknowledgementTimeout({ nativeThreadId, nativeTurnId }),
                ),
              ),
            ),
          );
        });
        const sendQueuedRootStop = (
          turn: ActiveCodexTurnContext,
          stop: QueuedCodexRootStop,
          nativeThreadId: string,
        ) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const producer = stop.producer;
              const ownsStop = () =>
                queuedRootStops.get(turn) === stop &&
                !observedNativeTerminals.has(turn) &&
                ownsNativeBinding(producer, nativeThreadId, turn.providerThread.id) &&
                !producer.unloadedThreads.has(nativeThreadId) &&
                Ref.getUnsafe(activeTurns).get(turn.nativeTurnId) === turn;
              if (stop.delivery !== "pending" || !ownsStop()) return;
              // Both callers compete before allocating an RPC ID. Transport admission still
              // rechecks the exact binding at enqueue.
              stop.delivery = "requesting";
              const params = { threadId: nativeThreadId, turnId: turn.nativeTurnId };
              // A caller can time out while the outgoing logger is still running. The
              // producer owns the reserved send until enqueue or exact turn closure.
              const request = yield* requestAdmission("turn/interrupt", params, producer).pipe(
                Effect.andThen(
                  requestRootInterrupt(producer, nativeThreadId, turn.nativeTurnId, {
                    canEnqueue: ownsStop,
                    onEnqueued: () => {
                      stop.delivery = "dispatched";
                      nativeStopsEnqueued.add(turn);
                    },
                  }),
                ),
                Effect.tap(() =>
                  Effect.sync(() => {
                    stop.delivery = "acknowledged";
                  }),
                ),
                Effect.raceFirst(Deferred.await(stop.closed)),
                Effect.catch((cause) =>
                  stop.delivery === "requesting" && !ownsStop() ? Effect.void : Effect.fail(cause),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (stop.delivery === "requesting") stop.delivery = "pending";
                  }),
                ),
                Effect.interruptible,
                Effect.forkIn(producer.scope, { startImmediately: true }),
              );
              yield* restore(Fiber.join(request));
            }),
          );
        const retainRootStop = Effect.fn("CodexAdapter.retainRootStop")(function* (
          turn: ActiveCodexTurnContext,
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
          observation?: {
            readonly awaitStop: Effect.Effect<boolean>;
            readonly wasStopped: Effect.Effect<boolean>;
          },
        ) {
          if (
            observedNativeTerminals.has(turn) ||
            Ref.getUnsafe(activeTurns).get(turn.nativeTurnId) !== turn ||
            turn.providerThread.runtimeIdentity?.runtimeGeneration !== producer.generation ||
            !ownsNativeBinding(producer, nativeThreadId, turn.providerThread.id) ||
            producer.unloadedThreads.has(nativeThreadId)
          )
            return;
          const existing = turn.queuedRootStop;
          if (existing !== undefined) {
            if (observation === undefined) Deferred.doneUnsafe(existing.authorized, Effect.void);
            return existing;
          }
          const closed = Deferred.makeUnsafe<void>();
          const authorized = Deferred.makeUnsafe<void>();
          if (observation === undefined) Deferred.doneUnsafe(authorized, Effect.void);
          const stop: QueuedCodexRootStop = {
            producer,
            closed,
            authorized,
            wasStopped: observation?.wasStopped ?? Effect.succeed(true),
            delivery: "pending",
          };
          turn.queuedRootStop = stop;
          queuedRootStops.set(turn, stop);
          const ready = turn.nativeStartReady;
          yield* Effect.gen(function* () {
            if (ready !== undefined) {
              const confirmation = Deferred.await(authorized);
              const awaitAuthorization =
                observation === undefined
                  ? confirmation
                  : Effect.raceFirst(
                      confirmation,
                      observation.awaitStop.pipe(
                        Effect.flatMap((stopped) =>
                          stopped
                            ? Deferred.succeed(authorized, undefined).pipe(Effect.asVoid)
                            : Effect.never,
                        ),
                      ),
                    );
              yield* awaitAuthorization.pipe(
                Effect.andThen(Deferred.await(ready)),
                Effect.andThen(
                  sendQueuedRootStop(turn, stop, nativeThreadId).pipe(
                    Effect.timeout(STOP_REQUEST_BUDGET_MS),
                  ),
                ),
                Effect.raceFirst(Deferred.await(closed)),
                Effect.catch((cause) =>
                  queuedRootStops.get(turn) === stop
                    ? Effect.logWarning("Codex could not confirm a deferred queued Stop.", {
                        cause,
                      })
                    : Effect.void,
                ),
              );
            }
            yield* Deferred.await(closed);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (queuedRootStops.get(turn) === stop) settleQueuedRootStop(turn);
              }),
            ),
            Effect.interruptible,
            Effect.forkIn(producer.scope, { startImmediately: true }),
          );
          return stop;
        }, Effect.uninterruptible);
        const confirmQueuedInlineDelivery = (
          turn: ActiveCodexTurnContext,
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
        ) => {
          const delivery = turn.queuedInlineDelivery;
          if (
            delivery === undefined ||
            delivery.producer !== producer ||
            turn.providerThread.nativeThreadRef?.nativeId !== nativeThreadId ||
            !ownsNativeBinding(producer, nativeThreadId, turn.providerThread.id) ||
            producer.unloadedThreads.has(nativeThreadId)
          )
            return Effect.void;
          delete turn.queuedInlineDelivery;
          return delivery.record.pipe(
            Effect.forkIn(producer.scope, { startImmediately: true }),
            Effect.asVoid,
          );
        };
        const hasPendingRootStop = (
          producer: CodexRuntimeProducer,
          nativeThreadId?: string,
          options?: { readonly ignoreIdleObservers: true },
        ) => {
          if (silenceFences.blocked(producer, nativeThreadId)) return true;
          for (const [turn, stop] of queuedRootStops) {
            // Jones: Codex acknowledges every start as queued, so each turn keeps an observer
            // until it ends. Once the turn runs, the observer is work only if it saw a Stop.
            if (
              options?.ignoreIdleObservers &&
              !Deferred.isDoneUnsafe(stop.authorized) &&
              turn.nativeStartReady !== undefined &&
              Deferred.isDoneUnsafe(turn.nativeStartReady)
            )
              continue;
            if (
              stop.producer === producer &&
              (nativeThreadId === undefined ||
                turn.providerThread.nativeThreadRef?.nativeId === nativeThreadId)
            )
              return true;
          }
          return false;
        };
        type CapacitySignalWithoutBinding<T> = T extends { readonly binding: unknown }
          ? Omit<T, "binding">
          : never;
        const reduceCapacity = (
          request: CapacityRequest,
          signal: CapacitySignalWithoutBinding<CodexCapacityContinuationSignal>,
        ) => {
          request.state = reduceCodexCapacityContinuation(request.state, {
            ...signal,
            binding: request.state.binding,
          } as CodexCapacityContinuationSignal);
        };
        // Retries belong to the exact producer that received the original prompt.
        // A replacement may resume the cursor, but cannot replay this attempt.
        const currentCapacityBinding = (request: CapacityRequest) =>
          !capacityScopeClosed &&
          currentProducer.active &&
          capacityByThread.get(request.state.binding.nativeThreadId) === request &&
          request.input.providerThread.providerSessionId === input.providerSessionId &&
          request.input.providerThread.providerInstanceId === adapterOptions.instanceId &&
          request.input.providerThread.id === request.state.binding.providerThreadId &&
          request.input.providerThread.nativeThreadRef?.driver === CODEX_PROVIDER &&
          request.input.providerThread.nativeThreadRef.nativeId ===
            request.state.binding.nativeThreadId &&
          request.input.runId === request.state.binding.runId &&
          request.input.attemptId === request.state.binding.attemptId &&
          request.state.binding.runtimeGeneration === currentProducer.generation;

        // Even a definitive rejection cannot make an issued retry eligible for adoption.
        const canAdoptUnsentCapacityStart = (request: CapacityRequest) =>
          !request.startSent &&
          request.state.phase === "awaiting_start" &&
          currentCapacityBinding(request);

        const releaseCapacityRequest = (request: CapacityRequest) => {
          if (!request.startSent && request.lateStartDispatch !== undefined)
            lateStarts.release(request.lateStartDispatch);
          // A terminal replay can release capacity while buffered background
          // output remains. Its start caller still owns that drain; failures
          // and retired producers must discard it immediately.
          if (
            request.lateStartDispatch !== undefined &&
            (!request.terminalEmitted ||
              request.lateStartDispatch.unknown ||
              capacityScopeClosed ||
              !currentProducer.active ||
              request.state.binding.runtimeGeneration !== currentProducer.generation)
          )
            pendingStartNotifications.clear(request.lateStartDispatch);
          if (capacityByThread.get(request.state.binding.nativeThreadId) === request) {
            capacityByThread.delete(request.state.binding.nativeThreadId);
          }
          for (const [nativeTurnId, owner] of capacityByTurn) {
            if (owner === request) {
              failoverNativeEvidence.forget(nativeTurnId);
              capacityByTurn.delete(nativeTurnId);
            }
          }
        };
        const forgetClosedQueuedRoot = Effect.fn("CodexAdapter.forgetClosedQueuedRoot")(function* (
          turn: ActiveCodexTurnContext,
          stop: QueuedCodexRootStop,
        ) {
          // Closure can reach the reader before the observer sees a committed Stop.
          if (!Deferred.isDoneUnsafe(stop.authorized) && !(yield* stop.wasStopped)) return;
          yield* turnTerminalizationPermit.withPermits(1)(
            Effect.gen(function* () {
              if (
                queuedRootStops.get(turn) !== stop ||
                turn.nativeStartReady === undefined ||
                Deferred.isDoneUnsafe(turn.nativeStartReady)
              )
                return;
              // Closure ends the stopped root's live ownership without proving input delivery.
              const removed = yield* Ref.modify(activeTurns, (active) => {
                if (active.get(turn.nativeTurnId) !== turn) return [false, active];
                const remaining = new Map(active);
                remaining.delete(turn.nativeTurnId);
                return [true, remaining];
              });
              if (!removed) return;
              delete turn.queuedInlineDelivery;
              const request = capacityByTurn.get(turn.nativeTurnId);
              if (request?.acknowledgedContext === turn) releaseCapacityRequest(request);
              const waiter = (yield* Ref.get(turnWaiters)).get(turn.nativeTurnId);
              if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined);
              yield* Deferred.succeed(turn.nativeStartReady, undefined);
            }),
          );
        });
        // Upstream's capacity continuation, sent through the start owner that
        // started the failed turn: same binding and settings, without the prompt.
        const makeCapacityContinuationRequest = (
          previous: CapacityRequest,
          failed: ActiveCodexTurnContext,
        ) => {
          const next = makeCapacityRequest(
            { ...failed.input, providerTurnOrdinal: failed.providerTurnOrdinal + 1 },
            previous.params,
            previous.state.binding.nativeThreadId,
            previous.state.binding.runtimeGeneration,
            {
              of: failed,
              // Every retry of the run counts, so a late-interrupt retry never resends the prompt.
              retryOrdinal: Math.max(
                1,
                (failed.capacityRetryAttempt ?? 0) + (failed.lateInterruptRetryAttempt ?? 0),
              ),
              retiredNativeTurnIds: [...previous.state.retiredNativeTurnIds, failed.nativeTurnId],
            },
          );
          releaseCapacityRequest(previous);
          capacityByThread.set(next.state.binding.nativeThreadId, next);
          return next;
        };

        // Decoded live terminals and hydrated history carry the same start/Stop
        // receipts, even if notification replay overflows or is cancelled.
        const observeNativeTerminal = Effect.fnUntraced(function* (
          producer: CodexRuntimeProducer,
          completion: CodexSchema.V2TurnCompletedNotification,
        ) {
          const binding = {
            runtimeGeneration: producer.generation,
            nativeThreadId: completion.threadId,
          };
          const status = mapCodexTurnStatus(completion.turn.status);
          if (
            producer.active &&
            producer === currentProducer &&
            !handoffCompaction.ownsTurn(binding, completion.turn.id) &&
            (status === "completed" || status === "failed" || status === "interrupted")
          ) {
            silenceFences.terminal(producer, completion);
            const registeredTurn = Ref.getUnsafe(activeTurns).get(completion.turn.id);
            if (
              registeredTurn?.providerThread.nativeThreadRef?.nativeId === completion.threadId &&
              registeredTurn.providerThread.runtimeIdentity?.runtimeGeneration ===
                producer.generation
            ) {
              // The reader can observe the terminal before persistence releases the active turn.
              observedNativeTerminals.add(registeredTurn);
            }
            const stoppedTurn = findQueuedRootStopTurn(
              producer,
              completion.threadId,
              completion.turn.id,
            );
            lateStarts.complete(binding, completion.turn.id, () => ({
              nativeTurnId: completion.turn.id,
              status,
              startedAt:
                completion.turn.startedAt === null
                  ? null
                  : codexTimestamp(completion.turn.startedAt),
              completedAt: codexTimestamp(completion.turn.completedAt),
              ...(completion.turn.items.some((item) => item.type === "userMessage")
                ? { inputObserved: true }
                : {}),
            }));
            if (stoppedTurn !== undefined) {
              settleQueuedRootStop(stoppedTurn);
              if (completionProvesQueuedInput(completion.turn))
                yield* confirmQueuedInlineDelivery(stoppedTurn, producer, completion.threadId);
            }
            return true;
          }
          return false;
        });

        // This hook runs on the serialized reader; buffering must not wait for
        // the start ACK that only this reader can deliver.
        const deferPendingStartNotification = Effect.fnUntraced(function* (
          producer: CodexRuntimeProducer,
          method: string,
          payload: unknown,
          replay: Effect.Effect<void, CodexErrors.CodexAppServerError>,
        ): Effect.fn.Return<void, CodexErrors.CodexAppServerError> {
          lateStarts.observeTurnActivity(producer.generation, payload, method);
          if (producer.active && producer === currentProducer && method === "turn/started") {
            const started = payload as CodexSchema.V2TurnStartedNotification;
            lateStarts.recordNativeStart(
              { runtimeGeneration: producer.generation, nativeThreadId: started.threadId },
              started.turn.id,
            );
          }
          if (
            producer.active &&
            producer === currentProducer &&
            (method === "item/started" || method === "item/completed")
          ) {
            const notification = payload as
              | CodexSchema.V2ItemStartedNotification
              | CodexSchema.V2ItemCompletedNotification;
            if (notification.item.type === "userMessage") {
              lateStarts.observeUserInput(
                { runtimeGeneration: producer.generation, nativeThreadId: notification.threadId },
                notification.turnId,
              );
              const stoppedTurn = findQueuedRootStopTurn(
                producer,
                notification.threadId,
                notification.turnId,
              );
              if (stoppedTurn !== undefined)
                yield* confirmQueuedInlineDelivery(stoppedTurn, producer, notification.threadId);
            }
          }
          const observedTerminal =
            method === "turn/completed" &&
            (yield* observeNativeTerminal(
              producer,
              payload as CodexSchema.V2TurnCompletedNotification,
            ));
          const captured = pendingStartNotifications.capture(
            producer.generation,
            method === "hook/completed" ? "item/completed" : method,
            payload,
            replay,
            observedTerminal,
          );
          if (captured === undefined) return yield* replay;
          if (captured.status === "overflow") {
            yield* Effect.logWarning("Codex pending-start notification buffer exceeded its limit.");
            const request = capacityByThread.get(captured.dispatch.nativeThreadId);
            if (request?.lateStartDispatch !== captured.dispatch) return;
            yield* finishUnknownCapacityStart(request);
            if (request.pendingStartCancelled !== undefined)
              yield* Deferred.succeed(request.pendingStartCancelled, undefined);
          }
        });

        const turnWaiters = yield* Ref.make(new Map<string, Deferred.Deferred<void, never>>());
        // Outlasts the caller's timeout, which keeps the turn open. A failure would end it here while
        // Codex still runs it.
        const requestTurnInterrupt = (params: CodexSchema.V2TurnInterruptParams) =>
          client.request("turn/interrupt", params).pipe(
            Effect.retry({
              while: isCodexOverloadedError,
              schedule: Schedule.spaced("1 second"),
              times: 30,
            }),
          );
        const subagentThreads = yield* Ref.make(new Map<string, CodexSubagentThreadContext>());
        const subagentSelections = new Map<string, Omit<ModelSelection, "instanceId">>();
        const pendingSubagentTurns = yield* Ref.make(
          new Map<string, ReadonlyArray<PendingCodexSubagentTurnStarted>>(),
        );
        // Children messaged on a session that did not start them; most never run another turn.
        const messagedSubagents = new Map<
          string,
          { readonly context: ActiveCodexTurnContext; readonly item: CodexSubAgentActivityItem }
        >();
        const nextProviderTurnOrdinals = yield* Ref.make(new Map<string, number>());
        const providerRetries = yield* Ref.make(
          new Map<ProviderTurnId, ActiveCodexProviderRetry>(),
        );
        const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());
        const pendingRuntimeRequests = yield* Ref.make(
          new Map<string, PendingCodexRuntimeRequest>(),
        );
        // Codex keeps a loaded thread's config overrides across an in-place thread/resume, and
        // fails every turn once one names a stdio MCP server the config no longer defines.
        // Upstream also records async compaction, which only a fresh load can change.
        const pinnedMcpServers = new WeakMap<
          CodexRuntimeProducer,
          Map<
            string,
            {
              servers: ReadonlySet<string>;
              backgroundCompaction: boolean;
              hasT3Mcp: boolean;
              toolsFingerprint: string;
              loadId: string;
            }
          >
        >();
        // Codex answers thread/archive for an archived thread with "no rollout found".
        const archivedThreads = new Set<string>();
        // Codex allocates the native ID after start/fork, too late to put it in the environment.
        let loadSequence = 0;
        const withListenerOwner = (
          params: ReturnType<typeof codexThreadRuntimeParams>,
          loadId: string,
        ) => ({
          ...params,
          config: {
            ...params.config,
            [`shell_environment_policy.set.${LISTENER_OWNER_ENV}`]: listenerOwner(
              input.providerSessionId,
              loadId,
            ),
          },
        });
        const pinMcpServers = (
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
          names: CodexMcpServerNames,
          backgroundCompaction = false,
          mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
          loadId: string,
        ) => {
          beginMcpStartupLoad(nativeThreadId);
          const pinned = pinnedMcpServers.get(producer) ?? new Map();
          const previous = pinned.get(nativeThreadId);
          pinned.set(nativeThreadId, {
            servers: new Set([...(previous?.servers ?? []), ...names.all]),
            // An in-place resume cannot change async compaction.
            backgroundCompaction: previous?.backgroundCompaction ?? backgroundCompaction,
            hasT3Mcp: previous?.hasT3Mcp ?? mcpSession !== undefined,
            toolsFingerprint: previous?.toolsFingerprint ?? mcpSession?.tools?.fingerprint ?? "",
            // An in-place resume keeps the environment its shells already have.
            loadId: previous?.loadId ?? loadId,
          });
          pinnedMcpServers.set(producer, pinned);
        };
        /** Codex acceptForSession covers only the exact command or patch, not future commands. */
        const sessionApprovals = new Map<
          string,
          { readonly runtimeMode: RuntimeMode; readonly kinds: Set<ProviderRequestKind> }
        >();
        // `codex resume` and the Codex app list the native name. A failed rename, including on a
        // Codex without thread/name/set, is forgotten so the next turn sends it again.
        const appliedThreadNames = new Map<string, string>();
        // thread/name/set waits for every in-flight thread/resume on the app-server, and Codex
        // queues the thread's later requests, like turn/start, behind it. It cannot be cancelled,
        // so a rename waits here until the last resume ends; the latest name per thread wins.
        let nativeResumesInFlight = 0;
        const deferredThreadNames = new Map<string, string>();
        const applyThreadName = Effect.fn("CodexAdapter.applyThreadName")(function* (
          threadId: string,
          name: string,
        ) {
          deferredThreadNames.delete(threadId);
          if (appliedThreadNames.get(threadId) === name) return;
          if (nativeResumesInFlight > 0) {
            appliedThreadNames.delete(threadId);
            deferredThreadNames.set(threadId, name);
            return;
          }
          const renamed = yield* client
            .request("thread/name/set", { threadId, name })
            .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
          if (renamed) appliedThreadNames.set(threadId, name);
          else appliedThreadNames.delete(threadId);
        });
        /** Bind answers to the request's approval set so mode changes invalidate late answers. */
        const endSessionApprovalsOnModeChange = (context: ActiveCodexTurnContext) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (
            nativeThreadId != null &&
            sessionApprovals.get(nativeThreadId)?.runtimeMode !==
              context.input.runtimePolicy.runtimeMode
          ) {
            sessionApprovals.delete(nativeThreadId);
          }
        };
        const sessionAllowance = (
          nativeThreadId: string,
          context: ActiveCodexTurnContext,
        ): Set<ProviderRequestKind> => {
          const runtimeMode = context.input.runtimePolicy.runtimeMode;
          const allowed = sessionApprovals.get(nativeThreadId);
          if (allowed?.runtimeMode === runtimeMode) return allowed.kinds;
          if (allowed !== undefined) return new Set();
          const kinds = new Set<ProviderRequestKind>();
          sessionApprovals.set(nativeThreadId, { runtimeMode, kinds });
          return kinds;
        };
        /** Retain settled contexts while background commands run so late item events still project. */
        const settledTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
        const runningCommandItemsByTurn = yield* Ref.make(
          new Map<string, Map<string, TrackedRunningCommandItem>>(),
        );
        const runningDynamicToolsByTurn = yield* Ref.make(
          new Map<string, Map<string, CodexDynamicToolItem>>(),
        );
        const interruptingNativeTurns = yield* Ref.make(new Set<string>());
        // Running commands the user is stopping outside a turn interrupt; their exit wakes nobody.
        const userStoppedCommandItemIds = yield* Ref.make(new Set<string>());
        if (adapterOptions.watchCommandStops !== undefined) {
          yield* adapterOptions.watchCommandStops({
            variable: CODEX_COMMAND_ITEM_ENV,
            onStop: Effect.fn("CodexAdapter.onCommandStop")(function* (itemId) {
              const running = yield* Ref.get(runningCommandItemsByTurn);
              if (![...running.values()].some((items) => items.has(itemId))) return;
              yield* Ref.update(userStoppedCommandItemIds, (current) =>
                new Set(current).add(itemId),
              );
            }),
            onStopAbandoned: (itemId) =>
              Ref.update(userStoppedCommandItemIds, (current) => {
                const updated = new Set(current);
                updated.delete(itemId);
                return updated;
              }),
          });
        }
        // Commands settled as cancelled, by turn, while their item/completed may still arrive.
        const unknownOutcomeCommandItemsByTurn = yield* Ref.make(new Map<string, Set<string>>());
        const terminalizedNonCompletedNativeTurns = yield* Ref.make(new Set<string>());
        // Keep the stream open until descendants settle to avoid stranding child projections.
        const deferredRootTerminals = yield* Ref.make(new Map<string, DeferredCodexRootTerminal>());
        const offeredContinuationItemsByTurn = yield* Ref.make(new Map<string, Set<string>>());
        const imageTurns = new Map<
          string,
          {
            readonly running: Map<
              string,
              {
                readonly revisedPrompt: string | null;
                readonly transparentBackground: boolean | null;
              }
            >;
            readonly saved: Map<string, string>;
            pending: boolean;
            answer?: { readonly id: string; readonly text: string; readonly interrupted?: boolean };
          }
        >();
        const imageTurn = (nativeTurnId: string) => {
          let state = imageTurns.get(nativeTurnId);
          if (state === undefined) {
            state = { running: new Map(), saved: new Map(), pending: false };
            imageTurns.set(nativeTurnId, state);
          }
          return state;
        };
        // Serialize native completion and interrupt timeout so only one publishes terminal events.
        const turnTerminalizationPermit = yield* Semaphore.make(1);
        const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
        const rootProviderThreads = new Map<string, OrchestrationV2ProviderThread>();
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            for (const thread of rootProviderThreads.values()) threadCwds.delete(thread.id);
            for (const load of mcpStartupLoads.values()) load.ended = true;
          }),
        );
        const goalHolds = new Map<string, CodexGoalHold>();
        const continuedRuns = new Map<ProviderTurnId, Array<ActiveCodexTurnContext>>();
        const capacityContinuations = new Map<
          string,
          { readonly context: ActiveCodexTurnContext; readonly retry: ActiveCodexProviderRetry }
        >();
        // Jones: a capacity retry carried onto the continuation turn Codex acknowledged. Its sleep
        // is over, so it keeps the retry item open but no longer owns the turn's silence deadline.
        const resumedCapacityRetries = new WeakSet<ActiveCodexProviderRetry>();
        const holdsRetryDeadline = (
          retries: ReadonlyMap<ProviderTurnId, ActiveCodexProviderRetry>,
          providerTurnId: ProviderTurnId,
        ) => {
          const retry = retries.get(providerTurnId);
          return retry !== undefined && !resumedCapacityRetries.has(retry);
        };
        // Jones: a scheduled capacity retry that Codex may still pre-empt with its own goal successor.
        const sleepingCapacityRetries = new Map<
          string,
          {
            readonly terminal: Parameters<typeof finalizeCodexTurn>[0];
            readonly retry: ActiveCodexProviderRetry;
          }
        >();
        // Jones: an unacknowledged start or a scheduled capacity retry keeps its thread busy.
        const capacityWorkPending = (request: CapacityRequest) => {
          if (request.state.phase === "awaiting_start")
            return request.input.nativeCreationGuard === undefined;
          const sleeping = sleepingCapacityRetries.get(request.state.binding.nativeThreadId);
          return (
            sleeping !== undefined && capacityByTurn.get(sleeping.terminal.nativeTurnId) === request
          );
        };
        // Removing the entry unschedules the retry: only a still-scheduled retry may claim its turn.
        const withdrawSleepingCapacityRetry = (request: CapacityRequest) => {
          const nativeThreadId = request.state.binding.nativeThreadId;
          const sleeping = sleepingCapacityRetries.get(nativeThreadId);
          if (
            sleeping === undefined ||
            capacityByTurn.get(sleeping.terminal.nativeTurnId) !== request
          )
            return undefined;
          sleepingCapacityRetries.delete(nativeThreadId);
          return sleeping;
        };
        const goalActivations = new Map<
          string,
          {
            readonly input: ProviderAdapterTurnInput;
            stopped: boolean;
            wakeObjective: string | undefined;
          }
        >();
        // Retained Stops can hold native Goal work only for their captured attempt.
        const goalStops = new Map<string, Set<() => boolean>>();
        const holdGoalStop = (nativeThreadId: string, ownsStop?: () => boolean) => {
          const stops = goalStops.get(nativeThreadId) ?? new Set();
          const isCurrent = () => ownsStop?.() !== false;
          stops.add(isCurrent);
          goalStops.set(nativeThreadId, stops);
          return () => {
            stops.delete(isCurrent);
            if (stops.size === 0) goalStops.delete(nativeThreadId);
          };
        };
        const hasGoalStop = (nativeThreadId: string) =>
          goalStops
            .get(nativeThreadId)
            ?.values()
            .some((isCurrent) => isCurrent()) ?? false;
        // Goals paused because a delegated task will wake the thread; the next ordinary turn resumes them.
        const goalsPausedForWake = new Set<string>();
        // Threads loaded to continue a run a server restart cut off, until that run's turn starts.
        // Codex continues an active goal on load in a turn no run owns. T3 stops that turn and keeps
        // the goal active for the run's turn. Until Codex accepts the load, another writer can own
        // the thread, so a load that ends before then pauses the goal once such a turn shows up.
        const restartLoads = new Map<
          string,
          {
            readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"];
            loaded: boolean;
            ended?: true;
          }
        >();
        // The turn no run owns on each thread, until Codex reports its end. Codex adds a turn start
        // to a turn that still runs, and it answers an interrupt before that turn ends.
        const orphanTurns = new Map<
          string,
          { readonly nativeTurnId: string; readonly ended: Deferred.Deferred<void> }
        >();
        const endOrphanTurn = (nativeThreadId: string, nativeTurnId?: string) =>
          Effect.suspend(() => {
            const orphan = orphanTurns.get(nativeThreadId);
            if (orphan === undefined) return Effect.void;
            if (nativeTurnId !== undefined && orphan.nativeTurnId !== nativeTurnId) {
              return Effect.void;
            }
            orphanTurns.delete(nativeThreadId);
            return Effect.asVoid(Deferred.succeed(orphan.ended, undefined));
          });
        const limitedGoals = CodexGoalRestart.makeLimitedGoals();
        const recordNativeGoal = (
          nativeThreadId: string,
          goal: OrchestrationV2ProviderGoal | null,
          previous = rootProviderThreads.get(nativeThreadId)?.goal,
        ) => {
          const activation = goalActivations.get(nativeThreadId);
          if (
            activation !== undefined &&
            (goal === null ||
              goal.objective !== activation.wakeObjective ||
              goal.status === "active" ||
              goal.status === "complete")
          ) {
            activation.wakeObjective = undefined;
          }
          if (goal?.status !== "paused") {
            goalsPausedForWake.delete(nativeThreadId);
          } else if (
            !goalsByNativeThread.has(nativeThreadId) &&
            previous?.status === "paused" &&
            previous.resumeOnWake === true &&
            previous.objective === goal.objective
          ) {
            goalsPausedForWake.add(nativeThreadId);
          }
          limitedGoals.observe(nativeThreadId, goalsByNativeThread.get(nativeThreadId), goal);
          goalsByNativeThread.set(nativeThreadId, goal);
        };
        const latestRunTurnId = (providerTurnId: ProviderTurnId) =>
          continuedRuns.get(providerTurnId)?.at(-1)?.providerTurnId ?? providerTurnId;
        const isContinuedRunDescendant = (
          candidate: ActiveCodexTurnContext,
          context: ActiveCodexTurnContext,
        ) =>
          (continuedRuns.get(context.providerTurnId) ?? [context]).some((ancestor) =>
            isDescendantCodexTurn(candidate, ancestor),
          );

        const continuityByThread = new Map<
          string,
          {
            readonly producer: CodexRuntimeProducer;
            readonly input: ProviderAdapterTurnInput;
            readonly recovery: ReturnType<typeof makeCodexRecovery>;
          }
        >();
        const bindContinuity = Effect.fn("CodexAdapter.bindContinuity")(function* (
          turnInput: ProviderAdapterTurnInput,
          producer: CodexRuntimeProducer,
        ) {
          if (turnInput.goalContinuityContext === undefined) return;
          if (Option.isNone(continuityEnvironment))
            return yield* new GoalContinuityError({ reason: "unavailable" });
          const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
          const existing = continuityByThread.get(nativeThreadId);
          if (
            existing?.producer === producer &&
            existing.input.runId === turnInput.runId &&
            existing.input.attemptId === turnInput.attemptId &&
            existing.input.goalContinuityContext === turnInput.goalContinuityContext
          )
            return existing.recovery;
          const binding = runtimeBinding(turnInput.providerThread, producer.generation);
          if (binding === undefined || binding.threadId !== turnInput.threadId)
            return yield* new GoalContinuityError({ reason: "binding_mismatch" });
          const revalidate = producer.eventProducer.origin.revalidateCurrent.pipe(
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            Effect.mapError(() => new GoalContinuityError({ reason: "binding_mismatch" })),
            Effect.andThen(
              Effect.suspend(() =>
                producer.active &&
                producer === currentProducer &&
                !capacityScopeClosed &&
                producer.bindings.get(nativeThreadId)?.id === binding.providerThreadId &&
                producer.bindings.get(nativeThreadId)?.providerSessionId ===
                  binding.providerSessionId &&
                producer.bindings.get(nativeThreadId)?.nativeThreadRef?.nativeId ===
                  nativeThreadId &&
                binding.providerInstanceId === adapterOptions.instanceId &&
                binding.providerSessionId === input.providerSessionId &&
                binding.driver === CODEX_PROVIDER
                  ? Effect.void
                  : Effect.fail(new GoalContinuityError({ reason: "binding_mismatch" })),
              ),
            ),
          );
          const recovery = makeCodexRecovery({
            context: turnInput.goalContinuityContext,
            boundary: {
              witness: {
                ...binding,
                environmentId: yield* continuityEnvironment.value.getEnvironmentId,
                runId: turnInput.runId,
                attemptId: turnInput.attemptId,
              },
              producer: {
                producerId: producer.continuityProducerId,
                driver: CODEX_PROVIDER,
                providerInstanceId: adapterOptions.instanceId,
                providerSessionId: input.providerSessionId,
                runtimeGeneration: producer.generation,
              },
              producerOrigin: producer.eventProducer.origin,
              point: { type: "turn_start" },
            },
            scope: producer.scope,
            revalidate,
            inject: Effect.fn("CodexAdapter.inject")(function* (text, permit) {
              const notSent = {
                outcome: "not_sent",
                proof: {
                  type: "dispatch_precluded",
                  revocationRef: permit.dispatchAttemptId,
                },
              } as const;
              const admission = yield* revalidate.pipe(
                Effect.andThen(
                  requireRoutedCodexUsage(
                    producer.client,
                    turnInput.runtimePolicy,
                    codexProducerEnvironment(producer),
                  ),
                ),
                Effect.andThen(turnInput.revalidateStartAdmission ?? Effect.void),
                Effect.andThen(
                  requestAdmission(
                    "thread/inject_items",
                    { threadId: binding.nativeThreadId },
                    producer,
                  ),
                ),
                Effect.andThen(revalidate),
                Effect.exit,
              );
              // The consumed executor returns before calling the client. Its
              // original attempt ID identifies this proof of precluded dispatch.
              if (admission._tag === "Failure") return notSent;
              let enqueued = false;
              return yield* withRequestAdmission(
                producer.client.request("thread/inject_items", {
                  threadId: nativeThreadId,
                  items: [
                    { type: "message", role: "user", content: [{ type: "input_text", text }] },
                  ],
                }),
                {
                  canEnqueue: () =>
                    ownsNativeBinding(producer, nativeThreadId, binding.providerThreadId) &&
                    !lateStarts.blocksStart(binding) &&
                    (!handoffCompaction.blocked ||
                      (!nativeStartUnknown &&
                        !lateStarts.blocked &&
                        handoffCompaction.canRestore({
                          ...binding,
                          runId: turnInput.runId,
                          attemptId: turnInput.attemptId,
                        }))),
                  onEnqueued: () => {
                    enqueued = true;
                  },
                },
              ).pipe(
                Effect.as({ outcome: "acknowledged" as const }),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    // Method-not-found proves the issued operation was rejected.
                    if (error._tag === "CodexAppServerRequestError" && error.code === -32601)
                      return {
                        outcome: "not_sent" as const,
                        proof: {
                          type: "protocol_no_effect" as const,
                          rpcRequestId: permit.rpcRequestId,
                          responseRef: `codex:method_not_found:${permit.rpcRequestId}`,
                        },
                      };
                    if (!enqueued) return notSent;
                    return yield* error;
                  }),
                ),
              );
            }),
            stop: Effect.fn("CodexAdapter.stopContinuity")(
              function* (nativeTurnId: string | undefined) {
                yield* revalidate;
                yield* emitInterruptWarning(
                  (yield* Ref.get(activeTurns)).get(nativeTurnId ?? "") ??
                    goalHolds.get(nativeThreadId)?.context,
                  "jones_goal_continuity_hold",
                  "Goal continuity requires recovery",
                  "Jones goal continuity is held. A bound pause and interrupt were requested; an unknown stop does not prove the native source is quiescent.",
                );
                yield* pauseActiveGoal(turnInput.providerThread, producer);
                if (nativeTurnId === undefined) return;
                yield* revalidate;
                yield* requestAdmission("turn/interrupt", undefined);
                yield* revalidate;
                yield* producer.client
                  .request("turn/interrupt", {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                  })
                  .pipe(Effect.timeout("1 second"));
              },
              Effect.catch(() => Effect.logWarning("Jones continuity bound stop is unconfirmed.")),
            ),
          });
          continuityByThread.set(nativeThreadId, { producer, input: turnInput, recovery });
          return recovery;
        });

        const continuityTransition = Effect.fn("CodexAdapter.continuityTransition")(
          function* (
            producer: CodexRuntimeProducer,
            nativeThreadId: string,
            nativeTurnId: string,
            itemId: string,
            type: "started" | "completed",
            automatic: boolean,
          ) {
            const captured = continuityByThread.get(nativeThreadId);
            if (captured?.producer !== producer) return;
            const maintenance = { runtimeGeneration: producer.generation, nativeThreadId };
            if (!handoffCompaction.ownsItem(maintenance, nativeTurnId, itemId)) {
              const context =
                (yield* Ref.get(activeTurns)).get(nativeTurnId) ??
                (yield* Ref.get(settledTurns)).get(nativeTurnId) ??
                goalHolds.get(nativeThreadId)?.context;
              if (
                context?.nativeTurnId !== nativeTurnId ||
                context.input.runId !== captured.input.runId ||
                context.input.attemptId !== captured.input.attemptId
              )
                return yield* new GoalContinuityError({ reason: "binding_mismatch" });
            }
            yield* captured.recovery.transition(
              { type: "compaction", nativeTurnId, itemId },
              type,
              automatic,
            );
          },
          (effect) =>
            effect.pipe(
              Effect.catch(() =>
                Effect.logWarning("Jones continuity compaction transition is held."),
              ),
            ),
        );

        const pendingPublications = new Map<
          string,
          {
            readonly producer: CodexRuntimeProducer;
            readonly providerThreadId: ProviderThreadId;
            readonly providerSessionId: OrchestrationV2ProviderSession["id"];
            readonly runtimeGeneration: string;
            readonly nativeThreadId: string;
            readonly complete: Effect.Effect<
              OrchestrationV2ProviderThread,
              ProviderAdapter.ProviderAdapterError
            >;
          }
        >();
        const recoverPublication = (threadId: ThreadId, nativeId?: string) =>
          Effect.suspend(() => {
            const pending = pendingPublications.get(threadId);
            if (pending === undefined) return Effect.succeed(null);
            if (
              pending.producer !== currentProducer ||
              !pending.producer.active ||
              (nativeId !== undefined && nativeId !== pending.nativeThreadId)
            )
              return toProtocolError(
                "The retained Codex publication belongs to another native target or generation.",
              );
            return pending.complete;
          });
        const bindRuntimeThread = Effect.fn("CodexAdapter.bindRuntimeThread")(function* (
          producer: CodexRuntimeProducer,
          thread: OrchestrationV2ProviderThread,
          selection: ModelSelection,
          reported: ReturnType<typeof unobservedRuntimeIdentity>,
        ) {
          if (!producer.active || producer !== currentProducer)
            return yield* toProtocolError(
              "The Codex issuer was replaced before its native thread could bind.",
            );
          const nativeId = yield* getNativeThreadId(thread);
          const threadId = thread.appThreadId ?? input.threadId;
          const recovered = yield* recoverPublication(threadId, nativeId);
          if (recovered !== null) return recovered;
          const previous = producer.bindings.get(nativeId);
          const observed = producer.observability.open(
            nativeId,
            reported,
            previous !== undefined && !producer.unloadedThreads.has(nativeId),
            previous?.runtimeIdentity?.requested.model !== selection.model,
          );
          const requested = requestedRuntimeIdentity(selection, CODEX_PROVIDER);
          const hold = yield* startup.retainValidated(
            admissionTarget(threadId, nativeId, producer),
          );
          const publicationInput = {
            providerThread: thread,
            runtimeGeneration: producer.generation,
            producerOrigin: producer.eventProducer.origin,
            physicalProcess: producer.physicalProcess,
            requested,
            observed,
          };
          const expectedBinding = runtimeBinding(thread, producer.generation);
          if (expectedBinding === undefined)
            return yield* toProtocolError(
              "The retained Codex publication has no exact runtime binding.",
            );
          const preparePublication = input.runtimeLifecycle?.prepareBindingPublication;
          let prepared: ProviderAdapter.CapturedRuntimeBindingPublication | undefined;
          let legacyAttempted = false;
          const publish = Effect.gen(function* () {
            if (preparePublication !== undefined) {
              const captured =
                prepared ??
                (yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const candidate = yield* restore(preparePublication(publicationInput));
                    prepared = candidate;
                    return candidate;
                  }),
                ));
              if (
                (Object.keys(expectedBinding) as Array<keyof typeof expectedBinding>).some(
                  (key) => expectedBinding[key] !== captured.binding[key],
                )
              )
                return yield* toProtocolError(
                  "The retained Codex publication returned another runtime binding.",
                );
              return yield* captured.complete;
            }
            if (legacyAttempted)
              return yield* toProtocolError("The legacy Codex binding attempt cannot be replayed.");
            legacyAttempted = true;
            return yield* (
              input.runtimeLifecycle?.bind(publicationInput) ??
              Effect.succeed({
                ...thread,
                runtimeIdentity: {
                  runtimeGeneration: producer.generation,
                  evidenceRevision: (thread.runtimeIdentity?.evidenceRevision ?? 0) + 1,
                  requested,
                  observed,
                },
              })
            );
          });
          const pending = {
            producer,
            providerThreadId: thread.id,
            providerSessionId: input.providerSessionId,
            runtimeGeneration: producer.generation,
            nativeThreadId: nativeId,
            complete: Effect.suspend(() => {
              if (!producer.active || producer !== currentProducer)
                return toProtocolError(
                  "The Codex native binding changed before local publication.",
                );
              return publish.pipe(
                Effect.provideService(ControlAdmission.CurrentStartupPublication, hold),
                Effect.flatMap((bound) =>
                  Effect.gen(function* () {
                    if (
                      !producer.active ||
                      producer !== currentProducer ||
                      bound.nativeThreadRef?.nativeId !== nativeId ||
                      bound.appThreadId !== threadId
                    )
                      return yield* toProtocolError(
                        "The Codex native binding changed during publication.",
                      );
                    const binding = runtimeBinding(bound, producer.generation);
                    if (
                      binding === undefined ||
                      bound.runtimeIdentity?.runtimeGeneration !== producer.generation ||
                      (Object.keys(expectedBinding) as Array<keyof typeof expectedBinding>).some(
                        (key) => expectedBinding[key] !== binding[key],
                      )
                    )
                      return yield* toProtocolError(
                        "Codex publication returned another runtime binding.",
                      );
                    if (Option.isSome(runtimeUseLifetime))
                      yield* runtimeUseLifetime.value
                        .observeBinding(binding)
                        .pipe(
                          Effect.mapError((cause) =>
                            toProtocolError(
                              "The original workspace use could not bind its native writer.",
                              cause,
                            ),
                          ),
                        );
                    producer.bindings.set(nativeId, bound);
                    producer.unloadedThreads.delete(nativeId);
                    const reroutes = producer.pendingReroutes.get(nativeId) ?? [];
                    if (input.runtimeLifecycle === undefined)
                      yield* Queue.offer(
                        events,
                        ProviderEventOrigin.stampProviderEvent(
                          {
                            type: "runtime_identity.observed",
                            driver: CODEX_PROVIDER,
                            binding,
                            requested,
                            observed,
                          },
                          { producer: producer.eventProducer.origin },
                        ),
                      );
                    const latest = producer.observability.withSettings(nativeId, observed);
                    if (latest.threadSettings !== observed.threadSettings)
                      yield* Queue.offer(
                        events,
                        ProviderEventOrigin.stampProviderEvent(
                          {
                            type: "runtime_identity.observed",
                            driver: CODEX_PROVIDER,
                            binding,
                            requested,
                            observed: latest,
                          },
                          { producer: producer.eventProducer.origin },
                        ),
                      );
                    for (const model of reroutes)
                      yield* Queue.offer(
                        events,
                        ProviderEventOrigin.stampProviderEvent(
                          {
                            type: "runtime_identity.observed",
                            driver: CODEX_PROVIDER,
                            binding,
                            requested,
                            observed: {
                              ...latest,
                              model: {
                                status: "observed",
                                value: model,
                                sourceEvent: "model/rerouted",
                              },
                            },
                          },
                          { producer: producer.eventProducer.origin },
                        ),
                      );
                    producer.pendingReroutes.delete(nativeId);
                    yield* Effect.uninterruptible(
                      startup
                        .published(hold, binding)
                        .pipe(
                          Effect.andThen(Effect.sync(() => pendingPublications.delete(threadId))),
                        ),
                    );
                    return bound;
                  }),
                ),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeBindingError({
                    driver: CODEX_PROVIDER,
                    detail:
                      "The native thread opened but its local runtime publication is unconfirmed; do not replay it.",
                    cause,
                  }),
              ),
            ),
          };
          // Preparation can fail before returning a handle; retain the original local candidate first.
          pendingPublications.set(threadId, pending);
          return yield* pending.complete;
        });
        const pendingForkBindings = new Map<
          string,
          {
            readonly producer: CodexRuntimeProducer;
            readonly targetThreadId: ThreadId;
            readonly durableTargetId: ProviderThreadId | undefined;
            readonly selection: ModelSelection;
            readonly observed: ReturnType<typeof codexObservedRuntimeIdentity>;
          }
        >();
        const canEmitFor = Effect.fnUntraced(function* (producer: CodexRuntimeProducer) {
          return (
            producer.eventProducer.accepting &&
            (producer.active || (yield* CodexTerminatingProducer) === producer) &&
            producer === currentProducer
          );
        });
        const emitProviderEvent = Effect.fn("CodexAdapter.emitProviderEvent")(
          (event: ProviderAdapterEvent, capturedTurn?: SteerOrigin) =>
            Effect.gen(function* () {
              yield* Effect.annotateCurrentSpan(routineSpan);
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              if (!(yield* canEmitFor(producer))) return;
              if (event.type === "runtime_identity.observed") {
                const thread = producer.bindings.get(event.binding.nativeThreadId);
                if (
                  thread?.id === event.binding.providerThreadId &&
                  thread.runtimeIdentity?.runtimeGeneration === event.binding.runtimeGeneration
                ) {
                  producer.bindings.set(event.binding.nativeThreadId, {
                    ...thread,
                    runtimeIdentity: { ...thread.runtimeIdentity, observed: event.observed },
                  });
                }
              }
              let queuedEvent = event;
              if (
                event.type === "provider_thread.updated" ||
                event.type === "provider_turn.updated" ||
                event.type === "turn.terminal"
              ) {
                const providerThreadId =
                  event.type === "provider_thread.updated"
                    ? event.providerThread.id
                    : event.type === "provider_turn.updated"
                      ? event.providerTurn.providerThreadId
                      : event.providerThreadId;
                const thread = [...producer.bindings.values()].find(
                  (bound) => bound.id === providerThreadId,
                );
                if (thread !== undefined) {
                  const binding = runtimeBinding(thread, producer.generation);
                  if (binding !== undefined) {
                    queuedEvent = {
                      ...event,
                      runtimeEvidence: {
                        ...binding,
                        evidenceRevision: thread.runtimeIdentity?.evidenceRevision,
                      },
                    };
                  }
                }
              }
              const providerTurnId =
                event.type === "turn.terminal"
                  ? event.providerTurnId
                  : event.type === "provider_turn.updated"
                    ? event.providerTurn.id
                    : event.type === "turn_item.updated"
                      ? event.turnItem.providerTurnId
                      : undefined;
              const eventRunId =
                event.type === "message.updated"
                  ? event.message.runId
                  : event.type === "node.updated"
                    ? event.node.runId
                    : undefined;
              const turnContext =
                capturedTurn ??
                [...(yield* Ref.get(activeTurns)).values()].find(
                  (candidate) =>
                    candidate.subagent === null &&
                    ((providerTurnId != null && candidate.providerTurnId === providerTurnId) ||
                      (eventRunId != null && candidate.input.runId === eventRunId)),
                );
              const turnBinding =
                turnContext === undefined
                  ? undefined
                  : runtimeBinding(turnContext.providerThread, producer.generation);
              ProviderEventOrigin.stampProviderEvent(queuedEvent, {
                producer: producer.eventProducer.origin,
                ...(turnContext === undefined || turnBinding === undefined
                  ? {}
                  : {
                      turn: {
                        binding: turnBinding,
                        runId: turnContext.input.runId,
                        attemptId: turnContext.input.attemptId,
                        providerTurnId: turnContext.providerTurnId,
                      },
                    }),
              });
              yield* Queue.offer(events, queuedEvent);
            }).pipe(Effect.asVoid),
        );

        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        // Labs flag, read live; Codex applies it when a thread loads.
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        // Best effort: older Codex lacks thread/sample, and a sample fails once the user sends again.
        // Delegated threads share this session but have no one typing, so they never sample.
        const samplePromptSuggestion = Effect.fn("CodexAdapter.samplePromptSuggestion")(
          function* (
            context: ActiveCodexTurnContext,
            nativeThreadId: string,
            nativeTurnId: string,
          ) {
            const source = promptSuggestionSource(context.input, context.lastRecordedSteer);
            if (!canSuggestPrompt(source) || !(yield* promptSuggestionsEnabled)) {
              return;
            }
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            yield* requireRoutedCodexUsage(
              producer.client,
              context.input.runtimePolicy,
              codexProducerEnvironment(producer),
            );
            if (producer !== currentProducer || !producer.active) return;
            const response = yield* producer.client.raw.request("thread/sample", {
              threadId: nativeThreadId,
              expectedTurnId: nativeTurnId,
              turnTrigger: "automation",
              prompt: PROMPT_SUGGESTION_INSTRUCTION,
              effort: "low",
            });
            yield* adapterOptions.sampleUsage
              .record({
                instanceId: adapterOptions.instanceId,
                nativeThreadId,
                nativeTurnId,
                model: context.input.modelSelection.model,
                serviceTier:
                  context.appliedServiceTier ??
                  getCodexServiceTierOptionValue(context.input.modelSelection),
                response,
              })
              .pipe(
                Effect.catchTags({
                  CodexSampleUsageWriteError: (error) =>
                    Effect.logWarning("orchestration-v2.codex-sample-usage-write-failed", {
                      error,
                    }),
                }),
              );
            const suggestion = offerablePromptSuggestion(
              source,
              (yield* decodeCodexThreadSampleResponse(response)).text ?? "",
            );
            if (suggestion === null) return;
            yield* emitProviderEvent({
              type: "prompt_suggestion.updated",
              driver: CODEX_PROVIDER,
              threadId: context.projectionThreadId,
              runId: context.input.runId,
              text: suggestion,
            });
          },
          Effect.catchCause((cause) =>
            Effect.logDebug("orchestration-v2.codex-prompt-suggestion-failed", { cause }),
          ),
        );

        // An app-server is shared across threads, so a startup phase names its owner.
        const appThreadByNativeThread = new Map<string, ThreadId>();
        const startingMcpServers = new Map<string, Set<string>>();
        const resumingThreads = new Map<symbol, ThreadId>();
        let reportedStartupPhase:
          | { readonly phase: string; readonly threadId: ThreadId }
          | undefined;
        const currentStartupPhase = () => {
          const resuming = [...resumingThreads.values()].at(-1);
          if (resuming !== undefined) return { phase: "resume", threadId: resuming };
          for (const nativeThreadId of [...startingMcpServers.keys()].reverse()) {
            const threadId =
              currentProducer.bindings.get(nativeThreadId)?.appThreadId ??
              appThreadByNativeThread.get(nativeThreadId);
            if (threadId != null) return { phase: "mcp", threadId };
          }
          return undefined;
        };
        const withStartupPhase = (record: OrchestrationV2ProviderSession) =>
          reportedStartupPhase === undefined
            ? record
            : {
                ...record,
                startupPhase: reportedStartupPhase.phase,
                startupPhaseThreadId: reportedStartupPhase.threadId,
              };
        const reportStartupPhase = Effect.fn("CodexAdapter.reportStartupPhase")(function* () {
          const producer = (yield* CodexProducerContext) ?? currentProducer;
          if (!producer.active || producer !== currentProducer) return;
          const next = currentStartupPhase();
          if (
            next?.phase === reportedStartupPhase?.phase &&
            next?.threadId === reportedStartupPhase?.threadId
          )
            return;
          reportedStartupPhase = next;
          yield* emitProviderEvent({
            type: "provider_session.updated",
            driver: CODEX_PROVIDER,
            providerSession: withStartupPhase({ ...session, updatedAt: yield* DateTime.now }),
          });
        });
        const reportingResume = <A, E, R>(threadId: ThreadId, resume: Effect.Effect<A, E, R>) =>
          Effect.suspend(() => {
            const operation = Symbol();
            resumingThreads.set(operation, threadId);
            return reportStartupPhase().pipe(
              Effect.andThen(resume),
              Effect.ensuring(
                Effect.suspend(() => {
                  resumingThreads.delete(operation);
                  return reportStartupPhase();
                }),
              ),
            );
          });

        const emitImageWorkState =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveCodexTurnContext, pending: boolean) {
            const state = imageTurns.get(context.nativeTurnId);
            if (state === undefined || state.pending === pending) return;
            state.pending = pending;
            yield* emitProviderEvent({
              type: "background_work.updated",
              driver: CODEX_PROVIDER,
              providerTurnId: context.providerTurnId,
              pending,
            });
          });

        const clearImageWork = Effect.fn("CodexAdapter.clearImageWork")(function* (
          context: ActiveCodexTurnContext,
        ) {
          for (const [id, input] of imageTurns.get(context.nativeTurnId)?.running ?? []) {
            (context.cancelledImageItemIds ??= new Set()).add(id);
            yield* emitImageGenerationItem(
              context,
              {
                type: "imageGeneration",
                id,
                ...input,
                status: "cancelled",
                result: "",
              },
              true,
            );
          }
          // Ingestion re-reads retained work on this event, so the images must be gone first.
          imageTurns.get(context.nativeTurnId)?.running.clear();
          yield* emitImageWorkState(context, false);
          imageTurns.delete(context.nativeTurnId);
        });

        // Setting a goal passes through cleared and paused states; publish only the result.
        const goalUpdatesHeld = new Set<string>();
        const emitGoalUpdate = Effect.fnUntraced(function* (
          nativeThreadId: string,
          sessionScoped = false,
        ) {
          const providerThread = rootProviderThreads.get(nativeThreadId);
          if (
            providerThread === undefined ||
            !goalsByNativeThread.has(nativeThreadId) ||
            goalUpdatesHeld.has(nativeThreadId)
          ) {
            return;
          }
          const nativeGoal = goalsByNativeThread.get(nativeThreadId) ?? null;
          const goal =
            nativeGoal?.status === "paused" && goalsPausedForWake.has(nativeThreadId)
              ? { ...nativeGoal, resumeOnWake: true as const }
              : nativeGoal;
          if (providerGoalsEqual(providerThread.goal ?? null, goal)) return;
          const updated = { ...providerThread, goal, updatedAt: yield* DateTime.now };
          rootProviderThreads.set(nativeThreadId, updated);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CODEX_PROVIDER,
            providerThread: updated,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });

        const rememberRootProviderThread = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (nativeThreadId == null) return;
          rootProviderThreads.set(nativeThreadId, providerThread);
          yield* emitGoalUpdate(nativeThreadId);
        });

        // Upstream: startup results are reported to the thread's MCP session, not as turn items.
        const reportMcpStartup = Effect.fn("CodexAdapter.reportMcpStartup")(function* (
          nativeThreadId: string,
        ) {
          const failures = pendingMcpStartup.get(nativeThreadId);
          if (failures === undefined) return;
          const root = rootProviderThreads.get(nativeThreadId);
          const threadId = root?.appThreadId ?? appThreadByNativeThread.get(nativeThreadId);
          if (threadId === undefined) return;
          pendingMcpStartup.delete(nativeThreadId);
          const load = mcpStartupLoads.get(nativeThreadId);
          for (const [name, needsAuth] of failures) {
            if (needsAuth === null) {
              yield* mcpSessions.reportStartup(threadId, adapterOptions.instanceId, name, null, {
                load,
              });
              continue;
            }
            const signIn = needsAuth || (yield* gatewaySignInRequired(threadId, name));
            const providerThreadId =
              root?.id ??
              idAllocator.derive.providerThread({ driver: CODEX_PROVIDER, nativeThreadId });
            yield* mcpSessions.reportStartup(
              threadId,
              adapterOptions.instanceId,
              name,
              {
                // Codex splits config override keys on every dot.
                canDisable: !name.includes("."),
                ...(signIn ? { signIn: { threadId, providerThreadId } } : {}),
              },
              {
                settings: yield* serverSettings.getSettings.pipe(
                  Effect.orElseSucceed(() => undefined),
                ),
                load,
              },
            );
          }
        });

        const releaseGoalUpdates = (nativeThreadId: string) =>
          Effect.suspend(() => {
            goalUpdatesHeld.delete(nativeThreadId);
            return emitGoalUpdate(nativeThreadId);
          });

        // Only new model output proves recovery; local item/completed can arrive during upstream retries.
        // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
        const completeProviderRetry = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          updatedAt: DateTime.Utc,
        ) {
          // A native goal follow-up can make progress after its retry row has closed.
          context.modelOutputSinceLateInterrupt ??= true;
          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry === undefined) {
            return;
          }
          context.recoveredProviderRetries = (context.recoveredProviderRetries ?? 0) + 1;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: codexRetryTurnItem(context, providerRetry, "completed", updatedAt),
          }).pipe(Effect.withSpan("CodexAdapter.completeProviderRetry"));
        });

        const interruptedSteers = makeInterruptedSteerReads();
        const registerRootTurn = Effect.fn("CodexAdapter.registerRootTurn")(function* (input: {
          readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
          readonly continuationAllowed?: boolean;
          readonly hasPrompt?: boolean;
          readonly nativeTurnId: string;
          readonly startedAt: DateTime.Utc;
          readonly waitForNativeStart?: boolean;
          readonly hasObservedNativeTerminal?: () => boolean;
          readonly acknowledgeSourceHandoff?: (
            turn: ActiveCodexTurnContext,
          ) => (completed: boolean) => void;
          readonly prepareQueuedRoot?: (turn: ActiveCodexTurnContext) => Effect.Effect<void>;
        }) {
          const existing = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
          if (existing !== undefined) {
            return existing;
          }
          const replayDispatch = yield* CodexStartReplayDispatch;
          const producer = (yield* CodexProducerContext) ?? currentProducer;
          const openingNativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
          if (openingNativeThreadId != null && startingMcpServers.delete(openingNativeThreadId)) {
            yield* reportStartupPhase();
          }
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: CODEX_PROVIDER,
            nativeTurnId: input.nativeTurnId,
          });
          const context: ActiveCodexTurnContext = {
            ...(input.continuationAllowed === false ? { rejectedSuccessor: true } : {}),
            ...(input.waitForNativeStart ? { nativeStartReady: yield* Deferred.make<void>() } : {}),
            ...(input.hasPrompt ? { promptPending: true } : {}),
            silenceEvidence: { ...makeCodexTurnEvidence(), generation: producer.generation },
            input: input.turnInput,
            projectionAppThread: input.turnInput.appThread,
            projectionThreadId: input.turnInput.threadId,
            projectionRunId: input.turnInput.runId,
            nativeTurnId: input.nativeTurnId,
            providerThread: input.turnInput.providerThread,
            providerTurnId,
            reportedModel:
              openingNativeThreadId != null &&
              ownsNativeBinding(producer, openingNativeThreadId, input.turnInput.providerThread.id)
                ? producer.observability.captureTurn(openingNativeThreadId, input.nativeTurnId)
                : undefined,
            providerTurnOrdinal: input.turnInput.providerTurnOrdinal,
            providerNodeId: input.turnInput.rootNodeId,
            providerNodeStartedAt: input.startedAt,
            itemParentNodeId: input.turnInput.rootNodeId,
            rootNodeId: input.turnInput.rootNodeId,
            subagent: null,
            startedAt: input.startedAt,
            itemPositions: new Map(),
            fileChangeKindsByItem: new Map(),
            messagePhases: new Map(),
            asyncMessageIds: new Set(),
            finalAnswerItemIds: new Set(),
            completedFinalAnswerTexts: new Set(),
            compactionStartUsage: new Map(),
            runningWebSearchItems: new Map(),
            runningFileChangeItems: new Map(),
          };
          const nativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
          const continuation =
            nativeThreadId == null ? undefined : capacityContinuations.get(nativeThreadId);
          if (continuation !== undefined) {
            context.capacityRetryAttempt = continuation.context.capacityRetryAttempt ?? 0;
            context.lateInterruptRetryAttempt = continuation.context.lateInterruptRetryAttempt ?? 0;
            if (continuation.retry.nativeCode === "serverOverloaded") {
              if (continuation.context.promptPending === false) context.promptPending = false;
              if (continuation.context.modelOutputSinceLateInterrupt)
                context.modelOutputSinceLateInterrupt = true;
            }
            resumedCapacityRetries.add(continuation.retry);
            yield* Ref.update(providerRetries, (current) =>
              new Map(current).set(providerTurnId, continuation.retry),
            );
            const turns = continuedRuns.get(continuation.context.providerTurnId) ?? [
              continuation.context,
            ];
            turns.push(context);
            continuedRuns.set(continuation.context.providerTurnId, turns);
            continuedRuns.set(providerTurnId, turns);
            if (continuation.context.capacityRetryPending !== undefined) {
              yield* Deferred.succeed(continuation.context.capacityRetryPending, context);
            }
          }
          yield* Ref.update(limitedTurnItems, (current) => {
            const next = new Map(current);
            next.delete(context.providerThread.id);
            return next;
          });
          beginTurnTokenUsage(context);
          endSessionApprovalsOnModeChange(context);
          if (input.acknowledgeSourceHandoff !== undefined)
            context.sourceHandoffTerminal = input.acknowledgeSourceHandoff(context);
          yield* Ref.update(activeTurns, (current) => {
            // Transfer terminal evidence before exposing the new context to Stop.
            if (
              input.hasObservedNativeTerminal?.() ||
              (replayDispatch !== undefined &&
                replayDispatch.nativeThreadId === nativeThreadId &&
                replayDispatch.runtimeGeneration ===
                  context.providerThread.runtimeIdentity?.runtimeGeneration &&
                pendingStartNotifications.hasObservedTerminal(replayDispatch, input.nativeTurnId))
            ) {
              observedNativeTerminals.add(context);
            }
            const updated = new Map(current);
            updated.set(input.nativeTurnId, context);
            return updated;
          });
          yield* input.prepareQueuedRoot?.(context) ?? Effect.void;
          if (nativeThreadId != null) {
            yield* Ref.update(pendingRootTurns, (current) => {
              if (current.get(nativeThreadId)?.turnInput !== input.turnInput) return current;
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
          }
          // Jones: armed before the run is announced as running, so the budget starts at the ack.
          yield* armTurnSilenceWatch(producer, context);
          if (continuation !== undefined && nativeThreadId != null) {
            capacityContinuations.delete(nativeThreadId);
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: input.turnInput.threadId,
            providerTurn: {
              id: providerTurnId,
              providerThreadId: input.turnInput.providerThread.id,
              nodeId: input.turnInput.rootNodeId,
              runAttemptId: input.turnInput.attemptId,
              nativeTurnRef: {
                driver: CODEX_PROVIDER,
                nativeId: input.nativeTurnId,
                strength: "strong",
              },
              ordinal: input.turnInput.providerTurnOrdinal,
              status: "running",
              startedAt: input.startedAt,
              completedAt: null,
            },
          });
          if (
            nativeThreadId != null &&
            ownsNativeBinding(producer, nativeThreadId, context.providerThread.id)
          ) {
            for (const receipt of interruptedSteers.replacementReads(
              producer.generation,
              nativeThreadId,
              context,
            ))
              yield* emitProviderEvent(receipt.update, receipt.origin);
          }
          yield* rememberRootProviderThread(input.turnInput.providerThread);
          if (input.turnInput.runtimePolicy.cwd !== null) {
            threadCwds.set(input.turnInput.providerThread.id, input.turnInput.runtimePolicy.cwd);
          }
          const startedNativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (startedNativeThreadId != null) yield* reportMcpStartup(startedNativeThreadId);
          return context;
        });

        const findActiveTurnByNativeThreadId =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            const turns = Array.from((yield* Ref.get(activeTurns)).values());
            return turns.find(
              (context) => context.providerThread.nativeThreadRef?.nativeId === nativeThreadId,
            );
          });

        // Native events can arrive before their turn registers, so lookups retry briefly.
        const awaitRegisteredTurn = Effect.fnUntraced(function* (
          lookup: Effect.Effect<ActiveCodexTurnContext | undefined>,
          attemptsRemaining = 1_000,
        ): Effect.fn.Return<ActiveCodexTurnContext | undefined> {
          const context = yield* lookup;
          if (context !== undefined || attemptsRemaining <= 0) {
            return context;
          }
          yield* Effect.yieldNow;
          return yield* awaitRegisteredTurn(lookup, attemptsRemaining - 1);
        });

        // Streaming updates repeatedly await this context; avoid a span for each update.
        const awaitActiveTurn = (nativeTurnId: string) =>
          awaitRegisteredTurn(
            Ref.get(activeTurns).pipe(Effect.map((turns) => turns.get(nativeTurnId))),
          );

        const resolveItemEventContext =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeTurnId: string) {
            const settled = (yield* Ref.get(settledTurns)).get(nativeTurnId);
            if (settled !== undefined) {
              return { context: settled, settled: true } as const;
            }
            const context = yield* awaitActiveTurn(nativeTurnId);
            return context === undefined ? undefined : ({ context, settled: false } as const);
          });

        const trackRunningCommandItem = (nativeTurnId: string, item: TrackedRunningCommandItem) =>
          Ref.update(runningCommandItemsByTurn, (current) => {
            const updated = new Map(current);
            const items = new Map(updated.get(nativeTurnId) ?? []);
            items.set(item.id, item);
            updated.set(nativeTurnId, items);
            return updated;
          });

        interface ToolCompletion {
          readonly node: OrchestrationV2ExecutionNode;
          readonly turnItem: OrchestrationV2TurnItem;
          readonly sessionScoped?: boolean;
        }
        // A run checks pending work as soon as its final event arrives, but the process
        // must stay alive through delivery. Late results can reuse a settled item's id.
        const undeliveredResults = new Set<OrchestrationV2TurnItem>();
        // Jones: a completion skips emitProviderEvent, so it carries its producer's origin itself;
        // the session manager drops an unstamped Codex event as stale.
        const toolCompletionOrigin = Effect.gen(function* () {
          return ((yield* CodexProducerContext) ?? currentProducer).eventProducer.origin;
        });
        const queueToolCompletion = (
          { node, turnItem, sessionScoped }: ToolCompletion,
          producer: ProviderEventOrigin.ProviderEventProducerOrigin,
        ) => {
          const rejected = Queue.offerAllUnsafe(events, [
            ProviderEventOrigin.stampProviderEvent(
              { type: "node.updated", driver: CODEX_PROVIDER, node },
              { producer },
            ),
            ProviderEventOrigin.stampProviderEvent(
              {
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem,
                ...(sessionScoped ? { sessionScoped: true } : {}),
              },
              { producer },
            ),
          ]);
          if (rejected.length === 0) undeliveredResults.add(turnItem);
        };

        const clearRunningCommandItem = (
          nativeTurnId: string,
          nativeItemId: string,
          completion?: ToolCompletion,
        ) =>
          Effect.flatMap(toolCompletionOrigin, (origin) =>
            Ref.modify(runningCommandItemsByTurn, (current) => {
              if (completion) queueToolCompletion(completion, origin);
              const items = current.get(nativeTurnId);
              if (items === undefined || !items.has(nativeItemId)) {
                return [items === undefined || items.size === 0, current] as const;
              }
              const remaining = new Map(items);
              remaining.delete(nativeItemId);
              const updated = new Map(current);
              if (remaining.size === 0) {
                updated.delete(nativeTurnId);
              } else {
                updated.set(nativeTurnId, remaining);
              }
              return [remaining.size === 0, updated] as const;
            }),
          );

        interface PendingMcpCapture {
          readonly item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>;
          readonly fiber: Fiber.Fiber<void>;
        }
        const pendingMcpCaptures = yield* Ref.make(
          new Map<string, ReadonlyMap<string, PendingMcpCapture>>(),
        );
        const takePendingMcpCapture = (
          nativeTurnId: string,
          nativeItemId: string,
          completion?: ToolCompletion,
          clip?: Effect.Success<ReturnType<typeof buildAgentMessageArtifacts>>,
        ) =>
          Effect.flatMap(toolCompletionOrigin, (origin) =>
            Ref.modify(pendingMcpCaptures, (current) => {
              const captures = current.get(nativeTurnId);
              if (captures === undefined || !captures.has(nativeItemId)) {
                return [false, current] as const;
              }
              if (clip) {
                Queue.offerAllUnsafe(
                  events,
                  [
                    { type: "node.updated", driver: CODEX_PROVIDER, node: clip.node } as const,
                    {
                      type: "message.updated",
                      driver: CODEX_PROVIDER,
                      message: clip.message,
                    } as const,
                    {
                      type: "turn_item.updated",
                      driver: CODEX_PROVIDER,
                      turnItem: clip.turnItem,
                    } as const,
                  ].map((event) =>
                    ProviderEventOrigin.stampProviderEvent(event, { producer: origin }),
                  ),
                );
              }
              if (completion) queueToolCompletion(completion, origin);
              const remaining = new Map(captures);
              remaining.delete(nativeItemId);
              const updated = new Map(current);
              if (remaining.size === 0) updated.delete(nativeTurnId);
              else updated.set(nativeTurnId, remaining);
              return [true, updated] as const;
            }),
          );

        const trackRunningDynamicTool = (nativeTurnId: string, item: CodexDynamicToolItem) =>
          Ref.update(runningDynamicToolsByTurn, (current) => {
            const updated = new Map(current);
            const items = new Map(updated.get(nativeTurnId) ?? []);
            items.set(item.id, item);
            updated.set(nativeTurnId, items);
            return updated;
          });

        const clearRunningDynamicTool = (
          nativeTurnId: string,
          nativeItemId: string,
          completion?: ToolCompletion,
        ) =>
          Effect.flatMap(toolCompletionOrigin, (origin) =>
            Ref.update(runningDynamicToolsByTurn, (current) => {
              if (completion) queueToolCompletion(completion, origin);
              const items = current.get(nativeTurnId);
              if (items === undefined || !items.has(nativeItemId)) {
                return current;
              }
              const remaining = new Map(items);
              remaining.delete(nativeItemId);
              const updated = new Map(current);
              if (remaining.size === 0) {
                updated.delete(nativeTurnId);
              } else {
                updated.set(nativeTurnId, remaining);
              }
              return updated;
            }),
          );

        const hasRetainedBackgroundWorkNow = (nativeTurnId: string) => {
          const commands = Ref.getUnsafe(runningCommandItemsByTurn).get(nativeTurnId);
          const images = imageTurns.get(nativeTurnId);
          const tools = Ref.getUnsafe(runningDynamicToolsByTurn).get(nativeTurnId);
          return (
            (commands?.size ?? 0) > 0 ||
            Ref.getUnsafe(pendingMcpCaptures).has(nativeTurnId) ||
            (images !== undefined && (images.running.size > 0 || images.saved.size > 0)) ||
            (tools !== undefined && Array.from(tools.values()).some(isPersistentCodexDynamicTool))
          );
        };
        const turnHasRetainedBackgroundWork =
          /* Provider events include streaming deltas; avoid a span for each update. */
          (nativeTurnId: string) => Effect.sync(() => hasRetainedBackgroundWorkNow(nativeTurnId));

        const sourceHandoffIsIdle = () =>
          Ref.getUnsafe(activeTurns).size === 0 &&
          Array.from(Ref.getUnsafe(settledTurns).keys()).every(
            (nativeTurnId) => !hasRetainedBackgroundWorkNow(nativeTurnId),
          );

        const releaseSettledTurnIfIdle =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeTurnId: string) {
            if (yield* turnHasRetainedBackgroundWork(nativeTurnId)) {
              return;
            }
            // Not pending work, but a late item/completed still needs this context to route.
            if ((yield* Ref.get(unknownOutcomeCommandItemsByTurn)).has(nativeTurnId)) return;
            yield* Ref.update(settledTurns, (current) => {
              if (!current.has(nativeTurnId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeTurnId);
              return updated;
            });
            yield* Ref.update(offeredContinuationItemsByTurn, (current) => {
              if (!current.has(nativeTurnId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeTurnId);
              return updated;
            });
            imageTurns.delete(nativeTurnId);
          });

        /**
         * When a turn is interrupted or failed, Codex often leaves commandExecution
         * items mid-flight (no item/completed). Emit terminal turn items before
         * turn.terminal so the projection never keeps a forever-running command card.
         */
        const terminalizeRunningCommandItems = Effect.fn(
          "CodexAdapter.terminalizeRunningCommandItems",
        )(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          status: "interrupted" | "failed" | "cancelled",
          completedAt: DateTime.Utc,
          only?: ReadonlySet<string>,
        ) {
          const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
          if (items === undefined || items.size === 0) {
            return;
          }
          for (const tracked of items.values()) {
            if (only !== undefined && !only.has(tracked.id)) continue;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: tracked.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: tracked.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(context, tracked.id);
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              parentNodeId: context.itemParentNodeId,
              rootNodeId: context.rootNodeId,
              kind: "tool_call",
              status,
              countsForRun: false,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(tracked.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(tracked.id),
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt,
              completedAt,
              updatedAt: completedAt,
              type: "command_execution",
              ...(status === "interrupted" &&
              context.stoppedAwaitingApprovalItemIds?.has(tracked.id) === true
                ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
                : {}),
              input: tracked.command,
              ...(tracked.aggregatedOutput === undefined
                ? {}
                : { output: tracked.aggregatedOutput }),
            };
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem,
            });
          }
        });

        const terminateBackgroundTerminal = Effect.fn("CodexAdapter.terminateBackgroundTerminal")(
          function* (nativeThreadId: string, processId: string) {
            const response = yield* client.raw
              .request("thread/backgroundTerminals/terminate", {
                threadId: nativeThreadId,
                processId,
              })
              .pipe(
                Effect.catchTags({
                  CodexAppServerProcessExitedError: () => Effect.succeed({ terminated: true }),
                  CodexAppServerInputStreamEndedError: () => Effect.succeed({ terminated: true }),
                  // Unloading kills terminals, so "thread not found" means nothing remains to stop.
                  CodexAppServerRequestError: (error) =>
                    isCodexThreadNotFoundError(error)
                      ? Effect.succeed({ terminated: true })
                      : Effect.fail(error),
                }),
              );
            const result = yield* decodeCodexBackgroundTerminalTerminateResponse(response);
            if (result.terminated) return;
            let cursor: string | null = null;
            while (true) {
              const response: unknown = yield* client.raw.request(
                "thread/backgroundTerminals/list",
                {
                  threadId: nativeThreadId,
                  ...(cursor === null ? {} : { cursor }),
                },
              );
              const page: CodexBackgroundTerminalsListPage =
                yield* decodeCodexBackgroundTerminalsListResponse(response);
              if (page.data.some((terminal) => terminal.processId === processId)) {
                return yield* toProtocolError(
                  `Codex background terminal ${processId} remained active after termination.`,
                );
              }
              if (page.nextCursor === null) return;
              cursor = page.nextCursor;
            }
          },
          Effect.timeout("10 seconds"),
        );

        /**
         * Codex can end a turn without item/completed for a command whose shell already
         * exited (openai/codex#53488). Only a live background terminal keeps a command
         * running past its turn; the rest settle as cancelled since their result is unknown.
         */
        const settleExitedCommandItems = Effect.fn("CodexAdapter.settleExitedCommandItems")(
          function* (nativeThreadId: string, nativeTurnId: string) {
            const liveProcessIds = new Set<string>();
            let cursor: string | null = null;
            while (true) {
              const response: unknown = yield* client.raw.request(
                "thread/backgroundTerminals/list",
                {
                  threadId: nativeThreadId,
                  ...(cursor === null ? {} : { cursor }),
                },
              );
              const page: CodexBackgroundTerminalsListPage =
                yield* decodeCodexBackgroundTerminalsListResponse(response);
              for (const terminal of page.data) liveProcessIds.add(terminal.processId);
              if (page.nextCursor === null) break;
              cursor = page.nextCursor;
            }
            yield* turnTerminalizationPermit.withPermits(1)(
              Effect.gen(function* () {
                const context = (yield* Ref.get(settledTurns)).get(nativeTurnId);
                const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
                if (context === undefined || items === undefined) return;
                if ((yield* Ref.get(interruptingNativeTurns)).has(nativeTurnId)) return;
                // A command whose process id Codex never sent may own any terminal no tracked command claims.
                const claimed = new Set<string>();
                for (const tracked of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
                  for (const item of tracked.values()) {
                    if (item.processId !== undefined) claimed.add(item.processId);
                  }
                }
                const unclaimedLive = [...liveProcessIds].some((id) => !claimed.has(id));
                const exited = new Set<string>();
                for (const item of items.values()) {
                  if (
                    item.processId === undefined
                      ? !unclaimedLive
                      : !liveProcessIds.has(item.processId)
                  ) {
                    exited.add(item.id);
                  }
                }
                if (exited.size === 0) return;
                yield* terminalizeRunningCommandItems(
                  context,
                  nativeTurnId,
                  "cancelled",
                  yield* DateTime.now,
                  exited,
                );
                // Keep the settled context: a late item/completed still routes its result and wake.
                for (const itemId of exited) yield* clearRunningCommandItem(nativeTurnId, itemId);
                yield* Ref.update(unknownOutcomeCommandItemsByTurn, (current) =>
                  new Map(current).set(
                    nativeTurnId,
                    new Set([...(current.get(nativeTurnId) ?? []), ...exited]),
                  ),
                );
              }),
            );
          },
          Effect.timeout("10 seconds"),
          // Older Codex builds lack the list method; their commands keep today's behaviour.
          Effect.catch((cause) =>
            Effect.logWarning("orchestration-v2.codex-exited-command-settle-failed", { cause }),
          ),
        );

        /**
         * Yielded exec cells can start MCP / dynamic tools that never receive
         * item/completed when functions.wait terminates the cell. Persistent tools
         * can outlive the root turn and must stay running.
         */
        const terminalizeRunningDynamicTools = Effect.fn(
          "CodexAdapter.terminalizeRunningDynamicTools",
        )(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          status: "cancelled" | "interrupted" | "failed",
          completedAt: DateTime.Utc,
          includePersistent: boolean,
        ) {
          const items = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
          if (items === undefined || items.size === 0) {
            return;
          }
          for (const tracked of items.values()) {
            if (!includePersistent && isPersistentCodexDynamicTool(tracked)) {
              continue;
            }
            const artifacts = yield* buildDynamicToolArtifacts(context, tracked);
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: {
                ...artifacts.node,
                status,
                completedAt,
              },
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                ...artifacts.turnItem,
                status,
                completedAt,
                updatedAt: completedAt,
              },
            });
          }
          yield* Ref.update(runningDynamicToolsByTurn, (current) => {
            if (!current.has(nativeTurnId)) {
              return current;
            }
            const remaining = new Map(current.get(nativeTurnId) ?? []);
            for (const tracked of remaining.values()) {
              if (includePersistent || !isPersistentCodexDynamicTool(tracked)) {
                remaining.delete(tracked.id);
              }
            }
            const updated = new Map(current);
            if (remaining.size === 0) {
              updated.delete(nativeTurnId);
            } else {
              updated.set(nativeTurnId, remaining);
            }
            return updated;
          });
        });

        const resolveItemPosition =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            context: ActiveCodexTurnContext,
            nativeItemId: string,
            startedAt?: DateTime.Utc,
          ) {
            // Read the clock first so the lookup and the insert run without yielding.
            const now = startedAt ?? (yield* DateTime.now);
            const existing = context.itemPositions.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const position = {
              ordinal: context.providerTurnOrdinal * 100 + context.itemPositions.size + 1,
              startedAt: now,
            };
            context.itemPositions.set(nativeItemId, position);
            return position;
          });

        const emitSystemNotice = Effect.fn("CodexAdapter.emitSystemNotice")(function* (
          context: ActiveCodexTurnContext,
          nativeItemId: string,
          title: string,
          message: string,
          level?: "warning",
        ) {
          const { ordinal, startedAt } = yield* resolveItemPosition(context, nativeItemId);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId,
              }),
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId: context.providerNodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: { ...codexNativeItemRef(nativeItemId), strength: "weak" },
              parentItemId: null,
              ordinal,
              type: "system_notice",
              status: "completed",
              title,
              message,
              ...(level === undefined ? {} : { level }),
              startedAt,
              completedAt: startedAt,
              updatedAt: startedAt,
            },
          });
        });

        const resolveItemOrdinal = (context: ActiveCodexTurnContext, nativeItemId: string) =>
          resolveItemPosition(context, nativeItemId).pipe(
            Effect.map((position) => position.ordinal),
          );

        const nextProviderTurnOrdinal = (
          providerThreadId: OrchestrationV2ProviderThread["id"],
          minimum: number,
        ) =>
          Ref.modify(nextProviderTurnOrdinals, (current) => {
            const previous = current.get(String(providerThreadId));
            const next = previous === undefined ? minimum : Math.max(previous + 1, minimum);
            const updated = new Map(current);
            updated.set(String(providerThreadId), next);
            return [next, updated];
          });

        const emitSubagentTaskUpdate =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly subagent: CodexSubagentThreadContext;
            readonly status: OrchestrationV2Subagent["status"];
            readonly result?: string | null;
            readonly completedAt?: DateTime.Utc | null;
            readonly startedAt?: DateTime.Utc;
            readonly reopen?: boolean;
            readonly progress?: string;
          }) {
            const now = yield* DateTime.now;
            const prior = input.reopen
              ? (({ progress: _staleProgress, ...rest }) => rest)(input.subagent.task)
              : input.subagent.task;
            const settled = !isOrchestrationV2WorkActive(prior.status);
            // Late snapshots must not reopen completed children; only new turns may.
            if (settled && isOrchestrationV2WorkActive(input.status) && !input.reopen) return;
            const status = settled && !input.reopen ? prior.status : input.status;
            const completedAt = isOrchestrationV2WorkActive(status)
              ? null
              : (prior.completedAt ?? input.completedAt ?? now);
            const task = {
              ...prior,
              status,
              ...(input.reopen
                ? {
                    runId: input.subagent.parentContext.projectionRunId,
                    parentNodeId: input.subagent.parentContext.itemParentNodeId,
                  }
                : {}),
              startedAt: input.startedAt ?? prior.startedAt,
              ...(input.progress === undefined ? {} : { progress: input.progress }),
              result: input.result === undefined ? input.subagent.task.result : input.result,
              completedAt,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;
            input.subagent.task = task;
            if (input.startedAt !== undefined) input.subagent.startedAt = input.startedAt;

            yield* emitProviderEvent({
              type: "subagent.updated",
              driver: CODEX_PROVIDER,
              subagent: task,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                id: input.subagent.turnItemId,
                threadId: task.threadId,
                runId: task.runId,
                nodeId: task.id,
                providerThreadId: task.providerThreadId,
                providerTurnId: input.subagent.parentContext.providerTurnId,
                nativeItemRef: task.nativeTaskRef,
                parentItemId: null,
                ordinal: input.subagent.turnItemOrdinal,
                status: task.status,
                title: task.title,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
                updatedAt: task.updatedAt,
                type: "subagent",
                subagentId: task.id,
                origin: task.origin,
                driver: task.driver,
                providerInstanceId: task.providerInstanceId,
                childThreadId: task.childThreadId,
                prompt: task.prompt,
                ...(task.progress === undefined ? {} : { progress: task.progress }),
                result: task.result,
              },
            });
          });

        // A native child's running item is the line its parent's subagent row shows.
        const reportSubagentProgress =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveCodexTurnContext, progress: string | null) {
            const subagent = context.subagent;
            const line = progress?.trim();
            if (subagent === null || !line) return;
            if (!isOrchestrationV2WorkActive(subagent.task.status)) return;
            if (subagent.task.progress === line) return;
            yield* emitSubagentTaskUpdate({
              subagent,
              status: subagent.task.status,
              progress: line,
            });
          });

        // A child turn that starts after its parent was stopped must not run.
        const interruptTurnOfStoppedLineage =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            parent: ActiveCodexTurnContext,
            nativeThreadId: string,
            nativeTurnId: string,
          ) {
            const terminalizedNativeTurns = yield* Ref.get(terminalizedNonCompletedNativeTurns);
            let ancestor: ActiveCodexTurnContext | undefined = parent;
            while (ancestor !== undefined) {
              if (terminalizedNativeTurns.has(ancestor.nativeTurnId)) {
                const producer = (yield* CodexProducerContext) ?? currentProducer;
                // Fork requests off the notification reader so it can read their responses.
                yield* producer.client
                  .request("turn/interrupt", {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                  })
                  .pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("orchestration-v2.codex-late-subagent-interrupt-failed", {
                        cause,
                        nativeThreadId,
                        nativeTurnId,
                      }),
                    ),
                    Effect.timeoutOrElse({
                      duration: "10 seconds",
                      orElse: () =>
                        Effect.logWarning(
                          "orchestration-v2.codex-late-subagent-interrupt-timeout",
                          {
                            nativeThreadId,
                            nativeTurnId,
                          },
                        ),
                    }),
                    Effect.forkIn(producer.scope),
                  );
                return true;
              }
              ancestor = ancestor.subagent?.parentContext;
            }
            return false;
          });

        const emitSubagentProviderTurnStarted =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            subagent: CodexSubagentThreadContext,
            turn: PendingCodexSubagentTurnStarted,
          ) {
            if (subagent.nativeTurnIds.has(turn.nativeTurnId)) return;
            subagent.nativeTurnIds.add(turn.nativeTurnId);
            const parentNativeThreadId = yield* getNativeThreadId(
              subagent.parentContext.providerThread,
            );
            const currentParent = yield* findActiveTurnByNativeThreadId(parentNativeThreadId);
            if (currentParent !== undefined) subagent.parentContext = currentParent;
            const nativeThreadId = yield* getNativeThreadId(subagent.providerThread);
            if (
              yield* interruptTurnOfStoppedLineage(
                subagent.parentContext,
                nativeThreadId,
                turn.nativeTurnId,
              )
            )
              return;
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CODEX_PROVIDER,
              nativeTurnId: turn.nativeTurnId,
            });
            const providerTurnOrdinal = yield* nextProviderTurnOrdinal(
              subagent.providerThread.id,
              1,
            );
            const providerNodeId =
              providerTurnOrdinal === 1
                ? subagent.childRootNodeId
                : idAllocator.derive.nodeFromProviderItem({
                    driver: CODEX_PROVIDER,
                    nativeItemId: `${turn.nativeTurnId}:thread-root`,
                  });
            const activeContext: ActiveCodexTurnContext = {
              input: subagent.parentContext.input,
              projectionAppThread: subagent.childThread,
              projectionThreadId: subagent.childThreadId,
              projectionRunId: null,
              nativeTurnId: turn.nativeTurnId,
              providerThread: subagent.providerThread,
              providerTurnId,
              reportedModel: (
                (yield* CodexProducerContext) ?? currentProducer
              ).observability.captureTurn(
                yield* getNativeThreadId(subagent.providerThread),
                turn.nativeTurnId,
              ),
              providerTurnOrdinal,
              providerNodeId,
              providerNodeStartedAt: turn.startedAt,
              itemParentNodeId: providerNodeId,
              rootNodeId: providerNodeId,
              subagent,
              startedAt: turn.startedAt,
              itemPositions: new Map(),
              fileChangeKindsByItem: new Map(),
              messagePhases: new Map(),
              asyncMessageIds: new Set(),
              finalAnswerItemIds: new Set(),
              completedFinalAnswerTexts: new Set(),
              compactionStartUsage: new Map(),
              runningWebSearchItems: new Map(),
              runningFileChangeItems: new Map(),
            };
            beginTurnTokenUsage(activeContext);
            endSessionApprovalsOnModeChange(activeContext);
            yield* Ref.update(activeTurns, (current) => {
              const updated = new Map(current);
              updated.set(turn.nativeTurnId, activeContext);
              return updated;
            });
            yield* emitSubagentTaskUpdate({
              subagent,
              status: "running",
              startedAt: turn.startedAt,
              ...(providerTurnOrdinal > 1 ? { reopen: true, result: null } : {}),
            });
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CODEX_PROVIDER,
              providerThread: {
                ...subagent.providerThread,
                status: "active",
                updatedAt: now,
              },
            });
            yield* emitProviderEvent({
              type: "provider_turn.updated",
              driver: CODEX_PROVIDER,
              threadId: subagent.childThreadId,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: subagent.providerThread.id,
                nodeId: providerNodeId,
                runAttemptId: null,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: turn.nativeTurnId,
                  strength: "strong",
                },
                ordinal: activeContext.providerTurnOrdinal,
                status: "running",
                startedAt: turn.startedAt,
                completedAt: null,
              },
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: {
                id: providerNodeId,
                threadId: subagent.childThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: providerNodeId,
                kind: "root_turn",
                status: "running",
                countsForRun: false,
                providerThreadId: subagent.providerThread.id,
                providerTurnId,
                nativeItemRef: subagent.task.nativeTaskRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: turn.startedAt,
                completedAt: null,
              },
            });
          });

        const rememberSubagentTurnStarted =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly nativeThreadId: string;
            readonly nativeTurnId: string;
            readonly startedAt: DateTime.Utc;
          }) {
            const subagent = (yield* Ref.get(subagentThreads)).get(input.nativeThreadId);
            if (subagent !== undefined) {
              yield* emitSubagentProviderTurnStarted(subagent, input);
              return;
            }
            let messaged = messagedSubagents.get(input.nativeThreadId);
            if (messaged !== undefined) {
              const parentNativeThreadId = yield* getNativeThreadId(
                messaged.context.providerThread,
              );
              const context =
                (yield* findActiveTurnByNativeThreadId(parentNativeThreadId)) ?? messaged.context;
              if (
                yield* interruptTurnOfStoppedLineage(
                  context,
                  input.nativeThreadId,
                  input.nativeTurnId,
                )
              )
                return;
              messaged = { ...messaged, context };
            }
            yield* Ref.update(pendingSubagentTurns, (current) => {
              const updated = new Map(current);
              updated.set(input.nativeThreadId, [
                ...(updated.get(input.nativeThreadId) ?? []),
                { nativeTurnId: input.nativeTurnId, startedAt: input.startedAt },
              ]);
              return updated;
            });
            if (messaged !== undefined) {
              messagedSubagents.delete(input.nativeThreadId);
              yield* registerSubagentActivity(messaged);
            }
          });

        const updateSubagentSelection = Effect.fnUntraced(function* (
          nativeThreadId: string,
          value: string | null,
          effort?: string | null,
          tier?: string | null,
        ) {
          const model = value?.trim();
          if (!model) return;
          const previous = subagentSelections.get(nativeThreadId);
          const previousOptions = previous?.options;
          const options =
            effort === undefined && tier === undefined
              ? previousOptions
              : [
                  ...(previousOptions ?? []).filter(({ id }) =>
                    id === "reasoningEffort"
                      ? effort === undefined
                      : id === "serviceTier" && tier === undefined,
                  ),
                  ...[
                    { id: "reasoningEffort", value: effort },
                    { id: "serviceTier", value: tier },
                  ].flatMap(({ id, value }) =>
                    value?.trim() ? [{ id, value: value.trim() }] : [],
                  ),
                ];
          const selection = {
            model,
            ...(options === undefined ? {} : { options }),
          };
          subagentSelections.set(nativeThreadId, selection);
          const subagent = (yield* Ref.get(subagentThreads)).get(nativeThreadId);
          if (subagent === undefined) return;
          const modelSelection = { instanceId: subagent.task.providerInstanceId, ...selection };
          if (
            subagent.task.modelSelection &&
            modelSelectionsEqual(subagent.task.modelSelection, modelSelection)
          )
            return;
          subagent.task = {
            ...subagent.task,
            model,
            modelSelection,
            updatedAt: yield* DateTime.now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CODEX_PROVIDER,
            subagent: subagent.task,
          });
        });

        const registerSubagentThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly nativeThreadId: string;
            readonly nativeItemId: string;
            readonly nativeToolCallId: string;
            readonly prompt: string;
            readonly title: string | null;
            readonly model: string | null;
            readonly reasoningEffort?: string | null | undefined;
            readonly ordinal: number;
            readonly emitInitialPrompt: boolean;
            readonly resumed?: boolean;
          }) {
            const registeredSubagents = yield* Ref.get(subagentThreads);
            if (input.model && !subagentSelections.has(input.nativeThreadId)) {
              yield* updateSubagentSelection(
                input.nativeThreadId,
                input.model,
                input.reasoningEffort,
              );
            }
            if (registeredSubagents.has(input.nativeThreadId)) {
              return;
            }

            const now = yield* DateTime.now;
            const subagentNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
            const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: `${input.nativeItemId}:thread-root`,
            });
            const childThreadId = idAllocator.derive.subagentThread({
              driver: CODEX_PROVIDER,
              nativeThreadId: input.nativeThreadId,
            });
            const turnItemOrdinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
            const providerThread = {
              id: idAllocator.derive.providerThread({
                driver: CODEX_PROVIDER,
                nativeThreadId: input.nativeThreadId,
              }),
              driver: CODEX_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerSessionId: input.context.providerThread.providerSessionId,
              appThreadId: childThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: CODEX_PROVIDER,
                nativeId: input.nativeThreadId,
                strength: "strong" as const,
              },
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: input.context.providerThread.id,
                providerTurnId: input.context.providerTurnId,
              },
              createdAt: now,
              updatedAt: now,
            } satisfies OrchestrationV2ProviderThread;
            const reportedSelection = subagentSelections.get(input.nativeThreadId);
            const task = {
              id: subagentNodeId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              parentNodeId: input.context.itemParentNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: CODEX_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: providerThread.id,
              childThreadId,
              nativeTaskRef: codexNativeItemRef(input.nativeItemId),
              prompt: input.prompt,
              title: input.title,
              model: reportedSelection?.model ?? input.model,
              modelSelection: reportedSelection
                ? {
                    instanceId: input.context.input.modelSelection.instanceId,
                    ...reportedSelection,
                  }
                : undefined,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;
            const childThread = makeSubagentChildThread({
              parentThread: input.context.projectionAppThread,
              childThreadId,
              parentNodeId: subagentNodeId,
              activeProviderThreadId: providerThread.id,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              // A child's effort can differ from the parent's. Until Codex reports it, show none.
              modelSelection: task.modelSelection ?? {
                ...input.context.input.modelSelection,
                model: task.model ?? input.context.input.modelSelection.model,
                options: (input.context.input.modelSelection.options ?? []).filter(
                  ({ id }) => id !== "reasoningEffort",
                ),
              },
              title: subagentThreadTitle({
                parentTitle: input.context.projectionAppThread.title,
                prompt: task.prompt,
                title: task.title,
                ordinal: input.ordinal,
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            const subagent = {
              parentContext: input.context,
              providerThread,
              childThread,
              subagentNodeId,
              childRootNodeId,
              childThreadId,
              nativeTurnIds: new Set<string>(),
              startedAt: now,
              turnItemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: input.nativeItemId,
              }),
              turnItemOrdinal,
              task,
            } satisfies CodexSubagentThreadContext;

            if (input.resumed === true) {
              // Continue after the turns stored before this session; ordinals are unique per thread.
              const latest = yield* (
                input.context.input.readLatestProviderTurnOrdinal?.({
                  threadId: childThreadId,
                  providerThreadId: providerThread.id,
                }) ?? Effect.succeed(0)
              );
              yield* Ref.update(nextProviderTurnOrdinals, (current) =>
                new Map(current).set(
                  String(providerThread.id),
                  Math.max(current.get(String(providerThread.id)) ?? 0, latest),
                ),
              );
            }
            yield* Ref.update(subagentThreads, (current) => {
              const updated = new Map(current);
              updated.set(input.nativeThreadId, subagent);
              return updated;
            });
            // Startup can arrive before Codex identifies the thread as a child.
            startingMcpServers.delete(input.nativeThreadId);
            pendingMcpStartup.delete(input.nativeThreadId);
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CODEX_PROVIDER,
              appThread: childThread,
              ...(input.resumed === true ? { createOnly: true } : {}),
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: {
                id: subagentNodeId,
                threadId: input.context.projectionThreadId,
                runId: input.context.projectionRunId,
                parentNodeId: input.context.itemParentNodeId,
                rootNodeId: input.context.rootNodeId,
                kind: "subagent",
                status: "running",
                countsForRun: false,
                providerThreadId: providerThread.id,
                providerTurnId: input.context.providerTurnId,
                nativeItemRef: codexNativeItemRef(input.nativeToolCallId),
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            });
            // A resumed child's next turn gets its own root node.
            if (input.resumed !== true)
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: {
                  id: childRootNodeId,
                  threadId: childThreadId,
                  runId: null,
                  parentNodeId: null,
                  rootNodeId: childRootNodeId,
                  kind: "root_turn",
                  status: "running",
                  countsForRun: false,
                  providerThreadId: providerThread.id,
                  providerTurnId: null,
                  nativeItemRef: codexNativeItemRef(input.nativeItemId),
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              });
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CODEX_PROVIDER,
              providerThread,
            });
            if (input.emitInitialPrompt && input.prompt.length > 0) {
              const promptNativeItemId = `${input.nativeItemId}:prompt`;
              const promptArtifacts = makeSubagentConversationArtifacts({
                senderThreadId: input.context.projectionThreadId,
                messageId: idAllocator.derive.messageFromProviderItem({
                  driver: CODEX_PROVIDER,
                  nativeItemId: promptNativeItemId,
                }),
                turnItemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CODEX_PROVIDER,
                  nativeItemId: promptNativeItemId,
                }),
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: codexNativeItemRef(promptNativeItemId),
                role: "user",
                text: input.prompt,
                ordinal: 100,
                now,
              });
              yield* emitProviderEvent({
                type: "message.updated",
                driver: CODEX_PROVIDER,
                message: promptArtifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: promptArtifacts.turnItem,
              });
            }
            yield* emitSubagentTaskUpdate({
              subagent,
              status: "running",
            });

            const pendingTurns = yield* Ref.modify(pendingSubagentTurns, (current) => {
              const pending = current.get(input.nativeThreadId) ?? [];
              const updated = new Map(current);
              updated.delete(input.nativeThreadId);
              return [pending, updated];
            });
            for (const pendingTurn of pendingTurns) {
              yield* emitSubagentProviderTurnStarted(subagent, pendingTurn);
            }
            if (task.model === null) {
              const metadataProducer = (yield* CodexProducerContext) ?? currentProducer;
              yield* metadataProducer.client.raw
                .request("thread/read", { threadId: input.nativeThreadId, includeTurns: false })
                .pipe(
                  Effect.flatMap(decodeCodexChildThread),
                  Effect.map((response): typeof CodexChildSelection.Type | null =>
                    response.thread.id === input.nativeThreadId && response.thread.model?.trim()
                      ? {
                          thread: response.thread,
                          model: response.thread.model,
                          reasoningEffort: response.thread.reasoningEffort,
                        }
                      : null,
                  ),
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (response) => !(response === null),
                    (_response) =>
                      requestAdmission(
                        "thread/resume",
                        { threadId: input.nativeThreadId },
                        metadataProducer,
                      ).pipe(
                        Effect.andThen(
                          requestThreadResume(metadataProducer, input.nativeThreadId, {
                            excludeTurns: true,
                          }),
                        ),
                        Effect.flatMap(decodeCodexChildModel),
                      ),
                  ),
                  Effect.timeout("5 seconds"),
                  Effect.flatMap((response) =>
                    response.thread.id === input.nativeThreadId &&
                    metadataProducer.active &&
                    metadataProducer === currentProducer &&
                    !subagentSelections.has(input.nativeThreadId)
                      ? Effect.sync(() =>
                          metadataProducer.observability.refresh(
                            input.nativeThreadId,
                            codexThreadSettings(
                              "thread/resume",
                              response.model,
                              response.reasoningEffort,
                            ),
                          ),
                        ).pipe(
                          Effect.andThen(
                            updateSubagentSelection(
                              input.nativeThreadId,
                              response.model,
                              response.reasoningEffort,
                              response.serviceTier,
                            ),
                          ),
                        )
                      : Effect.void,
                  ),
                  Effect.ignore,
                  Effect.forkIn(scope),
                );
            }
          });

        const registerSubagentThreads =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly item: CodexCollabAgentToolCallItem;
          }) {
            if (input.item.tool !== "spawnAgent" || input.item.receiverThreadIds.length === 0) {
              return;
            }

            for (const [index, nativeThreadId] of input.item.receiverThreadIds.entries()) {
              const model =
                typeof input.item.model === "string" && input.item.model.length > 0
                  ? input.item.model
                  : null;
              yield* registerSubagentThread({
                context: input.context,
                nativeThreadId,
                nativeItemId: `${input.item.id}:${nativeThreadId}`,
                nativeToolCallId: input.item.id,
                prompt: input.item.prompt ?? "",
                title: null,
                model,
                reasoningEffort: input.item.reasoningEffort,
                ordinal: index + 1,
                emitInitialPrompt: true,
              });
            }
          });

        const registerSubagentActivity =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly context?: ActiveCodexTurnContext;
            readonly item: CodexSubAgentActivityItem;
          }) {
            const registeredSubagents = yield* Ref.get(subagentThreads);
            // A fresh session (server restart, idle release) sees an existing child only as interacted.
            const resumed =
              input.item.kind === "interacted" &&
              !registeredSubagents.has(input.item.agentThreadId);
            if (input.item.kind === "started" || resumed) {
              const context = input.context;
              if (context === undefined) return;
              // A child can message its root, which is never one of its subagents.
              if (
                resumed &&
                context.input.providerThread.nativeThreadRef?.nativeId === input.item.agentThreadId
              )
                return;
              // A message alone does not wake a finished child, so record it once a turn starts.
              if (
                resumed &&
                !(yield* Ref.get(pendingSubagentTurns)).has(input.item.agentThreadId)
              ) {
                messagedSubagents.set(input.item.agentThreadId, { context, item: input.item });
                startingMcpServers.delete(input.item.agentThreadId);
                pendingMcpStartup.delete(input.item.agentThreadId);
                return;
              }
              const ordinal =
                Array.from(registeredSubagents.values()).filter(
                  (subagent) => subagent.parentContext.rootNodeId === context.rootNodeId,
                ).length + 1;
              yield* registerSubagentThread({
                context,
                nativeThreadId: input.item.agentThreadId,
                nativeItemId: `${input.item.id}:${input.item.agentThreadId}`,
                nativeToolCallId: input.item.id,
                prompt: "",
                title: input.item.agentPath,
                model: input.item.model || null,
                reasoningEffort: input.item.reasoningEffort,
                ordinal,
                emitInitialPrompt: false,
                resumed,
              });
              return;
            }

            const subagent = registeredSubagents.get(input.item.agentThreadId);
            if (subagent === undefined) {
              return;
            }

            if (input.item.kind === "interrupted" || input.item.kind === "completed") {
              yield* emitSubagentTaskUpdate({
                subagent,
                status: input.item.kind,
              });
            }
          });

        const updateSubagentStates =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: { readonly item: CodexCollabAgentToolCallItem }) {
            const subagents = yield* Ref.get(subagentThreads);
            for (const [nativeThreadId, state] of Object.entries(input.item.agentsStates)) {
              const subagent = subagents.get(nativeThreadId);
              if (subagent === undefined) {
                continue;
              }
              const statuses = {
                pendingInit: "pending",
                running: "running",
                interrupted: "interrupted",
                completed: "completed",
                errored: "failed",
                shutdown: "cancelled",
                notFound: "failed",
              } as const satisfies Record<
                CodexSchema.V2CollabAgentStatus,
                OrchestrationV2Subagent["status"]
              >;
              const status = statuses[state.status];
              yield* emitSubagentTaskUpdate({
                subagent,
                status,
                ...(state.message === null ? {} : { result: state.message }),
              });
            }
          });

        const resolvePlanId =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveCodexTurnContext, planKey: string) {
            const existing = (yield* Ref.get(planIds)).get(planKey);
            if (existing !== undefined) {
              return existing;
            }
            const planId = yield* idAllocator.allocate.plan({
              threadId: context.projectionThreadId,
              ...(context.projectionRunId === null ? {} : { runId: context.projectionRunId }),
              driver: CODEX_PROVIDER,
            });
            yield* Ref.update(planIds, (current) => {
              const updated = new Map(current);
              updated.set(planKey, planId);
              return updated;
            });
            return planId;
          });

        const resolveCodexAttachment = Effect.fn("CodexAdapter.resolveCodexAttachment")(function* (
          attachment: ChatAttachment,
        ) {
          const attachmentPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          });
          if (attachmentPath === null) {
            return yield* toProtocolError(`Invalid attachment id '${attachment.id}'`);
          }
          const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: `Failed to read attachment '${attachment.id}'.`,
                  reason: "attachment_unreadable",
                  payload: cause,
                }),
            ),
          );
          return {
            type: "image" as const,
            url: `data:${imageMimeTypeFromBytes(bytes) ?? attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
          } satisfies CodexSchema.V2UserInput;
        });

        const codexEncodedAudioBudget = 50 * 1024 * 1024;
        // Codex caps each audio data URL at 50 MiB, `data:audio/wav;base64,` prefix included. Base64 comes
        // in 4-character blocks, so reserving 24 gives the exact boundary for any 21-24 character prefix.
        const codexAudioFileBudget = ((codexEncodedAudioBudget - 24) / 4) * 3;

        // A queued message can outlive the original file size.
        const nativeAudioBytes = Effect.fn("CodexAdapter.nativeAudioBytes")(
          function* (path: string, extension: string, remainingEncodedBytes: number) {
            const file = yield* fileSystem.open(path);
            const size = Number((yield* file.stat).size);
            if (!(yield* isCodexAudio(file, extension, size))) return undefined;
            return {
              size,
              decoded:
                size > remainingEncodedBytes
                  ? size
                  : yield* codexDecodedAudioBytes(file, extension, size),
            };
          },
          Effect.scoped,
          Effect.orElseSucceed(() => undefined),
        );

        const toCodexInput = Effect.fn("CodexAdapter.toCodexInput")(function* (
          turnInput: Pick<
            ProviderAdapter.ProviderAdapterTurnInput | ProviderAdapter.ProviderAdapterSteerInput,
            "message"
          >,
          // Upstream: audio goes natively only to a model that accepts it.
          model?: string,
        ) {
          yield* waitForMentionedPlugin(turnInput.message.text);
          const inputItems: Array<CodexSchema.V2UserInput> = [];
          const text = yield* providerMessageTextWithAttachmentPaths({
            text: codexSkillMentionText(turnInput.message.text),
            attachments: turnInput.message.attachments,
            resolveExtractedTextPath: (path) =>
              DocumentText.resolveExtractedTextPath(path).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              ),
            resolveAttachmentPath: (attachment) =>
              resolveAttachmentPath({ attachmentsDir: serverConfig.attachmentsDir, attachment }),
          });
          if (text.length > 0) {
            inputItems.push({
              type: "text",
              text,
            });
          }
          let sendAudio: boolean | undefined;
          let audioBytes = 0;
          let decodedAudioBytes = 0;
          let oversizedAudio = false;
          for (const attachment of turnInput.message.attachments) {
            if (isProviderNativeImageAttachment(attachment)) {
              inputItems.push(yield* resolveCodexAttachment(attachment));
              continue;
            }
            if (attachment.type !== "file" || model === undefined) continue;
            const extension = attachmentFileExtension(attachment.name);
            if (!codexAudioExtensions.has(extension)) continue;
            sendAudio ??=
              adapterOptions.resolveRuntime === undefined &&
              adapterOptions.models !== undefined &&
              (yield* adapterOptions.models).some(
                (candidate) => candidate.slug === model && candidate.supportsAudioInput,
              );
            if (!sendAudio) continue;
            const path = resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment,
            });
            if (path === null) continue;
            if (
              oversizedAudio ||
              audioBytes > codexEncodedAudioBudget ||
              decodedAudioBytes > codexDecodedAudioBudget
            ) {
              continue;
            }
            const audio = yield* nativeAudioBytes(
              path,
              extension,
              codexEncodedAudioBudget - audioBytes,
            );
            if (audio === undefined) continue;
            oversizedAudio ||= audio.size > codexAudioFileBudget;
            audioBytes += audio.size;
            decodedAudioBytes += audio.decoded;
            inputItems.push({ type: "localAudio", path });
          }
          // Send audio natively only when every clip and the request as a whole fit Codex's limits.
          if (
            oversizedAudio ||
            audioBytes > codexEncodedAudioBudget ||
            decodedAudioBytes > codexDecodedAudioBudget
          ) {
            const withoutAudio = inputItems.filter((item) => item.type !== "localAudio");
            inputItems.length = 0;
            inputItems.push(...withoutAudio);
          }
          if (inputItems.length === 0) {
            return yield* toProtocolError("Turn requires non-empty text or attachments.");
          }
          return inputItems;
        });

        // Reasoning and assistant-text coalescers build these artifacts on every streamed update.
        const buildAgentMessageArtifacts = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          item: {
            readonly id: string;
            readonly text: string;
            readonly attachments?: ReadonlyArray<ChatAttachment>;
            readonly interrupted?: boolean;
            readonly discarded?: boolean;
          },
          completed: boolean,
        ) {
          const updatedAt = yield* DateTime.now;
          const completedAt = completed ? updatedAt : null;
          const status = item.discarded
            ? "cancelled"
            : item.interrupted
              ? "interrupted"
              : completed
                ? "completed"
                : "running";
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            parentNodeId: context.itemParentNodeId,
            rootNodeId: context.rootNodeId,
            kind: "assistant_message",
            status,
            countsForRun: false,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          };
          const message: OrchestrationV2ConversationMessage = {
            createdBy: "agent",
            creationSource: "provider",
            id: messageId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId,
            role: "assistant",
            text: item.text,
            // The stored message owns the file for cleanup. The feed renders the turn item's embed.
            attachments: item.attachments ?? [],
            streaming: !completed,
            createdAt: startedAt,
            updatedAt,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt,
            completedAt,
            updatedAt,
            type: "assistant_message",
            ...(context.messagePhases.has(item.id)
              ? { phase: context.messagePhases.get(item.id) }
              : {}),
            ...(context.asyncMessageIds.has(item.id) ? { delivery: "async" as const } : {}),
            messageId,
            text: item.text,
            streaming: !completed,
          };
          return { node, message, turnItem };
        });

        // Coalesce token bursts to avoid a database write per token.
        const reasoningParts = new Map<
          string,
          { turnId: string; nativeItemId: string; stream: "summary" | "content"; index: number }
        >();
        const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const part = reasoningParts.get(update.itemId);
              if (part === undefined) return;
              const context = yield* awaitActiveTurn(update.turnId);
              if (context === undefined) return;
              const artifacts = yield* buildAgentMessageArtifacts(
                context,
                { id: update.itemId, text: update.text },
                update.completed,
              );
              const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
                update.turnId,
              );
              const { messageId: _messageId, ...item } = artifacts.turnItem;
              const nativeItemRef = codexNativeItemRef(part.nativeItemId);
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: {
                  ...artifacts.node,
                  kind: "reasoning",
                  nativeItemRef,
                  ...(interrupted ? { status: "interrupted" as const } : {}),
                },
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: {
                  ...item,
                  type: "reasoning",
                  nativeItemRef,
                  ...(interrupted ? { status: "interrupted" as const } : {}),
                },
              });
            }),
        });
        const reasoningPartKey = (
          turnId: string,
          nativeItemId: string,
          stream: "summary" | "content",
          index: number,
        ) => {
          const key = JSON.stringify([turnId, nativeItemId, stream, index]);
          reasoningParts.set(key, { turnId, nativeItemId, stream, index });
          return key;
        };
        const appendReasoning = Effect.fn("CodexAdapter.appendReasoning")(function* (
          payload: { turnId: string; itemId: string; delta: string },
          stream: "summary" | "content",
          index: number,
        ) {
          const context = yield* awaitActiveTurn(payload.turnId);
          if (context === undefined || payload.delta.length === 0) return;
          yield* completeProviderRetry(context, yield* DateTime.now);
          const itemId = reasoningPartKey(payload.turnId, payload.itemId, stream, index);
          // Reserve positions before delayed flushes so later tools stay after them.
          yield* resolveItemOrdinal(context, itemId);
          yield* reasoningDeltas.append({ turnId: payload.turnId, itemId, delta: payload.delta });
        });
        const completeReasoning = Effect.fn("CodexAdapter.completeReasoning")(function* (
          turnId: string,
          item: { id: string; summary?: ReadonlyArray<string>; content?: ReadonlyArray<string> },
        ) {
          for (const stream of ["summary", "content"] as const) {
            for (const [index] of (item[stream] ?? []).entries()) {
              reasoningPartKey(turnId, item.id, stream, index);
            }
          }
          for (const [key, part] of reasoningParts) {
            if (part.turnId !== turnId || part.nativeItemId !== item.id) continue;
            const finalText = item[part.stream]?.[part.index];
            yield* reasoningDeltas.complete({
              turnId,
              itemId: key,
              ...(finalText ? { finalText } : {}),
              emitEmpty: false,
            });
            reasoningParts.delete(key);
          }
        });

        const agentMessageDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* awaitActiveTurn(update.turnId);
              if (context === undefined) {
                return;
              }
              const finalAnswerItem =
                !context.asyncMessageIds.has(update.itemId) &&
                context.finalAnswerItemIds.has(update.itemId);
              if (finalAnswerItem && !update.discarded) {
                if (update.completed) {
                  if (isDuplicateFinalAnswer(context, update.itemId, update.text)) return;
                } else if (
                  context.messagePhases.get(update.itemId) === "final_answer" &&
                  (context.completedFinalAnswerTexts.size > 0 ||
                    context.finalAnswerItemIds.values().next().value !== update.itemId)
                ) {
                  return;
                }
              }
              const message = {
                id: update.itemId,
                text: update.text,
                ...(update.discarded ? { discarded: true } : {}),
                interrupted:
                  update.interrupted ||
                  (update.completed &&
                    (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(update.turnId)),
              };
              const artifacts = yield* buildAgentMessageArtifacts(
                context,
                message,
                update.completed,
              );
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              if (update.completed && !update.discarded) {
                yield* emitProviderEvent({
                  type: "message.updated",
                  driver: CODEX_PROVIDER,
                  message: artifacts.message,
                });
              }
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              if (finalAnswerItem && update.completed && !update.discarded && !update.interrupted) {
                imageTurn(update.turnId).answer = message;
                context.completedFinalAnswerTexts.add(update.text);
              }
            }),
        });

        const recordInterruptedSteer = Effect.fnUntraced(function* (
          producer: CodexRuntimeProducer,
          {
            threadId,
            turnId,
            item,
          }: Pick<CodexSchema.V2ItemCompletedNotification, "threadId" | "turnId" | "item">,
        ) {
          if (item.type !== "userMessage") return false;
          const receipt = interruptedSteers.take(
            producer.generation,
            threadId,
            turnId,
            item.clientId,
            (id) => ownsNativeBinding(producer, threadId, id),
          );
          if (!receipt) return false;
          yield* emitProviderEvent(receipt.update, receipt.origin);
          return true;
        });
        const markSteerRecorded = Effect.fn("CodexAdapter.markSteerRecorded")(function* (
          context: ActiveCodexTurnContext,
          clientId: string | null | undefined,
        ) {
          const updates = recordCodexSteers(context, clientId);
          if (updates.some((update) => update.atPromptStart)) {
            // Codex can start the next prompt without completing the streamed answer. Close it
            // before placing the steer, and only deduplicate retries within the same prompt.
            yield* agentMessageDeltas.flushTurn(context.nativeTurnId, (id) => {
              if (context.asyncMessageIds.has(id)) return "skip";
              return id === context.latestAgentMessageId ? "interrupt" : "discard";
            });
            delete context.latestAgentMessageId;
            context.finalAnswerItemIds.clear();
            context.completedFinalAnswerTexts.clear();
          }
          yield* Effect.forEach(updates, (update) => emitProviderEvent(update, context), {
            discard: true,
          });
        });

        const emitSubagentUserMessage =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            context: ActiveCodexTurnContext,
            item: Extract<CodexSchema.V2ThreadItem, { type: "userMessage" }>,
            nativeStartedAt?: DateTime.Utc,
          ) {
            if (context.subagent === null || context.providerTurnOrdinal === 1) {
              return false;
            }
            const text = codexUserMessageText(item.content);
            if (text.length === 0) {
              return false;
            }
            const { ordinal, startedAt } = yield* resolveItemPosition(
              context,
              item.id,
              nativeStartedAt,
            );
            const artifacts = makeSubagentConversationArtifacts({
              senderThreadId: context.subagent.parentContext.projectionThreadId,
              messageId: idAllocator.derive.messageFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: item.id,
              }),
              turnItemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: item.id,
              }),
              threadId: context.projectionThreadId,
              rootNodeId: context.rootNodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              role: "user",
              text,
              ordinal,
              now: startedAt,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CODEX_PROVIDER,
              message: artifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            return true;
          });

        const buildCommandExecutionArtifacts = Effect.fn(
          "CodexAdapter.buildCommandExecutionArtifacts",
        )(function* (
          context: ActiveCodexTurnContext,
          item: Extract<CodexSchema.V2ThreadItem, { type: "commandExecution" }>,
        ) {
          const updatedAt = yield* DateTime.now;
          const status = codexItemStatus(item.status);
          const completedAt = status.completed ? updatedAt : null;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            parentNodeId: context.itemParentNodeId,
            rootNodeId: context.rootNodeId,
            kind: "tool_call",
            status: status.node,
            countsForRun: false,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          };
          const declined = item.status === "declined";
          const autoReviewDenial = declined ? context.autoReviewDenials?.get(item.id) : undefined;
          if (declined) context.autoReviewDenials?.delete(item.id);
          const output =
            autoReviewDenial !== undefined && !item.aggregatedOutput
              ? autoReviewDenial
              : item.aggregatedOutput;
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            parentItemId: null,
            ordinal,
            status: status.turnItem,
            title: null,
            startedAt,
            completedAt,
            updatedAt,
            ...(declined ? { toolNonExecutionKind: "declined" } : {}),
            type: "command_execution",
            input: item.command,
            ...(output === null || output === undefined ? {} : { output }),
            ...(item.exitCode === null || item.exitCode === undefined
              ? {}
              : { exitCode: item.exitCode }),
            // Matches the continuation offered when it completes after the turn.
            ...(context.subagent === null && continuationRequests !== undefined
              ? { completionWake: "always" as const }
              : {}),
          };
          return { node, turnItem };
        });

        const buildFileChangeArtifacts = Effect.fn("CodexAdapter.buildFileChangeArtifacts")(
          function* (
            context: ActiveCodexTurnContext,
            item: Extract<CodexSchema.V2ThreadItem, { type: "fileChange" }>,
            override?: {
              readonly status: "cancelled" | "interrupted" | "failed";
              readonly updatedAt: DateTime.Utc;
            },
          ) {
            const firstChange = item.changes[0];
            if (firstChange === undefined) {
              return null;
            }

            const updatedAt = override?.updatedAt ?? (yield* DateTime.now);
            const status =
              override !== undefined
                ? {
                    completed: true,
                    node: override.status,
                    turnItem: override.status,
                  }
                : codexItemStatus(item.status);
            const completedAt = status.completed ? updatedAt : null;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              parentNodeId: context.itemParentNodeId,
              rootNodeId: context.rootNodeId,
              kind: "tool_call",
              status: status.node,
              countsForRun: false,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              parentItemId: null,
              ordinal,
              status: status.turnItem,
              title: null,
              startedAt,
              completedAt,
              updatedAt,
              ...(item.status === "declined"
                ? { toolNonExecutionKind: "declined" }
                : override?.status === "interrupted" &&
                    context.stoppedAwaitingApprovalItemIds?.has(item.id) === true
                  ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
                  : {}),
              type: "file_change",
              fileName: firstChange.path,
              // A lone added or deleted file's contents can themselves look like a patch.
              diffStr:
                item.changes.length > 1 ||
                (firstChange.kind.type !== "update" && firstChange.diff.length > 0) ||
                (firstChange.kind.type === "update" && Boolean(firstChange.kind.move_path))
                  ? codexFileChangePatch(item.changes)
                  : firstChange.diff,
              changes: item.changes.map((change) => {
                const movePath = change.kind.type === "update" ? change.kind.move_path : undefined;
                return movePath
                  ? { operation: change.kind.type, path: movePath, oldPath: change.path }
                  : { operation: change.kind.type, path: change.path };
              }),
            };
            return { node, turnItem };
          },
        );

        const emitFileChangeArtifacts = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          item: Extract<CodexSchema.V2ThreadItem, { type: "fileChange" }>,
          override?: {
            readonly status: "cancelled" | "interrupted" | "failed";
            readonly updatedAt: DateTime.Utc;
          },
        ) {
          const artifacts = yield* buildFileChangeArtifacts(context, item, override);
          if (artifacts === null) return;
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        const buildWebSearchArtifacts = Effect.fn("CodexAdapter.buildWebSearchArtifacts")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly item: CodexWebSearchItem;
            readonly status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
            readonly updatedAt?: DateTime.Utc;
          }) {
            const updatedAt = input.updatedAt ?? (yield* DateTime.now);
            const completedAt = input.status === "running" ? null : updatedAt;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.item.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.item.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(input.context, input.item.id);
            const patterns = webSearchPatterns(input.item);
            const { status } = input;
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              parentNodeId: input.context.itemParentNodeId,
              rootNodeId: input.context.rootNodeId,
              kind: "tool_call",
              status,
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.item.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              nodeId,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.item.id),
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt,
              completedAt,
              updatedAt,
              type: "web_search",
              ...(patterns.length === 0 ? {} : { patterns: [...patterns] }),
            };
            return { node, turnItem };
          },
        );

        const buildDynamicToolArtifacts = Effect.fn("CodexAdapter.buildDynamicToolArtifacts")(
          function* (context: ActiveCodexTurnContext, item: CodexDynamicToolItem) {
            const updatedAt = yield* DateTime.now;
            const status = codexItemStatus(item.status);
            const completedAt = status.completed ? updatedAt : null;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
            const projection = yield* projectCodexDynamicToolItem(item).pipe(
              Effect.provideService(Digest.Digest, digest),
            );
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              parentNodeId: context.itemParentNodeId,
              rootNodeId: context.rootNodeId,
              kind: "tool_call",
              status: status.node,
              countsForRun: false,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              parentItemId: null,
              ordinal,
              title: projection.title ?? null,
              startedAt,
              completedAt,
              updatedAt,
              type: "dynamic_tool",
              ...projection,
            };
            return { node, turnItem };
          },
        );

        const emitImageGenerationItem = Effect.fn("CodexAdapter.emitImageGenerationItem")(
          function* (
            context: ActiveCodexTurnContext,
            item: Extract<CodexSchema.V2ThreadItem, { type: "imageGeneration" }>,
            completed: boolean,
          ) {
            const cancelled = completed && item.status === "cancelled";
            const failed = item.status === "failed" || item.failure != null;
            const artifacts = yield* buildDynamicToolArtifacts(context, {
              type: "dynamicToolCall",
              id: item.id,
              namespace: "image_gen",
              tool: "imagegen",
              status: completed ? (failed ? "failed" : "completed") : "inProgress",
              arguments: {
                ...(item.revisedPrompt == null ? {} : { prompt: item.revisedPrompt }),
                ...(item.transparentBackground == null
                  ? {}
                  : { transparent_background: item.transparentBackground }),
              },
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: { ...artifacts.node, ...(cancelled ? { status: "cancelled" } : {}) },
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                ...artifacts.turnItem,
                title: "Generate image",
                ...(cancelled ? { status: "cancelled" } : {}),
                ...(completed
                  ? {
                      output: {
                        status: item.status,
                        ...(item.savedPath == null ? {} : { savedPath: item.savedPath }),
                        ...(item.failure == null ? {} : { failure: item.failure }),
                      },
                    }
                  : {}),
              },
            });
          },
        );

        /**
         * The item stays running until then, which keeps the run's event
         * ingestion open past turn/completed; it runs off the notification
         * reader so a slow server cannot stall other events.
         */
        const captureMcpResult = Effect.fn("CodexAdapter.captureMcpResult")(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
          resource: string | CodexSoundClip,
        ) {
          // Registered before it can run, so a turn ending right away sees it.
          const started = yield* Deferred.make<void>();
          const fiber = yield* Deferred.await(started).pipe(
            Effect.andThen(captureMcpResultItem(context, nativeTurnId, item, resource)),
            Effect.onError(() => takePendingMcpCapture(nativeTurnId, item.id)),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          yield* Ref.update(pendingMcpCaptures, (current) => {
            const updated = new Map(current);
            updated.set(
              nativeTurnId,
              new Map(current.get(nativeTurnId) ?? []).set(item.id, { item, fiber }),
            );
            return updated;
          });
          yield* clearRunningDynamicTool(nativeTurnId, item.id);
          yield* Deferred.succeed(started, undefined);
        });

        const captureMcpResultItem = (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
          resource: string | CodexSoundClip,
        ) =>
          // Only reads and storage are cancellable; remove partial writes. Once stored, attach the file or delete it if the item settled.
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const audio =
                typeof resource === "string"
                  ? undefined
                  : yield* restore(
                      saveCodexSound(
                        resource,
                        serverConfig.attachmentsDir,
                        context.projectionThreadId,
                      ).pipe(
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        Effect.provide(FetchHttpClient.layer),
                      ),
                    );
              const reference =
                typeof resource === "string" && item.result != null && item.error == null
                  ? yield* restore(
                      getNativeThreadId(context.providerThread).pipe(
                        Effect.flatMap((threadId) =>
                          client.request("mcpServer/resource/read", {
                            threadId,
                            server: item.server,
                            uri: resource,
                          }),
                        ),
                        Effect.timeout(MCP_APP_CAPTURE_TIMEOUT),
                        Effect.flatMap((response) =>
                          snapshotMcpApp({
                            attachmentsDir: serverConfig.attachmentsDir,
                            threadId: context.projectionThreadId,
                            server: item.server,
                            tool: item.tool,
                            resourceUri: resource,
                            contents: response.contents,
                          }),
                        ),
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        // Convert failures and defects to plain tool rows; only interruption ends the capture fiber.
                        Effect.catchCauseIf(
                          (cause) => !Cause.hasInterruptsOnly(cause),
                          (cause) =>
                            Effect.logWarning(
                              "Failed to capture an MCP app; showing a plain tool row.",
                              {
                                server: item.server,
                                tool: item.tool,
                                resourceUri: resource,
                                cause,
                              },
                            ).pipe(Effect.as(undefined)),
                        ),
                        Effect.orDie,
                      ),
                    )
                  : undefined;
              const artifacts = yield* buildDynamicToolArtifacts(
                context,
                typeof resource !== "string" && !audio
                  ? codexSoundDeliveryFailure(item, "save")
                  : item,
              );
              const turnItem =
                reference === undefined || artifacts.turnItem.type !== "dynamic_tool"
                  ? artifacts.turnItem
                  : {
                      ...artifacts.turnItem,
                      output: {
                        [MCP_APP_OUTPUT_KEY]: reference,
                        result:
                          item.status === "failed"
                            ? { ...item.result, isError: true }
                            : item.result,
                      },
                    };
              const clip =
                audio &&
                (yield* buildAgentMessageArtifacts(
                  context,
                  {
                    id: `generated-audio-message:${item.id}`,
                    text: generatedMediaEmbed(audio.path, audio.attachment.name),
                    attachments: [audio.attachment],
                  },
                  true,
                ));
              if (
                !(yield* takePendingMcpCapture(
                  nativeTurnId,
                  item.id,
                  {
                    node: artifacts.node,
                    turnItem,
                  },
                  clip,
                ))
              ) {
                const attachmentId = audio?.attachment.id ?? reference?.attachmentId;
                if (attachmentId !== undefined) {
                  const filePath = resolveAttachmentPathById({
                    attachmentsDir: serverConfig.attachmentsDir,
                    attachmentId,
                  });
                  if (filePath !== null) {
                    yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);
                  }
                }
                return;
              }
              if ((yield* Ref.get(settledTurns)).has(nativeTurnId)) {
                yield* releaseSettledTurnIfIdle(nativeTurnId);
              }
            }),
          );

        const terminalizeMcpCaptures = Effect.fn("CodexAdapter.terminalizeMcpCaptures")(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
        ) {
          const captures = (yield* Ref.get(pendingMcpCaptures)).get(nativeTurnId);
          if (captures === undefined) return;
          for (const { item, fiber } of captures.values()) {
            const artifacts = yield* buildDynamicToolArtifacts(
              context,
              isCodexSoundTool(item) ? codexSoundDeliveryFailure(item, "turn-ended") : item,
            );
            if (yield* takePendingMcpCapture(nativeTurnId, item.id, artifacts)) {
              yield* Fiber.interrupt(fiber);
            }
          }
        });

        // The plan coalescer builds these artifacts on every streamed update.
        const buildProposedPlanArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeItemId: string;
          readonly status: OrchestrationV2PlanArtifact["status"];
          readonly markdown: string;
          readonly completed?: boolean;
          readonly interrupted?: boolean;
        }) {
          const updatedAt = yield* DateTime.now;
          const ended = input.completed === true || input.interrupted === true;
          const lifecycle =
            input.interrupted === true ? "interrupted" : ended ? "completed" : "running";
          const completedAt = ended ? updatedAt : null;
          const planId = yield* resolvePlanId(input.context, input.nativeItemId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const { ordinal, startedAt } = yield* resolveItemPosition(
            input.context,
            input.nativeItemId,
          );
          const plan: OrchestrationV2PlanArtifact = {
            id: planId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            nodeId,
            kind: "proposed_plan",
            status: input.status,
            markdown: input.markdown,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            parentNodeId: input.context.itemParentNodeId,
            rootNodeId: input.context.rootNodeId,
            kind: "plan",
            status: lifecycle,
            countsForRun: false,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            nodeId,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            parentItemId: null,
            ordinal,
            status: lifecycle,
            title: null,
            startedAt,
            completedAt,
            updatedAt,
            type: "proposed_plan",
            planId,
            markdown: input.markdown,
            streaming: !ended,
          };
          return { node, plan, turnItem };
        });

        const planDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const resolved = yield* resolveItemEventContext(update.turnId);
              if (resolved === undefined) return;
              const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
                update.turnId,
              );
              const artifacts = yield* buildProposedPlanArtifacts({
                context: resolved.context,
                nativeItemId: update.itemId,
                // A finished proposal stays active until Implement consumes it.
                status: "active",
                markdown: update.text,
                completed: update.completed && !interrupted,
                interrupted: update.completed && interrupted,
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "plan.updated",
                driver: CODEX_PROVIDER,
                plan: artifacts.plan,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
            }, Effect.orDie),
        });

        const buildTodoListArtifacts = Effect.fn("CodexAdapter.buildTodoListArtifacts")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly nativeItemId: string;
            readonly status: OrchestrationV2PlanArtifact["status"];
            readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
            readonly explanation?: string;
            readonly completed?: boolean;
          }) {
            const updatedAt = yield* DateTime.now;
            const completedAt = input.completed === true ? updatedAt : null;
            const planId = yield* resolvePlanId(input.context, input.nativeItemId);
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(
              input.context,
              input.nativeItemId,
            );
            const plan: OrchestrationV2PlanArtifact = {
              id: planId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              nodeId,
              kind: "todo_list",
              status: input.status,
              steps: [...input.steps],
              ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
            };
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              parentNodeId: input.context.itemParentNodeId,
              rootNodeId: input.context.rootNodeId,
              kind: "todo_list",
              status: input.completed === true ? "completed" : "running",
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.nativeItemId),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              nodeId,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.nativeItemId),
              parentItemId: null,
              ordinal,
              status: input.completed === true ? "completed" : "running",
              title: null,
              startedAt,
              completedAt,
              updatedAt,
              type: "todo_list",
              planId,
              steps: [...input.steps],
              ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
            };
            return { node, plan, turnItem };
          },
        );

        const buildApprovalRequestArtifacts = Effect.fn(
          "CodexAdapter.buildApprovalRequestArtifacts",
        )(function* (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly requestKind: ProviderRequestKind;
          readonly prompt?: string | null;
          readonly reason?: string | null | undefined;
          readonly appName?: string;
          readonly pushHooks?: ProviderApprovalPushHooks | undefined;
          readonly options?: ReadonlyArray<ProviderApprovalOption>;
        }) {
          const createdAt = yield* DateTime.now;
          const reason = trimText(input.reason);
          const { owner, subagent } = approvalOwnerCodexTurn(input.context);
          const parentNodeId =
            subagent?.subagentNodeId ??
            idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
          const ordinal = yield* resolveItemOrdinal(
            owner,
            `${input.nativeItemId}:approval:${input.nativeRequestId}`,
          );
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CODEX_PROVIDER,
            providerTurnId: owner.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const providerSessionId = owner.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* toProtocolError(
              `Provider thread ${owner.providerThread.id} is missing a provider session id.`,
            );
          }
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: owner.projectionThreadId,
            runId: owner.projectionRunId,
            parentNodeId,
            rootNodeId: owner.rootNodeId,
            kind: "approval_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: owner.providerThread.id,
            providerTurnId: owner.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: owner.providerTurnId,
            nativeRequestRef: {
              driver: CODEX_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: input.requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
            },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: owner.projectionThreadId,
            runId: owner.projectionRunId,
            nodeId,
            providerThreadId: owner.providerThread.id,
            providerTurnId: owner.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            type: "approval_request",
            requestId,
            requestKind: input.requestKind,
            ...(input.prompt === null || input.prompt === undefined
              ? {}
              : { prompt: input.prompt }),
            ...(reason === undefined ? {} : { reason }),
            ...(input.appName === undefined ? {} : { appName: input.appName }),
            ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
            ...(input.options === undefined ? {} : { options: input.options }),
          };
          return { node, request, turnItem };
        });

        const buildUserInputRequestArtifacts = Effect.fn(
          "CodexAdapter.buildUserInputRequestArtifacts",
        )(function* (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly questions: ReadonlyArray<CodexSchema.ToolRequestUserInputQuestion>;
          readonly responseMode?: "message";
        }) {
          const createdAt = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CODEX_PROVIDER,
            providerTurnId: input.context.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const providerSessionId = input.context.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* toProtocolError(
              `Provider thread ${input.context.providerThread.id} is missing a provider session id.`,
            );
          }
          const nativeQuestionIds = new Map(
            input.questions.map((question, index) => [
              nonEmptyText(question.id, `question-${index + 1}`),
              question.id,
            ]),
          );
          const questions = input.questions.map((question, index) => ({
            id: nonEmptyText(question.id, `question-${index + 1}`),
            header: nonEmptyText(question.header, "Question"),
            question: nonEmptyText(question.question, "Choose an answer."),
            options:
              question.options?.map((option, optionIndex) => ({
                label: nonEmptyText(option.label, `Option ${optionIndex + 1}`),
                description: nonEmptyText(option.description, option.label),
              })) ?? [],
          }));
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            parentNodeId: input.context.itemParentNodeId,
            rootNodeId: input.context.rootNodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: input.context.providerTurnId,
            nativeRequestRef: {
              driver: CODEX_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: "user_input",
            status: "pending",
            responseCapability:
              input.responseMode === "message"
                ? { type: "message" }
                : { type: "live", providerSessionId },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            nodeId,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            type: "user_input_request",
            requestId,
            questions,
            ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
          };
          return { node, request, turnItem, nativeQuestionIds };
        });

        yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
          Effect.gen(function* () {
            if (payload.delta.length === 0) return;
            const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
            if (context !== undefined) {
              yield* completeProviderRetry(context, yield* DateTime.now);
              // Whitespace alone shows nothing, so it must not supersede a reply that showed text.
              if (!context.asyncMessageIds.has(payload.itemId) && payload.delta.trim().length > 0) {
                context.latestAgentMessageId = payload.itemId;
              }
            }
            yield* agentMessageDeltas.append({
              turnId: payload.turnId,
              itemId: payload.itemId,
              delta: payload.delta,
            });
          }),
        );

        yield* client.handleServerNotification("item/commandExecution/outputDelta", (payload) =>
          Effect.gen(function* () {
            // Background commands emit deltas after settlement; item/started already registered their turn.
            const context =
              (yield* Ref.get(activeTurns)).get(payload.turnId) ??
              (yield* Ref.get(settledTurns)).get(payload.turnId);
            if (context === undefined) return;
            yield* emitProviderEvent(
              {
                type: "command_output.delta",
                driver: CODEX_PROVIDER,
                threadId: context.projectionThreadId,
                itemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CODEX_PROVIDER,
                  nativeItemId: payload.itemId,
                }),
                chunk: payload.delta,
              },
              context,
            );
          }),
        );

        yield* client.handleServerNotification("item/reasoning/summaryTextDelta", (payload) =>
          appendReasoning(payload, "summary", payload.summaryIndex),
        );
        yield* client.handleServerNotification("item/reasoning/textDelta", (payload) =>
          appendReasoning(payload, "content", payload.contentIndex),
        );

        yield* client.handleServerNotification("item/plan/delta", (payload) =>
          Effect.gen(function* () {
            if (payload.delta.length === 0) return;
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }
            yield* completeProviderRetry(context, yield* DateTime.now);
            yield* planDeltas.append({
              turnId: payload.turnId,
              itemId: payload.itemId,
              delta: payload.delta,
            });
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerNotification("turn/plan/updated", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }
            const explanation = trimText(payload.explanation);
            if (payload.plan.length > 0 || explanation !== undefined) {
              yield* completeProviderRetry(context, yield* DateTime.now);
            }
            const steps = payload.plan.map((step, index) => ({
              id: `step-${index + 1}`,
              text: nonEmptyText(step.step, `Step ${index + 1}`),
              status: codexPlanStepStatus(step.status),
            }));
            const artifacts = yield* buildTodoListArtifacts({
              context,
              nativeItemId: `turn-plan:${payload.turnId}`,
              status: "active",
              // Each update is a complete snapshot; nothing later completes the item.
              completed: true,
              ...(explanation === undefined ? {} : { explanation }),
              steps,
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "plan.updated",
              driver: CODEX_PROVIDER,
              plan: artifacts.plan,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerNotification("account/rateLimits/updated", (payload) =>
          Effect.gen(function* () {
            const previous = yield* Ref.getAndUpdate(rateLimitSnapshot, (previous) =>
              mergeCodexRateLimits(previous, payload.rateLimits),
            );
            const snapshot = yield* Ref.get(rateLimitSnapshot);
            for (const item of (yield* Ref.get(limitedTurnItems)).values()) {
              const resetAt = failureResetAt(item.failure, snapshot);
              if (resetAt === null || item.failure.resetAt != null) continue;
              const updated = {
                ...item,
                updatedAt: yield* DateTime.now,
                failure: { ...item.failure, resetAt },
              };
              yield* Ref.update(limitedTurnItems, (current) =>
                new Map(current).set(item.providerThreadId!, updated),
              );
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: updated,
              });
            }
            const update = codexRateLimitsToUpdate(payload.rateLimits, previous);
            // A running app-server can still report the previous login's allowance.
            if (update && adapterOptions.onUsageLimits && isUsageLoginCurrent()) {
              const checkedAt = DateTime.formatIso(yield* DateTime.now);
              yield* adapterOptions.onUsageLimits({ ...update, checkedAt });
            }
          }).pipe(Effect.orDie),
        );

        // A run's first request can 429 before Codex pushes a codex snapshot.
        const readUsageLimitReset = Effect.gen(function* () {
          const sent = yield* Ref.get(rateLimitSnapshot);
          const response = yield* client
            .request("account/rateLimits/read", null)
            .pipe(Effect.timeout("10 seconds"));
          const read = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
          // A notification that landed during the read is newer than it.
          yield* Ref.update(rateLimitSnapshot, (current) =>
            current === sent ? mergeCodexRateLimits(current, read) : current,
          );
        }).pipe(
          // The terminal waits on this read, so no failure may skip it; interruption ends both.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.logWarning("orchestration-v2.codex-usage-limit-reset-read-failed", { cause }),
          ),
        );

        yield* client.handleServerNotification("thread/tokenUsage/updated", (payload) =>
          Effect.gen(function* () {
            const maintenanceBinding = {
              runtimeGeneration: ((yield* CodexProducerContext) ?? currentProducer).generation,
              nativeThreadId: payload.threadId,
            };
            if (handoffCompaction.ownsTurn(maintenanceBinding, payload.turnId)) {
              yield* handoffCompaction.usage(maintenanceBinding, payload.turnId, {
                usedTokens: payload.tokenUsage.last.totalTokens,
                ...(payload.tokenUsage.modelContextWindow == null
                  ? {}
                  : { maxTokens: payload.tokenUsage.modelContextWindow }),
              });
              return;
            }
            accumulateCodexTurnTokenUsage(
              usageStateForThread(payload.threadId),
              payload.turnId,
              payload.tokenUsage,
            );
            // Never wait for the turn here: one reader serves every thread on this app-server,
            // and a resumed conversation can replay usage for a turn that never becomes active.
            const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
            if (context === undefined) {
              return;
            }
            const tokenUsage = codexProviderTurnTokenUsage(
              payload.tokenUsage,
              DateTime.formatIso(yield* DateTime.now),
            );
            context.latestContextUsage = tokenUsage;
            yield* emitProviderEvent({
              type: "provider_turn.updated",
              driver: CODEX_PROVIDER,
              threadId: context.projectionThreadId,
              providerTurn: {
                id: context.providerTurnId,
                providerThreadId: context.providerThread.id,
                nodeId: context.providerNodeId,
                runAttemptId: context.subagent === null ? context.input.attemptId : null,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: payload.turnId,
                  strength: "strong",
                },
                ordinal: context.providerTurnOrdinal,
                status: "running",
                startedAt: context.startedAt,
                completedAt: null,
                tokenUsage,
              },
            });
          }).pipe(Effect.orDie),
        );

        const tierObservations = new Map<
          string,
          {
            producer: CodexRuntimeProducer;
            tier: string;
            observed: string | null;
            reported: Deferred.Deferred<void>;
          }
        >();
        yield* client.handleServerNotification("thread/settings/updated", (payload) =>
          Effect.gen(function* () {
            const producer = yield* CodexProducerContext;
            if (producer === undefined) return;
            const { model, effort, serviceTier } = payload.threadSettings;
            const updated = producer.observability.refresh(
              payload.threadId,
              codexThreadSettings("thread/settings/updated", model, effort),
            );
            const pending = tierObservations.get(payload.threadId);
            yield* updateSubagentSelection(payload.threadId, model, effort, serviceTier);
            const thread = producer.bindings.get(payload.threadId);
            if (updated && thread?.runtimeIdentity !== undefined) {
              const binding = runtimeBinding(thread, producer.generation);
              if (binding !== undefined)
                yield* emitProviderEvent({
                  type: "runtime_identity.observed",
                  driver: CODEX_PROVIDER,
                  binding,
                  requested: thread.runtimeIdentity.requested,
                  observed: producer.observability.withSettings(
                    payload.threadId,
                    thread.runtimeIdentity.observed,
                  ),
                });
            }
            if (pending !== undefined && pending.producer === producer) {
              pending.observed = serviceTier ?? null;
              if (pending.tier === pending.observed)
                yield* Deferred.succeed(pending.reported, undefined);
            }
          }),
        );
        yield* client.handleServerNotification("model/rerouted", (payload) =>
          Effect.gen(function* () {
            const producer = yield* CodexProducerContext;
            if (producer === undefined) return;
            producer.observability.reroute(payload.threadId, payload.turnId, payload.toModel);
            yield* updateSubagentSelection(payload.threadId, payload.toModel);
            const thread = producer.bindings.get(payload.threadId);
            const binding =
              thread === undefined ? undefined : runtimeBinding(thread, producer.generation);
            if (binding === undefined || thread?.runtimeIdentity === undefined) {
              producer.pendingReroutes.set(
                payload.threadId,
                [...(producer.pendingReroutes.get(payload.threadId) ?? []), payload.toModel].slice(
                  -32,
                ),
              );
              return;
            }
            yield* emitProviderEvent({
              type: "runtime_identity.observed",
              driver: CODEX_PROVIDER,
              binding,
              requested: thread.runtimeIdentity.requested,
              observed: {
                ...producer.observability.withSettings(
                  payload.threadId,
                  thread.runtimeIdentity.observed,
                ),
                model: {
                  status: "observed",
                  value: payload.toModel,
                  sourceEvent: "model/rerouted",
                },
              },
            });
          }),
        );

        yield* client.handleServerNotification("mcpServer/startupStatus/updated", (payload) =>
          Effect.gen(function* () {
            if (payload.threadId == null) return;
            if (
              messagedSubagents.has(payload.threadId) ||
              (yield* Ref.get(subagentThreads)).has(payload.threadId)
            )
              return;
            const starting = startingMcpServers.get(payload.threadId) ?? new Set<string>();
            if (payload.status === "starting") starting.add(payload.name);
            else starting.delete(payload.name);
            const context = yield* findActiveTurnByNativeThreadId(payload.threadId);
            if (starting.size === 0 || context !== undefined)
              startingMcpServers.delete(payload.threadId);
            else startingMcpServers.set(payload.threadId, starting);
            yield* reportStartupPhase();
            if (CODEX_T3_MCP_SERVERS.has(payload.name)) return;
            if (mcpStartupLoads.get(payload.threadId)?.ended) return;
            beginMcpStartupLoad(payload.threadId);
            const pending =
              pendingMcpStartup.get(payload.threadId) ?? new Map<string, boolean | null>();
            if (payload.status !== "failed" && payload.status !== "ready") {
              pending.delete(payload.name);
              if (!pending.size) pendingMcpStartup.delete(payload.threadId);
              return;
            }
            pending.set(
              payload.name,
              payload.status === "failed" ? codexMcpStartupNeedsSignIn(payload) : null,
            );
            pendingMcpStartup.set(payload.threadId, pending);
            yield* reportMcpStartup(payload.threadId);
          }),
        );

        yield* client.handleServerNotification("mcpServer/oauthLogin/completed", (payload) =>
          Effect.gen(function* () {
            const signIn = mcpSignIns.get(payload.name);
            const producer = yield* CodexProducerContext;
            if (signIn !== undefined && signIn.producer === producer)
              yield* Deferred.succeed(signIn.succeeded, payload.success);
          }),
        );

        yield* client.handleServerNotification("hook/completed", (payload) =>
          Effect.gen(function* () {
            if (payload.turnId == null) return;
            const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
            if (context?.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
            const entryText = (kind: string) =>
              payload.run.entries
                .filter((entry) => entry.kind === kind)
                .map((entry) => terminalOutputPlainText(entry.text).trim())
                .filter(Boolean)
                .join("\n");
            const source = payload.run.source === undefined ? "" : ` (${payload.run.source})`;
            const hookLabel = `${payload.run.eventName} hook${source}`;
            const warning = entryText("warning");
            if (warning) {
              // run.id names the handler, not the run, so a hook firing twice in a turn needs its own item.
              const nativeItemId = `hook-warning:${context.providerTurnId}:${payload.run.id}:${context.itemPositions.size}`;
              yield* emitSystemNotice(context, nativeItemId, hookLabel, warning);
            }
            if (payload.run.status !== "stopped") return;
            const reason = entryText("stop");
            if (!reason) return;
            context.hookStopReason = `${hookLabel}: ${reason}`;
          }),
        );

        const nativeSuccessorAdmitted = Effect.fnUntraced(function* (
          turnInput: ProviderAdapterTurnInput,
          producer: CodexRuntimeProducer,
        ) {
          const binding = runtimeBinding(turnInput.providerThread, producer.generation);
          if (turnInput.nativeCreationGuard !== undefined || binding === undefined) return false;
          // Codex started this turn under an existing run. Its original start claim may
          // already be settled, so revalidate that exact run, attempt, and native binding.
          const admitted = yield* (turnInput.revalidateStartAdmission ?? Effect.void).pipe(
            Effect.provideService(CurrentStartedTurnContinuation, {
              runId: turnInput.runId,
              attemptId: turnInput.attemptId,
              binding,
            }),
            Effect.exit,
          );
          return (
            Exit.isSuccess(admitted) &&
            producer.active &&
            producer === currentProducer &&
            !capacityScopeClosed &&
            !hasUnknownNativeStart()
          );
        });
        const stopRejectedSuccessor = (
          producer: CodexRuntimeProducer,
          nativeThreadId: string,
          nativeTurnId: string,
        ) =>
          producer.client
            .request("thread/goal/set", { threadId: nativeThreadId, status: "paused" })
            .pipe(
              Effect.timeout("3 seconds"),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.codex-successor-goal-pause-unconfirmed", {
                  cause,
                }),
              ),
              Effect.andThen(
                producer.client.request("turn/interrupt", {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                }),
              ),
              Effect.timeout("6 seconds"),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.codex-successor-interrupt-unconfirmed", {
                  cause,
                }),
              ),
              Effect.forkIn(producer.scope, { startImmediately: true }),
            );

        yield* client.handleServerNotification("turn/started", (payload) =>
          Effect.gen(function* () {
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            const binding = {
              runtimeGeneration: producer.generation,
              nativeThreadId: payload.threadId,
            };
            if (handoffCompaction.ownsTurn(binding, payload.turn.id)) return;
            const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
            if (context !== undefined) {
              if (context.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
              if (context.nativeStartReady !== undefined) {
                yield* Deferred.succeed(context.nativeStartReady, undefined);
              }
              return;
            }
            const request = capacityByThread.get(payload.threadId);
            // Jones: Codex can start its own goal successor while a capacity retry
            // waits. Adopt it as that retry's continuation instead of sending a start.
            const sleepingRetry = sleepingCapacityRetries.get(payload.threadId);
            const admittedRetry =
              request?.continuationOf !== undefined &&
              canAdoptUnsentCapacityStart(request) &&
              capacityContinuations.get(payload.threadId)?.context === request.continuationOf
                ? request
                : undefined;
            if (
              request !== undefined &&
              (sleepingRetry !== undefined || admittedRetry !== undefined) &&
              currentCapacityBinding(request) &&
              goalsByNativeThread.get(payload.threadId)?.status === "active" &&
              !hasGoalStop(payload.threadId)
            ) {
              const continuity = yield* bindContinuity(request.input, producer);
              let successor = admittedRetry;
              if (
                sleepingRetry !== undefined &&
                sleepingCapacityRetries.get(payload.threadId) === sleepingRetry &&
                currentCapacityBinding(request)
              ) {
                const failed = sleepingRetry.terminal.context;
                sleepingCapacityRetries.delete(payload.threadId);
                if (
                  (yield* Ref.get(activeTurns)).get(failed.nativeTurnId) === failed &&
                  !(yield* Ref.get(interruptingNativeTurns)).has(failed.nativeTurnId)
                ) {
                  capacityContinuations.set(payload.threadId, {
                    context: failed,
                    retry: sleepingRetry.retry,
                  });
                  yield* finalizeCodexTurn({ ...sleepingRetry.terminal, continueRun: true });
                  successor = makeCapacityContinuationRequest(request, failed);
                }
              }
              if (successor !== undefined && canAdoptUnsentCapacityStart(successor)) {
                reduceCapacity(successor, {
                  type: "startAcknowledged",
                  retryOrdinal: successor.state.retryOrdinal,
                  nativeTurnId: payload.turn.id,
                });
                if (
                  successor.state.phase === "running" &&
                  successor.state.nativeTurnId === payload.turn.id
                ) {
                  const continuationAllowed =
                    (yield* nativeSuccessorAdmitted(successor.input, producer)) &&
                    (continuity === undefined || (yield* continuity.checkContinuation));
                  capacityByTurn.set(payload.turn.id, successor);
                  yield* registerRootTurn({
                    turnInput: successor.input,
                    continuationAllowed,
                    nativeTurnId: payload.turn.id,
                    startedAt: codexTimestamp(payload.turn.startedAt),
                  });
                  if (!continuationAllowed)
                    yield* (
                      continuity
                        ?.hold(payload.turn.id)
                        .pipe(Effect.forkIn(producer.scope, { startImmediately: true })) ??
                      stopRejectedSuccessor(producer, payload.threadId, payload.turn.id).pipe(
                        Effect.asVoid,
                      )
                    );
                  return;
                }
              }
            }
            if (request !== undefined && request.state.phase === "awaiting_start") {
              if (
                request.earlyStarts.size +
                  request.earlyErrors.size +
                  request.earlyCompletions.size >=
                32
              ) {
                yield* finishUnknownCapacityStart(request);
              } else {
                request.earlyStarts.set(payload.turn.id, payload);
              }
              return;
            }
            const pendingRootTurn = (yield* Ref.get(pendingRootTurns)).get(payload.threadId);
            if (hasUnknownNativeStart() && pendingRootTurn !== undefined) return;
            // A turn that starts before the run's turn/start is sent is not the run's turn.
            if (pendingRootTurn !== undefined && pendingRootTurn.startSent !== false) {
              yield* registerRootTurn({
                ...pendingRootTurn,
                nativeTurnId: payload.turn.id,
                startedAt: codexTimestamp(payload.turn.startedAt),
              });
              return;
            }
            const goalHold = goalHolds.get(payload.threadId);
            if (
              goalHold !== undefined &&
              (goalHold.capacityContinuation === undefined ||
                goalHold.capacityContinuation.runtimeGeneration === currentProducer.generation) &&
              !capacityScopeClosed &&
              !hasUnknownNativeStart() &&
              !hasGoalStop(payload.threadId)
            ) {
              const continuity = yield* bindContinuity(goalHold.context.input, producer);
              // Steers read the hold outside the terminalization permit. Keep it visible
              // until the successor is registered and the run points to its new turn.
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver: CODEX_PROVIDER,
                threadId: goalHold.context.projectionThreadId,
                providerTurn: goalHold.completedTurn,
              });
              const continuationAllowed =
                (yield* nativeSuccessorAdmitted(goalHold.context.input, producer)) &&
                (continuity === undefined || (yield* continuity.checkContinuation));
              const next = yield* registerRootTurn({
                continuationAllowed,
                turnInput: {
                  ...goalHold.context.input,
                  providerTurnOrdinal: goalHold.completedTurn.ordinal + 1,
                },
                nativeTurnId: payload.turn.id,
                startedAt: codexTimestamp(payload.turn.startedAt),
              });
              const lateInterrupt = goalHold.context.lateInterruptRetryAttempt;
              if (lateInterrupt !== undefined) next.lateInterruptRetryAttempt = lateInterrupt;
              if (goalHold.context.modelOutputSinceLateInterrupt) {
                next.modelOutputSinceLateInterrupt = true;
              }
              const goalRun = continuedRuns.get(goalHold.context.providerTurnId) ?? [
                goalHold.context,
              ];
              // An observed native goal successor stays in its captured run,
              // with the original effective parameters and a fresh capacity budget.
              // It is already running; this ownership does not send another prompt.
              if (goalHold.capacityContinuation !== undefined) {
                const capacity = makeCapacityRequest(
                  next.input,
                  goalHold.capacityContinuation.params,
                  payload.threadId,
                  goalHold.capacityContinuation.runtimeGeneration,
                );
                reduceCapacity(capacity, {
                  type: "startAcknowledged",
                  retryOrdinal: 0,
                  nativeTurnId: payload.turn.id,
                });
                capacityByThread.set(payload.threadId, capacity);
                capacityByTurn.set(payload.turn.id, capacity);
              }
              goalRun.push(next);
              continuedRuns.set(goalHold.context.providerTurnId, goalRun);
              continuedRuns.set(next.providerTurnId, goalRun);
              goalHolds.delete(payload.threadId);
              yield* Deferred.succeed(goalHold.next, next);
              if (!continuationAllowed)
                yield* (
                  continuity
                    ?.hold(payload.turn.id)
                    .pipe(Effect.forkIn(producer.scope, { startImmediately: true })) ??
                  stopRejectedSuccessor(producer, payload.threadId, payload.turn.id).pipe(
                    Effect.asVoid,
                  )
                );
              return;
            }
            // Pause orphan goal turns so they cannot work without an owning run.
            if (
              rootProviderThreads.has(payload.threadId) &&
              (goalsByNativeThread.get(payload.threadId)?.status === "active" ||
                hasGoalStop(payload.threadId))
            ) {
              yield* Effect.logWarning("orchestration-v2.codex-goal-turn-without-run", {
                nativeThreadId: payload.threadId,
                nativeTurnId: payload.turn.id,
              });
              const continuity = continuityByThread.get(payload.threadId);
              if (continuity?.producer === producer && continuity.recovery.held) {
                yield* continuity.recovery
                  .hold(payload.turn.id)
                  .pipe(Effect.forkIn(producer.scope, { startImmediately: true }));
                return;
              }
              // After a restart the cut-off run's turn continues the goal, so only a Stop pauses it.
              const load = restartLoads.get(payload.threadId);
              const endedLoad = load?.ended === true ? load : undefined;
              const keepsGoal =
                load !== undefined && endedLoad === undefined && !hasGoalStop(payload.threadId);
              // This turn shows that Codex accepted a load whose run already ended.
              if (endedLoad !== undefined) endedLoad.loaded = true;
              // Codex runs one turn on a thread at a time, so an earlier orphan turn has ended.
              yield* endOrphanTurn(payload.threadId);
              orphanTurns.set(payload.threadId, {
                nativeTurnId: payload.turn.id,
                ended: yield* Deferred.make<void>(),
              });
              yield* (
                keepsGoal
                  ? Effect.void
                  : endedLoad !== undefined
                    ? endRestartLoad(payload.threadId, endedLoad, true)
                    : client
                        .request("thread/goal/set", {
                          threadId: payload.threadId,
                          status: "paused",
                        })
                        .pipe(
                          Effect.catch((cause) =>
                            Effect.logWarning("orchestration-v2.codex-goal-pause-failed", {
                              cause,
                            }),
                          ),
                        )
              ).pipe(
                Effect.andThen(
                  requestTurnInterrupt({
                    threadId: payload.threadId,
                    turnId: payload.turn.id,
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.codex-goal-turn-stop-failed", { cause }),
                ),
                Effect.forkIn(scope),
              );

              return;
            }
            yield* rememberSubagentTurnStarted({
              nativeThreadId: payload.threadId,
              nativeTurnId: payload.turn.id,
              startedAt: codexTimestamp(payload.turn.startedAt),
            });
          }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
        );

        yield* client.handleServerNotification("thread/goal/updated", (payload) =>
          Effect.gen(function* () {
            const limitedTurnId = limitedGoals.takeAwaited(
              payload.threadId,
              (yield* CodexProducerContext) ?? currentProducer,
            );
            recordNativeGoal(payload.threadId, providerGoalFromCodex(payload.goal));
            yield* emitGoalUpdate(payload.threadId);
            if (limitedTurnId !== undefined)
              yield* (
                adapterOptions.failoverEvidence?.goals?.limitReported(
                  payload.threadId,
                  limitedTurnId,
                  CodexGoalRestart.revisionOf(payload.goal),
                ) ?? Effect.void
              );
            if (payload.goal.status !== "active") yield* releaseGoalHold(payload.threadId);
          }).pipe(turnTerminalizationPermit.withPermits(1)),
        );
        yield* client.handleServerNotification("thread/goal/cleared", (payload) =>
          Effect.gen(function* () {
            recordNativeGoal(payload.threadId, null);
            yield* emitGoalUpdate(payload.threadId);
            yield* releaseGoalHold(payload.threadId);
          }).pipe(turnTerminalizationPermit.withPermits(1)),
        );

        const handleNativeError = Effect.fn("CodexAdapter.handleNativeError")(
          (payload: CodexSchema.V2ErrorNotification): Effect.Effect<void> =>
            Effect.gen(function* () {
              const request =
                capacityByTurn.get(payload.turnId) ?? capacityByThread.get(payload.threadId);
              if (
                request !== undefined &&
                request.state.binding.nativeThreadId === payload.threadId &&
                request.state.phase === "awaiting_start"
              ) {
                if (
                  request.earlyStarts.size +
                    request.earlyErrors.size +
                    request.earlyCompletions.size >=
                  32
                ) {
                  yield* finishUnknownCapacityStart(request);
                } else {
                  request.earlyErrors.set(payload.turnId, payload);
                }
                return;
              }
              const context = yield* awaitActiveTurn(payload.turnId);
              if (context === undefined) {
                return;
              }
              const notificationCode = codexErrorInfoCode(payload.error.codexErrorInfo);
              capacityRetryFacts.observeNativeError(context, {
                code: notificationCode,
                message: payload.error.message,
                willRetry: payload.willRetry,
              });
              if (!payload.willRetry) {
                failoverNativeEvidence.observe(payload.turnId, context, payload.error);
                context.latestProviderFailure = {
                  nativeMessage: payload.error.message,
                  nativeCode: notificationCode,
                  ...(payload.error.codexErrorInfo === undefined
                    ? {}
                    : { errorInfo: payload.error.codexErrorInfo }),
                  failure: withCodexManagedFailure(
                    makeProviderFailure({
                      message: payload.error.additionalDetails?.trim() || payload.error.message,
                      code: notificationCode,
                      class: codexTerminalFailureClass(
                        payload.error.codexErrorInfo,
                        notificationCode,
                      ),
                    }),
                    payload.error,
                  ),
                };
                return;
              }
              const updatedAt = yield* DateTime.now;
              const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
              const progress = parseCodexRetryProgress(payload.error.message);
              const retry: OrchestrationV2ProviderRetry = {
                attempt: progress?.attempt ?? (previous?.retry.attempt ?? 0) + 1,
                // Codex drops the count once it starts waiting for the network, which has no limit.
                maxAttempts: progress?.maxAttempts ?? null,
                retryDelayMs: null,
              };
              const code = codexErrorInfoCode(payload.error.codexErrorInfo);
              const additionalDetails = payload.error.additionalDetails?.trim();
              const failure = withCodexManagedFailure(
                makeProviderFailure({
                  message:
                    additionalDetails === undefined || additionalDetails.length === 0
                      ? payload.error.message
                      : additionalDetails,
                  code,
                  class: codexUsageLimitError(code, payload.error.codexErrorInfo)
                    ? "usage_limit"
                    : code?.startsWith("http") === true ||
                        code?.startsWith("responseStream") === true
                      ? "transport_error"
                      : "provider_error",
                  retryable: true,
                }),
                payload.error,
              );
              const itemOrdinal =
                previous?.itemOrdinal ??
                (yield* resolveItemOrdinal(context, codexFailureItemKey(context)));
              const state: ActiveCodexProviderRetry = {
                id: previous === undefined ? codexFailureItemId(context) : previous.id,
                ...(previous?.context === undefined ? {} : { context: previous.context }),
                nativeMessage: payload.error.message,
                nativeCode: code,
                nativeDetails: additionalDetails
                  ? (payload.error.additionalDetails ?? additionalDetails)
                  : payload.error.message,
                ...(payload.error.codexErrorInfo === undefined
                  ? {}
                  : { errorInfo: payload.error.codexErrorInfo }),
                retry,
                failure,
                startedAt: previous?.startedAt ?? updatedAt,
                itemOrdinal,
              };
              yield* Ref.update(providerRetries, (current) => {
                const updated = new Map(current);
                updated.set(context.providerTurnId, state);
                return updated;
              });
              yield* failStalledProviderRetry(context, state, payload.error.codexErrorInfo).pipe(
                // Every notice aims at the same deadline, so repeated notices cannot extend it.
                Effect.delay(
                  Math.max(
                    0,
                    PROVIDER_RETRY_BUDGET_MS -
                      (DateTime.toEpochMillis(updatedAt) - DateTime.toEpochMillis(state.startedAt)),
                  ),
                ),
                Effect.forkIn(scope, { startImmediately: true }),
              );
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: codexRetryTurnItem(context, state, "running", updatedAt),
                ...(codexErrorHttpStatus(state.errorInfo) === 429 ? { rateLimited: true } : {}),
              });
            }).pipe(Effect.orDie),
        );
        yield* client.handleServerNotification("error", handleNativeError);

        const emitCompactionItem = Effect.fn("CodexAdapter.emitCompactionItem")(function* (
          context: ActiveCodexTurnContext,
          nativeItemId: string,
          status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
          updatedAt: DateTime.Utc,
        ) {
          const { ordinal, startedAt } = yield* resolveItemPosition(
            context,
            nativeItemId,
            updatedAt,
          );
          // Codex reports the compacted size in a usage update just before item/completed.
          const before = context.compactionStartUsage.get(nativeItemId);
          const latest = context.latestContextUsage;
          if (status === "running") {
            context.compactionStartUsage.set(
              nativeItemId,
              latest ?? context.providerThread.contextUsage ?? null,
            );
          } else {
            context.compactionStartUsage.delete(nativeItemId);
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId,
              }),
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId: context.providerNodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(nativeItemId),
              parentItemId: null,
              ordinal,
              type: "compaction",
              driver: CODEX_PROVIDER,
              status,
              ...(status === "completed" && before && latest && latest !== before
                ? { beforeTokenCount: before.usedTokens, afterTokenCount: latest.usedTokens }
                : {}),
              title:
                status === "running"
                  ? "Compacting context"
                  : status === "completed"
                    ? "Context compacted"
                    : status === "failed"
                      ? "Context compaction failed"
                      : "Context compaction stopped",
              startedAt,
              completedAt: status === "running" ? null : updatedAt,
              updatedAt,
            },
          });
        });

        yield* client.handleServerNotification("thread/archived", () => Effect.void);

        // Unloading an idle thread kills its terminals without completing
        // their command items, while the shared provider session stays alive.
        yield* client.handleServerNotification("thread/closed", (payload) =>
          Effect.gen(function* () {
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            pinnedMcpServers.get(producer)?.delete(payload.threadId);
            interruptedSteers.close(producer.generation, payload.threadId);
            endMcpStartupLoad(payload.threadId);
            const closedThread = rootProviderThreads.get(payload.threadId);
            if (closedThread !== undefined) threadCwds.delete(closedThread.id);
            yield* endOrphanTurn(payload.threadId);
          }).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const completedAt = yield* DateTime.now;
                for (const context of (yield* Ref.get(settledTurns)).values()) {
                  if (context.providerThread.nativeThreadRef?.nativeId !== payload.threadId)
                    continue;
                  const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(
                    context.nativeTurnId,
                  );
                  const cancelled = (yield* Ref.get(unknownOutcomeCommandItemsByTurn)).get(
                    context.nativeTurnId,
                  );
                  context.closedCommandItemIds = new Set([
                    ...(context.closedCommandItemIds ?? []),
                    ...(commands?.keys() ?? []),
                    ...(cancelled ?? []),
                  ]);
                  yield* terminalizeRunningCommandItems(
                    context,
                    context.nativeTurnId,
                    "interrupted",
                    completedAt,
                  );
                  yield* Ref.update(runningCommandItemsByTurn, (current) => {
                    const updated = new Map(current);
                    updated.delete(context.nativeTurnId);
                    return updated;
                  });
                  yield* Ref.update(unknownOutcomeCommandItemsByTurn, (current) => {
                    const updated = new Map(current);
                    updated.delete(context.nativeTurnId);
                    return updated;
                  });
                  yield* clearImageWork(context);
                  yield* releaseSettledTurnIfIdle(context.nativeTurnId);
                }
              }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
            ),
          ),
        );

        yield* client.handleServerNotification("item/autoApprovalReview/completed", (payload) =>
          Effect.gen(function* () {
            const rationale = trimText(payload.review.rationale);
            if (payload.review.status !== "denied" || !payload.targetItemId || !rationale) return;
            const resolved = yield* resolveItemEventContext(payload.turnId);
            if (resolved === undefined) return;
            (resolved.context.autoReviewDenials ??= new Map()).set(
              payload.targetItemId,
              `Auto-review denied this command: ${rationale}`,
            );
          }),
        );

        const trackOpenItem = (
          context: ActiveCodexTurnContext,
          item: CodexSchema.V2ItemStartedNotification["item"],
        ) =>
          Effect.suspend(() => {
            if (context.silenceEvidence?.observe(item) === false) return Effect.void;
            return item.type === "commandExecution" && !codexItemStatus(item.status).completed
              ? trackRunningCommandItem(context.nativeTurnId, {
                  id: item.id,
                  command: item.command,
                  ...(item.aggregatedOutput == null
                    ? {}
                    : { aggregatedOutput: item.aggregatedOutput }),
                  ...(typeof item.processId === "string" ? { processId: item.processId } : {}),
                })
              : Effect.void;
          });
        yield* client.handleServerNotification("item/started", (payload) =>
          Effect.gen(function* () {
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            if (yield* recordInterruptedSteer(producer, payload)) return;
            if (payload.item.type === "contextCompaction")
              yield* continuityTransition(
                producer,
                payload.threadId,
                payload.turnId,
                payload.item.id,
                "started",
                false,
              );
            if (
              payload.item.type === "contextCompaction" &&
              handoffCompaction.ownsItem(
                { runtimeGeneration: producer.generation, nativeThreadId: payload.threadId },
                payload.turnId,
                payload.item.id,
              )
            )
              return;
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }

            yield* trackOpenItem(context, payload.item);
            if (payload.item.type === "contextCompaction") {
              yield* emitCompactionItem(
                context,
                payload.item.id,
                "running",
                DateTime.makeUnsafe(payload.startedAtMs),
              );
              return;
            }

            if (payload.item.type === "userMessage") {
              if (context.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
              context.promptPending = false;
              yield* markSteerRecorded(context, payload.item.clientId);
              yield* confirmQueuedInlineDelivery(context, producer, payload.threadId);
              yield* emitSubagentUserMessage(
                context,
                payload.item,
                DateTime.makeUnsafe(payload.startedAtMs),
              );
              return;
            }

            if (payload.item.type === "subAgentActivity") {
              markSubagentUsage(context);
              yield* registerSubagentActivity({
                context,
                item: payload.item,
              });
              return;
            }

            // Codex opens text streams with an empty item before the first delta.
            const { item } = payload;
            if (
              item.type === "commandExecution" ||
              item.type === "fileChange" ||
              item.type === "mcpToolCall" ||
              item.type === "dynamicToolCall" ||
              item.type === "collabAgentToolCall" ||
              item.type === "webSearch" ||
              item.type === "imageView" ||
              item.type === "imageGeneration" ||
              item.type === "sleep" ||
              ((item.type === "agentMessage" || item.type === "plan") && item.text.length > 0) ||
              (item.type === "reasoning" &&
                (item.summary?.some(Boolean) || item.content?.some(Boolean)))
            ) {
              yield* completeProviderRetry(context, yield* DateTime.now);
            }
            if (payload.item.type !== "reasoning") {
              yield* resolveItemPosition(
                context,
                payload.item.id,
                DateTime.makeUnsafe(payload.startedAtMs),
              );
            }

            if (payload.item.type === "fileChange") {
              context.fileChangeKindsByItem.set(
                payload.item.id,
                Object.fromEntries(payload.item.changes.map(({ path, kind }) => [path, kind])),
              );
              if (!codexItemStatus(payload.item.status).completed) {
                context.runningFileChangeItems.set(payload.item.id, payload.item);
              }
              yield* emitFileChangeArtifacts(context, payload.item);
              return;
            }

            if (payload.item.type === "agentMessage") {
              if (payload.item.phase != null)
                context.messagePhases.set(payload.item.id, payload.item.phase);
              if (payload.item.delivery === "async") context.asyncMessageIds.add(payload.item.id);
              if (
                !context.asyncMessageIds.has(payload.item.id) &&
                (payload.item.phase == null || payload.item.phase === "final_answer")
              ) {
                context.finalAnswerItemIds.add(payload.item.id);
              }
              return;
            }

            if (payload.item.type === "imageGeneration") {
              if (!(yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)) {
                imageTurn(payload.turnId).running.set(payload.item.id, {
                  revisedPrompt: payload.item.revisedPrompt ?? null,
                  transparentBackground: payload.item.transparentBackground ?? null,
                });
                yield* emitImageGenerationItem(context, payload.item, false);
                yield* emitImageWorkState(context, true);
              }
              return;
            }

            if (payload.item.type === "commandExecution") {
              const artifacts = yield* buildCommandExecutionArtifacts(context, payload.item);
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              yield* reportSubagentProgress(context, payload.item.command);
              return;
            }

            if (payload.item.type === "mcpToolCall" || payload.item.type === "dynamicToolCall") {
              if (!codexItemStatus(payload.item.status).completed) {
                yield* trackRunningDynamicTool(payload.turnId, payload.item);
              }
              const artifacts = yield* buildDynamicToolArtifacts(context, payload.item);
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              if (artifacts.turnItem.type === "dynamic_tool") {
                yield* reportSubagentProgress(
                  context,
                  artifacts.turnItem.title ?? artifacts.turnItem.toolName,
                );
              }
              return;
            }

            if (payload.item.type !== "webSearch") {
              return;
            }

            context.runningWebSearchItems.set(payload.item.id, payload.item);
            const artifacts = yield* buildWebSearchArtifacts({
              context,
              item: payload.item,
              status: "running",
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
          }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
        );

        const handleCompletedItem = Effect.fn("CodexAdapter.handleCompletedItem")(
          function* (payload: CodexSchema.V2ItemCompletedNotification) {
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            if (yield* recordInterruptedSteer(producer, payload)) return;
            const binding = {
              runtimeGeneration: producer.generation,
              nativeThreadId: payload.threadId,
            };
            if (payload.item.type === "contextCompaction")
              yield* continuityTransition(
                producer,
                payload.threadId,
                payload.turnId,
                payload.item.id,
                "completed",
                !handoffCompaction.ownsItem(binding, payload.turnId, payload.item.id),
              );
            if (
              payload.item.type === "contextCompaction" &&
              handoffCompaction.ownsItem(binding, payload.turnId, payload.item.id)
            ) {
              yield* handoffCompaction.compacted(binding, payload.turnId);
              return;
            }
            if (payload.item.type === "contextCompaction")
              yield* Ref.update(threadsAwaitingContextRestore, (current) =>
                new Set(current).add(payload.threadId),
              );
            if (
              (payload.item.type === "subAgentActivity" ||
                payload.item.type === "collabAgentToolCall") &&
              (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(payload.turnId)
            )
              return;
            // Child lifecycle notifications outlive the parent's turn context. An unknown
            // interacted child still needs it, to register on this session.
            if (
              payload.item.type === "subAgentActivity" &&
              payload.item.kind !== "started" &&
              (payload.item.kind !== "interacted" ||
                (yield* Ref.get(subagentThreads)).has(payload.item.agentThreadId))
            ) {
              yield* registerSubagentActivity({ item: payload.item });
              return;
            }
            if (payload.item.type === "collabAgentToolCall" && payload.item.tool !== "spawnAgent") {
              yield* updateSubagentStates({ item: payload.item });
              return;
            }
            const resolved = yield* resolveItemEventContext(payload.turnId);
            if (resolved === undefined) {
              return;
            }
            const { context, settled } = resolved;

            // A non-streaming reply may carry its first text only on completion.
            if (
              !settled &&
              (((payload.item.type === "agentMessage" || payload.item.type === "plan") &&
                payload.item.text.length > 0) ||
                (payload.item.type === "reasoning" &&
                  (payload.item.summary?.some(Boolean) || payload.item.content?.some(Boolean))))
            ) {
              yield* completeProviderRetry(context, yield* DateTime.now);
            }

            if (payload.item.type === "reasoning") {
              yield* completeReasoning(payload.turnId, payload.item);
              return;
            }

            if (payload.item.type === "contextCompaction") {
              yield* emitCompactionItem(
                context,
                payload.item.id,
                "completed",
                DateTime.makeUnsafe(payload.completedAtMs),
              );
              return;
            }

            if (payload.item.type === "userMessage") {
              if (context.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
              context.promptPending = false;
              yield* markSteerRecorded(context, payload.item.clientId);
              yield* confirmQueuedInlineDelivery(context, producer, payload.threadId);
              if (yield* emitSubagentUserMessage(context, payload.item)) {
                return;
              }
            }

            if (payload.item.type === "commandExecution") {
              // Other tools can retain the context after thread closure.
              if (context.closedCommandItemIds?.has(payload.item.id)) return;
              const userStopped = yield* Ref.modify(userStoppedCommandItemIds, (current) => {
                const updated = new Set(current);
                return [updated.delete(payload.item.id), updated] as const;
              });
              // Its run stopped listening once the command settled, so the result is session-scoped.
              const settledUnknown = yield* Ref.modify(
                unknownOutcomeCommandItemsByTurn,
                (current) => {
                  const items = current.get(payload.turnId);
                  if (items === undefined || !items.has(payload.item.id)) {
                    return [false, current] as const;
                  }
                  const remaining = new Set(items);
                  remaining.delete(payload.item.id);
                  const updated = new Map(current);
                  if (remaining.size === 0) updated.delete(payload.turnId);
                  else updated.set(payload.turnId, remaining);
                  return [true, updated] as const;
                },
              );
              const artifacts = yield* buildCommandExecutionArtifacts(context, payload.item);
              const item = payload.item;
              // Untracking can let an update close this dispatch fiber. Hand the wake to
              // the server queue before accepting an interruption.
              yield* Effect.gen(function* () {
                const turnDrained = yield* clearRunningCommandItem(payload.turnId, item.id, {
                  ...artifacts,
                  sessionScoped: settledUnknown,
                });
                if (
                  settled &&
                  context.subagent === null &&
                  continuationRequests !== undefined &&
                  !userStopped &&
                  !(yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(payload.turnId) &&
                  !isExpectedCodexBackgroundTermination(item) &&
                  !(yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)
                ) {
                  const alreadyOffered = yield* Ref.modify(
                    offeredContinuationItemsByTurn,
                    (current) => {
                      const items = current.get(payload.turnId);
                      if (items !== undefined && items.has(item.id)) {
                        return [true, current] as const;
                      }
                      const updated = new Map(current);
                      const updatedItems = new Set(items ?? []);
                      updatedItems.add(item.id);
                      updated.set(payload.turnId, updatedItems);
                      return [false, updated] as const;
                    },
                  );
                  if (!alreadyOffered) {
                    yield* continuationRequests.offer({
                      threadId: context.projectionThreadId,
                      providerThreadId: context.providerThread.id,
                      driver: CODEX_PROVIDER,
                      // Codex starts a new turn from this text, so nothing is buffered.
                      delivery: "message_text",
                      detail: codexBackgroundCommandDetail(item),
                      notification: {
                        ...backgroundWorkNotification([
                          {
                            kind: "command",
                            label: item.command,
                            outcome:
                              item.exitCode === 0
                                ? "completed"
                                : item.exitCode == null
                                  ? "unknown"
                                  : "failed",
                            exitCode: item.exitCode ?? undefined,
                          },
                        ]),
                        detail: item.command,
                      },
                    });
                  }
                }
                if (settled && turnDrained) {
                  yield* releaseSettledTurnIfIdle(payload.turnId);
                }
              }).pipe(Effect.uninterruptible);
              return;
            }

            if (payload.item.type === "mcpToolCall" || payload.item.type === "dynamicToolCall") {
              const { item, resource } =
                payload.item.type === "mcpToolCall" && isCodexSoundTool(payload.item)
                  ? codexSoundResult(payload.item)
                  : { item: payload.item, resource: codexMcpAppResourceUri(payload.item) };
              if (resource !== undefined && item.type === "mcpToolCall") {
                yield* captureMcpResult(context, payload.turnId, item, resource).pipe(
                  Effect.uninterruptible,
                );
                return;
              }
              yield* buildDynamicToolArtifacts(context, item).pipe(
                Effect.onExit((exit) =>
                  clearRunningDynamicTool(
                    payload.turnId,
                    item.id,
                    Exit.isSuccess(exit) ? exit.value : undefined,
                  ),
                ),
              );
              if (settled) {
                yield* releaseSettledTurnIfIdle(payload.turnId);
              }
              return;
            }

            if (payload.item.type === "fileChange") {
              context.fileChangeKindsByItem.delete(payload.item.id);
              context.runningFileChangeItems.delete(payload.item.id);
              yield* emitFileChangeArtifacts(context, payload.item);
              return;
            }

            if (payload.item.type === "webSearch") {
              context.runningWebSearchItems.delete(payload.item.id);
              const artifacts = yield* buildWebSearchArtifacts({
                context,
                item: payload.item,
                status: "completed",
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              return;
            }

            if (payload.item.type === "plan") {
              yield* planDeltas.complete({
                turnId: payload.turnId,
                itemId: payload.item.id,
                ...(payload.item.text.length > 0 ? { finalText: payload.item.text } : {}),
              });
              return;
            }

            if (payload.item.type === "collabAgentToolCall") {
              if (payload.item.tool === "spawnAgent") markSubagentUsage(context);
              yield* registerSubagentThreads({
                context,
                item: payload.item,
              });
              yield* updateSubagentStates({
                item: payload.item,
              });
              return;
            }

            if (payload.item.type === "subAgentActivity") {
              markSubagentUsage(context);
              yield* registerSubagentActivity({
                context,
                item: payload.item,
              });
              return;
            }

            if (payload.item.type === "imageGeneration") {
              if ((yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)) return;
              if (context.cancelledImageItemIds?.has(payload.item.id)) return;
              yield* emitImageGenerationItem(context, payload.item, true);
              const { id, savedPath, status, failure } = payload.item;
              const state = imageTurn(payload.turnId);
              if (savedPath?.trim() && status === "completed" && failure == null) {
                state.saved.set(id, savedPath);
              }
              // Idle release runs concurrently, so keep this work pending through projection.
              if (settled) {
                yield* projectGeneratedImages(context, payload.turnId);
              }
              state.running.delete(id);
              yield* emitImageWorkState(context, state.running.size > 0 || state.saved.size > 0);
              if (settled) {
                yield* releaseSettledTurnIfIdle(payload.turnId);
              }
              return;
            }

            if (payload.item.type === "imageView") {
              const artifacts = yield* buildDynamicToolArtifacts(context, {
                type: "dynamicToolCall",
                id: payload.item.id,
                tool: "view_image",
                arguments: { path: payload.item.path },
                status: "completed",
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: { ...artifacts.turnItem, viewedImagePath: payload.item.path },
              });
              return;
            }

            if (payload.item.type !== "agentMessage") {
              return;
            }

            if (payload.item.delivery === "async" && payload.item.questions?.length) {
              const artifacts = yield* buildUserInputRequestArtifacts({
                context,
                nativeItemId: payload.item.id,
                nativeRequestId: `async:${payload.item.id}`,
                responseMode: "message",
                questions: payload.item.questions.map((question, index) => ({
                  id: String(index),
                  header: "Question",
                  question: question.title,
                  options: (question.options ?? []).map((label) => ({ label, description: "" })),
                })),
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              yield* emitProviderEvent({
                type: "runtime_request.updated",
                driver: CODEX_PROVIDER,
                threadId: artifacts.node.threadId,
                runtimeRequest: artifacts.request,
              });
              context.finalAnswerItemIds.delete(payload.item.id);
              return;
            }

            if (payload.item.phase != null)
              context.messagePhases.set(payload.item.id, payload.item.phase);
            if (payload.item.delivery === "async") context.asyncMessageIds.add(payload.item.id);
            // An empty completion replaces nothing, so it must not supersede a reply that showed text.
            else if (payload.item.text.trim().length > 0)
              context.latestAgentMessageId = payload.item.id;
            const finalAnswer =
              !context.asyncMessageIds.has(payload.item.id) &&
              (payload.item.phase == null || payload.item.phase === "final_answer");
            if (finalAnswer) context.finalAnswerItemIds.add(payload.item.id);
            const subagent = context.subagent;
            const reportResult =
              subagent !== null &&
              finalAnswer &&
              !isDuplicateFinalAnswer(context, payload.item.id, payload.item.text);
            const text = yield* agentMessageDeltas.complete({
              turnId: payload.turnId,
              itemId: payload.item.id,
              finalText: payload.item.text,
            });
            context.finalAnswerItemIds.delete(payload.item.id);
            if (reportResult) {
              yield* emitSubagentTaskUpdate({
                subagent,
                status: subagent.task.status,
                result: text,
              });
            }
          },
          Effect.orDie,
          (handle, payload) =>
            Effect.gen(function* () {
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              const context =
                Ref.getUnsafe(activeTurns).get(payload.turnId) ??
                Ref.getUnsafe(settledTurns).get(payload.turnId);
              const evidence =
                context?.providerThread.nativeThreadRef?.nativeId === payload.threadId &&
                context.silenceEvidence?.generation === producer.generation
                  ? context.silenceEvidence
                  : undefined;
              yield* evidence ? evidence.apply(payload.item, handle) : handle;
              silenceFences.completed(producer, payload);
            }),
          turnTerminalizationPermit.withPermits(1),
        );
        yield* client.handleServerNotification("item/completed", handleCompletedItem);

        yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for approval turn ${payload.turnId}.`,
                payload,
              );
            }
            // T3's Full access policy is granular, under which Codex still asks before commands it
            // deems dangerous. Managed-network asks enforce the user's allowlist, so they still ask.
            if (
              context.input.runtimePolicy.runtimeMode === "full-access" &&
              context.input.runtimePolicy.approvalPolicy === undefined &&
              context.input.runtimePolicy.sandboxPolicy === undefined &&
              payload.networkApprovalContext == null &&
              (payload.proposedNetworkPolicyAmendments ?? []).length === 0
            ) {
              return {
                decision: "accept",
              } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
            }
            const allowance = sessionAllowance(payload.threadId, context);
            if (allowance.has("command")) {
              return {
                decision: "acceptForSession",
              } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
            }

            const nativeRequestId = payload.approvalId ?? payload.itemId;
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId,
              requestKind: "command",
              options: codexCommandApprovalOptions,
              prompt: codexCommandApprovalPrompt(payload) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "command",
                decision,
                // Network and follow-up approvals come from a command that is already running.
                ...(payload.approvalId == null && payload.networkApprovalContext == null
                  ? { gatedItem: { context, itemId: payload.itemId } }
                  : {}),
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            // An answer that lands after an unconfirmed Stop lets the command run after all.
            context.stoppedAwaitingApprovalItemIds?.delete(payload.itemId);
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("command");
            }
            return {
              decision: resolved === "acceptAlways" ? "acceptForSession" : resolved,
            } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("item/fileChange/requestApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for file change approval turn ${payload.turnId}.`,
                payload,
              );
            }
            const allowance = sessionAllowance(payload.threadId, context);
            if (allowance.has("file-change")) {
              return {
                decision: "acceptForSession",
              } satisfies CodexSchema.FileChangeRequestApprovalResponse;
            }

            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId: payload.itemId,
              requestKind: "file-change",
              prompt:
                codexFileChangeApprovalPrompt({
                  ...payload,
                  fileChanges: context.fileChangeKindsByItem.get(payload.itemId) ?? {},
                }) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "file-change",
                decision,
                gatedItem: { context, itemId: payload.itemId },
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            context.stoppedAwaitingApprovalItemIds?.delete(payload.itemId);
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("file-change");
            }
            return {
              decision: resolved === "acceptAlways" ? "acceptForSession" : resolved,
            } satisfies CodexSchema.FileChangeRequestApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("item/permissions/requestApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for permissions approval turn ${payload.turnId}.`,
                payload,
              );
            }

            const requestKind = providerRequestKindFromPermissions(payload.permissions);
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId: payload.itemId,
              requestKind,
              prompt: codexPermissionsApprovalPrompt(payload.permissions) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind,
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            return permissionsResponseFromDecision({
              decision: resolved,
              permissions: payload.permissions,
            });
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("mcpServer/elicitation/request", (payload) =>
          Effect.gen(function* () {
            const acceptance = toMcpElicitationResponse(payload, "accept");
            if (acceptance.action !== "accept") {
              yield* Effect.logWarning("Cancelled an unsupported MCP elicitation.", {
                serverName: payload.serverName,
                mode: payload.mode,
              });
              return {
                action: "cancel",
              } satisfies CodexSchema.McpServerElicitationRequestResponse;
            }
            const context =
              payload.turnId === undefined || payload.turnId === null
                ? yield* awaitRegisteredTurn(findActiveTurnByNativeThreadId(payload.threadId))
                : yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              yield* Effect.logWarning(
                "Cancelled an MCP elicitation without an active Codex turn context.",
                { serverName: payload.serverName },
              );
              return {
                action: "cancel",
              } satisfies CodexSchema.McpServerElicitationRequestResponse;
            }

            // T3's own tools leave what they ask with the thread's MCP session while they wait.
            // A request is T3's when it is one of those, whatever a server calls itself.
            const ownRequest = CODEX_T3_MCP_SERVERS.has(payload.serverName)
              ? yield* mcpSessions.findApprovalRequest(context.input.threadId, payload.message)
              : undefined;
            // T3 Code asks only when a person has to answer, so its own request is never
            // answered here: a turn's runtime mode alone does not say the thread is in Full access.
            if (
              ownRequest === undefined &&
              context.input.runtimePolicy.runtimeMode === "full-access"
            ) {
              return acceptance;
            }

            const nativeRequestId =
              payload.mode === "url"
                ? payload.elicitationId
                : `mcp-elicitation:${payload.serverName}`;
            const described = describeMcpElicitation(payload);
            const tool = persistableCodexMcpTool(payload);
            const server = payload.serverName;
            const projectApproval: CodexMcpToolApproval | undefined =
              ownRequest === undefined &&
              pinnedMcpServers.get(currentProducer)?.get(payload.threadId)?.hasT3Mcp === true &&
              (server === CODEX_T3_MCP_SERVER || server === CODEX_T3_DIRECT_MCP_SERVER) &&
              tool !== undefined &&
              resolveT3McpToolId(tool) === tool
                ? {
                    projectId: context.input.appThread.projectId,
                    instanceId: adapterOptions.instanceId,
                    server,
                    tool,
                  }
                : undefined;
            if (projectApproval !== undefined) {
              const key = codexMcpToolApprovalKey(projectApproval);
              const remembered = yield* serverSettings.getSettings.pipe(
                Effect.map((settings) =>
                  settings.codexMcpToolApprovals.some(
                    (approval) => codexMcpToolApprovalKey(approval) === key,
                  ),
                ),
                Effect.orElseSucceed(() => false),
              );
              if (remembered) return acceptance;
            }
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: nativeRequestId,
              nativeRequestId,
              requestKind: "mcp-elicitation",
              prompt: payload.message,
              // T3 Code asking is the app itself, so there is no other app to name.
              ...(ownRequest === undefined
                ? { appName: described.appName }
                : { pushHooks: ownRequest.pushHooks }),
              options: described.options.flatMap((option) =>
                option.decision !== "acceptAlways" || !CODEX_T3_MCP_SERVERS.has(server)
                  ? [option]
                  : projectApproval === undefined
                    ? []
                    : [{ ...option, label: "Always allow in this project", scope: "project" }],
              ),
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "mcp-elicitation",
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (resolved === "acceptAlways" && projectApproval !== undefined) {
              yield* serverSettings
                .updateSettings({ rememberCodexMcpToolApproval: projectApproval })
                .pipe(
                  Effect.catchTags({
                    ServerSettingsError: () =>
                      emitSystemNotice(
                        context,
                        `mcp-approval-save-failed:${artifacts.request.id}`,
                        "Tool approval not saved",
                        `Approved ${projectApproval.tool} for this call only. T3 Code couldn't save the project approval and will ask again next time.`,
                        "warning",
                      ),
                  }),
                );
            }
            // Built-in servers have no entry in Codex's config.toml. T3 checks its own grant
            // on every call so revoking one also takes effect in threads that are still open.
            const response =
              resolved === "acceptAlways" && CODEX_T3_MCP_SERVERS.has(server)
                ? acceptance
                : toMcpElicitationResponse(payload, resolved);
            // The person's answer in the app is what T3 Code's own request goes by, so it is
            // left with the request before Codex carries a reply back.
            if (ownRequest !== undefined) {
              yield* mcpSessions.answerApprovalRequests(
                context.input.threadId,
                payload.message,
                response.action === "accept",
              );
            }
            return response;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("execCommandApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* findActiveTurnByNativeThreadId(payload.conversationId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for exec approval thread ${payload.conversationId}.`,
                payload,
              );
            }
            const allowance = sessionAllowance(payload.conversationId, context);
            if (allowance.has("command")) {
              return {
                decision: "approved_for_session",
              } satisfies CodexSchema.ExecCommandApprovalResponse;
            }

            const nativeRequestId = payload.approvalId ?? payload.callId;
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.callId,
              nativeRequestId,
              requestKind: "command",
              prompt:
                codexCommandApprovalPrompt({
                  command: payload.command.join(" "),
                  cwd: payload.cwd,
                }) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "command",
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("command");
            }
            return {
              decision: approvalDecisionToLegacyReviewDecision(resolved),
            } satisfies CodexSchema.ExecCommandApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("applyPatchApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* findActiveTurnByNativeThreadId(payload.conversationId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for apply patch approval thread ${payload.conversationId}.`,
                payload,
              );
            }
            const allowance = sessionAllowance(payload.conversationId, context);
            if (allowance.has("file-change")) {
              return {
                decision: "approved_for_session",
              } satisfies CodexSchema.ApplyPatchApprovalResponse;
            }

            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.callId,
              nativeRequestId: payload.callId,
              requestKind: "file-change",
              prompt: codexFileChangeApprovalPrompt(payload) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "file-change",
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("file-change");
            }
            return {
              decision: approvalDecisionToLegacyReviewDecision(resolved),
            } satisfies CodexSchema.ApplyPatchApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for user input request turn ${payload.turnId}.`,
                payload,
              );
            }

            const artifacts = yield* buildUserInputRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId: payload.itemId,
              questions: payload.questions,
            });
            const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "user_input",
                answers,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(answers).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            return {
              answers: toCodexUserInputAnswers(resolved, artifacts.nativeQuestionIds),
            } satisfies CodexSchema.ToolRequestUserInputResponse;
          }).pipe(Effect.orDie),
        );

        const makeRootTerminalEvent = Effect.fn("CodexAdapter.makeRootTerminalEvent")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly status: OrchestrationV2ProviderTurn["status"];
            readonly completedAt: DateTime.Utc;
            readonly promptDropped?: true;
            readonly failureMessage?: string;
            readonly failureCode?: string | null;
            readonly failureErrorInfo?: CodexErrorInfo;
            readonly providerRetry?: ActiveCodexProviderRetry;
            readonly providerTurn: OrchestrationV2ProviderTurn;
            readonly evidenceKind: "provider_result" | "attributed_abort" | "local_failure";
          }): Effect.fn.Return<CodexRootTerminalEvent> {
            const terminalStatus = providerTurnStatusToTerminal(input.status);
            if (terminalStatus === "failed") {
              const previousFailure = input.context.latestProviderFailure ?? input.providerRetry;
              const failureCode =
                input.failureCode ??
                (input.failureErrorInfo === undefined
                  ? undefined
                  : codexErrorInfoCode(input.failureErrorInfo));
              const failureClass = codexTerminalFailureClass(
                input.failureErrorInfo,
                failureCode ?? null,
              );
              // Retry exhaustion without a status cannot replace the notification's evidence.
              const completionHasClass =
                failureCode != null &&
                !codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failureCode);
              let failure =
                previousFailure !== undefined &&
                (input.failureMessage === undefined ||
                  input.failureMessage === previousFailure.nativeMessage) &&
                (failureCode === undefined || failureCode === previousFailure.nativeCode) &&
                (!completionHasClass || previousFailure.failure.class === failureClass)
                  ? previousFailure.failure
                  : withCodexManagedFailure(
                      makeProviderFailure({
                        message: input.failureMessage,
                        code: failureCode,
                        class: failureClass,
                      }),
                      input.failureMessage,
                    );
              const retry = input.providerRetry;
              const notification = input.context.latestProviderFailure;
              // Codex 0.164 reports an exhausted stream error as `other` with the same details.
              if (
                codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failure.code) &&
                failure.class === "provider_error" &&
                (notification === undefined ||
                  notification.failure.class === "transport_error" ||
                  codexTerminalErrorNeedsEvidence(
                    notification.errorInfo,
                    notification.nativeCode,
                  )) &&
                ((retry !== undefined &&
                  input.failureMessage !== undefined &&
                  input.failureMessage === retry.nativeDetails &&
                  codexTerminalFailureClass(retry.errorInfo, retry.nativeCode) ===
                    "transport_error") ||
                  (notification?.failure.class === "transport_error" &&
                    input.failureMessage === notification.nativeMessage))
              ) {
                failure = { ...failure, class: "transport_error" };
              }
              const failureItemId = codexFailureItemId(input.context);
              const matchesNotification =
                previousFailure &&
                (failure === previousFailure.failure ||
                  (!completionHasClass &&
                    (input.failureMessage === previousFailure.nativeMessage ||
                      input.failureMessage === previousFailure.failure.message)));
              const httpStatus =
                codexErrorHttpStatus(input.failureErrorInfo) ??
                (matchesNotification ? codexErrorHttpStatus(previousFailure.errorInfo) : null);
              return {
                type: "turn.terminal",
                providerTurn: input.providerTurn,
                evidenceKind: input.evidenceKind,
                driver: CODEX_PROVIDER,
                providerThreadId: input.context.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                runOrdinal: input.context.input.runOrdinal,
                failureItemOrdinal: yield* resolveItemOrdinal(
                  input.context,
                  codexFailureItemKey(input.context),
                ),
                ...(failureItemId === undefined ? {} : { failureItemId }),
                status: terminalStatus,
                ...(input.promptDropped === true ? { promptDropped: true } : {}),
                ...(httpStatus === 429 ? { rateLimited: true } : {}),
                failure:
                  failure.class === "usage_limit"
                    ? {
                        ...failure,
                        resetAt: failureResetAt(failure, yield* Ref.get(rateLimitSnapshot), {
                          failedAt: input.completedAt,
                          zone: codexZone,
                        }),
                      }
                    : failure,
                ...(input.providerRetry === undefined
                  ? {}
                  : {
                      retry: input.providerRetry.retry,
                      retryStartedAt: input.providerRetry.startedAt,
                    }),
                threadDisposition: "reusable",
              };
            }
            return {
              type: "turn.terminal",
              providerTurn: input.providerTurn,
              evidenceKind: input.evidenceKind,
              driver: CODEX_PROVIDER,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              runOrdinal: input.context.input.runOrdinal,
              status: terminalStatus,
              failure: null,
              ...(input.promptDropped === true ? { promptDropped: true } : {}),
              ...(input.context.hookStopReason !== undefined
                ? { reason: input.context.hookStopReason }
                : {}),
              threadDisposition: "reusable",
            };
          },
        );

        const publishRootTerminal = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          event: CodexRootTerminalEvent,
        ) {
          let current = event;
          if (event.status === "failed" && context.latestProviderFailure?.needsQuotaCheck) {
            // A stalled 429 alone is inconclusive. Use the latest allowance after the account read.
            const limit = activeCodexUsageLimit(
              yield* Ref.get(rateLimitSnapshot),
              yield* DateTime.now,
            );
            current = {
              ...event,
              failure: limit
                ? { ...event.failure, class: "usage_limit", resetAt: limit.resetAt }
                : makeProviderFailure({
                    class: "provider_error",
                    code: event.failure.code,
                    message: `The provider rate-limited the request and the retry timed out.\n${event.failure.message}`,
                    retryable: false,
                  }),
            };
          } else if (event.status === "failed" && event.failure.class === "usage_limit") {
            current = {
              ...event,
              failure: {
                ...event.failure,
                resetAt:
                  event.failure.resetAt ??
                  failureResetAt(event.failure, yield* Ref.get(rateLimitSnapshot)),
              },
            };
          }
          if (
            current.status === "failed" &&
            current.evidenceKind === "provider_result" &&
            current.failure.class === "usage_limit" &&
            !classifyCodexManagedError(current.failure.code)?.usageLimit
          )
            yield* recordCodexExhaustion(
              context.input.runtimePolicy.autoAccountDigest,
              current.failure.resetAt,
              yield* Clock.currentTimeMillis,
              routingStore?.limits,
            );
          yield* emitProviderEvent(current, context);
          if (current.status === "failed" && current.failure.class === "usage_limit") {
            const item = makeProviderFailureTurnItem({
              ...(current.failureItemId === undefined ? {} : { id: current.failureItemId }),
              driver: CODEX_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: current.providerThreadId,
              providerTurnId: current.providerTurnId,
              itemOrdinal: current.failureItemOrdinal,
              failure: current.failure,
              occurredAt: yield* DateTime.now,
            });
            yield* Ref.update(limitedTurnItems, (items) =>
              new Map(items).set(context.providerThread.id, item),
            );
          }
        });

        const drainRootPublications = (producer: CodexRuntimeProducer) =>
          turnTerminalizationPermit
            .withPermits(1)(
              Effect.gen(function* () {
                const pending = pendingRootPublications.get(producer);
                if (pending === undefined) return;
                for (const [id, terminal] of pending) {
                  pending.delete(id);
                  yield* publishRootTerminal(terminal.context, terminal.event);
                }
                pendingRootPublications.delete(producer);
              }),
            )
            .pipe(
              Effect.provideService(CodexProducerContext, producer),
              Effect.provideService(CodexTerminatingProducer, producer),
            );

        const emitRootTerminal = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          event: CodexRootTerminalEvent,
        ) {
          let awaitsReset = false;
          if (event.status === "failed" && context.latestProviderFailure?.needsQuotaCheck) {
            const limit = activeCodexUsageLimit(
              yield* Ref.get(rateLimitSnapshot),
              yield* DateTime.now,
            );
            awaitsReset = limit?.resetAt == null;
          } else if (event.status === "failed" && event.failure.class === "usage_limit") {
            // The account read only reports the ordinary allowance, never a sharing cap's reset.
            awaitsReset =
              event.failure.resetAt == null &&
              !classifyCodexManagedError(event.failure.code)?.usageLimit &&
              codexUsageLimitResetAt(yield* Ref.get(rateLimitSnapshot)) === null;
          }
          if (!awaitsReset) yield* publishRootTerminal(context, event);
          const continued = continuedRuns.get(context.providerTurnId) ?? [context];
          if (event.status !== "completed") {
            yield* Ref.update(
              terminalizedNonCompletedNativeTurns,
              (nativeTurns) =>
                new Set([...nativeTurns, ...continued.map((turn) => turn.nativeTurnId)]),
            );
          }
          for (const turn of continued) {
            continuedRuns.delete(turn.providerTurnId);
          }
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          const rootProviderThread =
            nativeThreadId == null ? undefined : rootProviderThreads.get(nativeThreadId);
          if (nativeThreadId != null && rootProviderThread !== undefined) {
            rootProviderThreads.set(nativeThreadId, { ...rootProviderThread, status: "idle" });
          }
          // Notification handlers block response routing, so the read and terminal get a fiber.
          if (awaitsReset) {
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            const pending = pendingRootPublications.get(producer) ?? new Map();
            const terminal = { context, event };
            pending.set(context.providerTurnId, terminal);
            pendingRootPublications.set(producer, pending);
            yield* readUsageLimitReset.pipe(
              Effect.andThen(
                turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    if (pending.get(context.providerTurnId) !== terminal) return;
                    pending.delete(context.providerTurnId);
                    if (pending.size === 0) pendingRootPublications.delete(producer);
                    yield* publishRootTerminal(context, event);
                  }),
                ),
              ),
              Effect.forkIn(scope, { startImmediately: true }),
            );
          }
        });

        const emitOrDeferRootTerminal = Effect.fn("CodexAdapter.emitOrDeferRootTerminal")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly nativeTurnId: string;
            readonly status: OrchestrationV2ProviderTurn["status"];
            readonly completedAt: DateTime.Utc;
            readonly promptDropped?: true;
            readonly failureMessage?: string;
            readonly failureCode?: string | null;
            readonly failureErrorInfo?: CodexErrorInfo;
            readonly providerRetry?: ActiveCodexProviderRetry;
            readonly executedModel?: string | undefined;
            readonly evidenceKind?: "provider_result" | "attributed_abort" | "local_failure";
            readonly goalHoldTurn?: OrchestrationV2ProviderTurn;
          }) {
            const request = capacityByTurn.get(input.nativeTurnId);
            if (request?.terminalEmitted) return;
            const event = yield* makeRootTerminalEvent({
              ...input,
              evidenceKind:
                input.evidenceKind ??
                (input.status === "interrupted" ? "attributed_abort" : "provider_result"),
              providerTurn: {
                id: input.context.providerTurnId,
                providerThreadId: input.context.providerThread.id,
                nodeId: input.context.providerNodeId,
                runAttemptId: input.context.input.attemptId,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: input.nativeTurnId,
                  strength: "strong",
                },
                ordinal: input.context.providerTurnOrdinal,
                status: input.status,
                startedAt: input.context.startedAt,
                completedAt: input.completedAt,
                ...(input.executedModel === undefined ? {} : { model: input.executedModel }),
              },
            });
            // Jones failover: upstream's retry chain marked this exact turn exhausted.
            const capacityExhausted = capacityRetryFacts.takeExhausted(input.context);
            const rawErrorInfo = failoverNativeEvidence.take(input.nativeTurnId, input.context, {
              message: input.failureMessage,
              codexErrorInfo: input.failureErrorInfo,
            });
            if (
              event.status === "failed" &&
              event.evidenceKind !== "local_failure" &&
              adapterOptions.failoverEvidence !== undefined
            ) {
              const goalThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
              const revision =
                goalThreadId == null
                  ? undefined
                  : limitedGoals.atFailure(goalThreadId, goalsByNativeThread.get(goalThreadId), {
                      providerTurnId: input.context.providerTurnId,
                      producer: (yield* CodexProducerContext) ?? currentProducer,
                    });
              const recorded = yield* adapterOptions.failoverEvidence.record({
                providerTurnId: input.context.providerTurnId,
                threadId: input.context.input.threadId,
                runId: input.context.input.runId,
                attemptId: input.context.input.attemptId,
                providerThreadId: input.context.providerThread.id,
                providerInstanceId: input.context.providerThread.providerInstanceId,
                occurredAt: DateTime.formatIso(input.completedAt),
                status: "failed",
                evidenceKind: event.evidenceKind,
                rawErrorInfo,
                capacityExhausted,
                ...(goalThreadId == null || revision === undefined
                  ? {}
                  : { goal: { nativeThreadId: goalThreadId, revision } }),
              });
              if (recorded === "goal_unavailable")
                yield* emitSystemNotice(
                  input.context,
                  `goal-not-restarted:${input.context.input.runId}`,
                  "Goal still stopped",
                  "Jones Code could not save this goal for automatic restart after the usage limit. Send /goal resume to continue it.",
                  "warning",
                );
            }
            if (request !== undefined) request.terminalEmitted = true;
            const hasActiveDescendants = Array.from((yield* Ref.get(activeTurns)).values()).some(
              (candidate) => isContinuedRunDescendant(candidate, input.context),
            );
            const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
            const holdsForGoal =
              input.goalHoldTurn !== undefined &&
              event.status === "completed" &&
              nativeThreadId != null;
            if (request !== undefined && !holdsForGoal) releaseCapacityRequest(request);
            // Native subagents run on their own threads, so a failed root leaves
            // them working. Holding the root until they finish would keep the
            // run open with no turn to steer. Stop and producer termination settle
            // the whole lineage, so their roots wait for descendants to settle.
            if (
              event.status === "failed" &&
              input.evidenceKind !== "local_failure" &&
              hasActiveDescendants
            ) {
              yield* emitRootTerminal(input.context, { ...event, childTurnsContinue: true });
              return;
            }
            if (event.status !== "completed" && hasActiveDescendants) {
              yield* Ref.update(deferredRootTerminals, (current) => {
                const updated = new Map(current);
                updated.set(input.nativeTurnId, { context: input.context, event });
                return updated;
              });
              return;
            }
            if (holdsForGoal) {
              const hasPendingWake = (yield* mcpSessions.read(input.context.input.threadId))
                ?.hasPendingWake;
              // Decided under the permit before the hold exists, so no continuation can adopt it first.
              const waitsForWake = hasPendingWake === undefined ? false : yield* hasPendingWake;
              const next = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
              // Goal Stop checks custody at enqueue, outside the permit. Transfer it without a gap.
              goalHolds.set(nativeThreadId, {
                context: input.context,
                ...(request === undefined
                  ? {}
                  : {
                      capacityContinuation: {
                        params: request.params,
                        runtimeGeneration: request.state.binding.runtimeGeneration,
                      },
                    }),
                event,
                completedTurn: input.goalHoldTurn,
                next,
              });
              if (request !== undefined) releaseCapacityRequest(request);
              // App-owned background work will deliver its own wake when it has news.
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              const claimed = waitsForWake
                ? claimGoalHold(nativeThreadId, event, producer)
                : undefined;
              if (claimed !== undefined) {
                yield* pauseClaimedGoal(nativeThreadId, claimed, true).pipe(Effect.forkIn(scope));
                return;
              }
              yield* Effect.sleep(CODEX_GOAL_CONTINUATION_GRACE).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    return turnTerminalizationPermit
                      .withPermits(1)(
                        Effect.sync(() => claimGoalHold(nativeThreadId, event, producer)),
                      )
                      .pipe(
                        Effect.flatMap((hold) =>
                          hold === undefined
                            ? Effect.void
                            : pauseClaimedGoal(nativeThreadId, hold, false),
                        ),
                      );
                  }),
                ),
                Effect.andThen(
                  turnTerminalizationPermit.withPermits(1)(releaseGoalHold(nativeThreadId, event)),
                ),
                // The grace window starts when the turn completes, not when the fiber is scheduled.
                Effect.forkIn(scope, { startImmediately: true }),
              );
              return;
            }
            yield* emitRootTerminal(input.context, event);
          },
        );

        // A goal must not read as active once its run ends. Claiming the hold first
        // makes a turn Codex starts during the pause an orphan, which is stopped.
        const claimGoalHold = (
          nativeThreadId: string,
          expected: CodexRootTerminalEvent,
          producer: CodexRuntimeProducer,
        ) => {
          const hold = goalHolds.get(nativeThreadId);
          if (
            producer !== currentProducer ||
            !producer.active ||
            hold?.event !== expected ||
            hasGoalStop(nativeThreadId) ||
            goalsByNativeThread.get(nativeThreadId)?.status !== "active"
          ) {
            return undefined;
          }
          goalHolds.delete(nativeThreadId);
          // Keeps a turn Codex starts before settlement an orphan once the goal reads paused.
          return { hold, releaseStop: holdGoalStop(nativeThreadId) };
        };

        const pauseClaimedGoal = Effect.fnUntraced(function* (
          nativeThreadId: string,
          { hold, releaseStop }: NonNullable<ReturnType<typeof claimGoalHold>>,
          waitsForWake: boolean,
        ) {
          if (!waitsForWake) {
            yield* Effect.logWarning("orchestration-v2.codex-goal-continuation-expired", {
              nativeThreadId,
            });
          }
          if (waitsForWake) goalsPausedForWake.add(nativeThreadId);
          yield* client
            .request("thread/goal/set", { threadId: nativeThreadId, status: "paused" })
            .pipe(
              // The hold is already claimed, so an unanswered pause must not keep the run open.
              Effect.timeout("10 seconds"),
              Effect.flatMap(({ goal }) => {
                goalsByNativeThread.set(nativeThreadId, providerGoalFromCodex(goal));
                if (goal.status !== "paused") goalsPausedForWake.delete(nativeThreadId);
                return emitGoalUpdate(nativeThreadId);
              }),
              Effect.catch((cause) => {
                goalsPausedForWake.delete(nativeThreadId);
                return Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause });
              }),
              Effect.ensuring(
                turnTerminalizationPermit.withPermits(1)(settleGoalHold(hold, "completed")),
              ),
              Effect.ensuring(Effect.sync(releaseStop)),
            );
        });

        /** Hold the terminalization permit and remove the goalHolds entry before calling. */
        const settleGoalHold = Effect.fnUntraced(function* (
          hold: CodexGoalHold,
          status: "completed" | "interrupted",
        ) {
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: hold.context.projectionThreadId,
            providerTurn: hold.completedTurn,
            evidenceKind: hold.event.evidenceKind,
          });
          yield* emitRootTerminal(hold.context, { ...hold.event, status });
          yield* Deferred.succeed(hold.next, undefined);
          const nativeThreadId = hold.context.providerThread.nativeThreadRef?.nativeId;
          if (status === "completed" && nativeThreadId != null) {
            yield* samplePromptSuggestion(
              hold.context,
              nativeThreadId,
              hold.context.nativeTurnId,
            ).pipe(Effect.forkIn(scope));
          }
        });

        const releaseGoalHold = Effect.fnUntraced(function* (
          nativeThreadId: string,
          expected?: CodexRootTerminalEvent,
        ) {
          const hold = goalHolds.get(nativeThreadId);
          if (hold === undefined || hasGoalStop(nativeThreadId)) return;
          if (expected !== undefined && hold.event !== expected) return;
          // A queued release must leave a dead producer's hold for termination to fail.
          if (!(yield* canEmitFor((yield* CodexProducerContext) ?? currentProducer))) return;
          goalHolds.delete(nativeThreadId);
          yield* settleGoalHold(hold, "completed");
        });

        const flushReadyRootTerminals = Effect.fn("CodexAdapter.flushReadyRootTerminals")(
          function* () {
            const activeTurnContexts = Array.from((yield* Ref.get(activeTurns)).values());
            const readyEvents = yield* Ref.modify(deferredRootTerminals, (current) => {
              const updated = new Map(current);
              const ready: Array<{
                context: ActiveCodexTurnContext;
                event: CodexRootTerminalEvent;
              }> = [];
              for (const [nativeTurnId, deferred] of current) {
                if (
                  !activeTurnContexts.some((candidate) =>
                    isContinuedRunDescendant(candidate, deferred.context),
                  )
                ) {
                  updated.delete(nativeTurnId);
                  ready.push(deferred);
                }
              }
              return [ready, updated] as const;
            });
            for (const ready of readyEvents) {
              yield* emitRootTerminal(ready.context, ready.event);
            }
          },
        );

        const projectGeneratedImages = Effect.fn("CodexAdapter.projectGeneratedImages")(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
        ) {
          const state = imageTurns.get(nativeTurnId);
          const firstImageItemId = state?.saved.keys().next().value;
          if (state === undefined || firstImageItemId === undefined) return;
          const finalAnswer = state.answer;
          const text = appendGeneratedImageEmbeds(finalAnswer?.text ?? "", state.saved.values());
          if (text === (finalAnswer?.text ?? "")) {
            state.saved.clear();
            return;
          }
          const message = {
            id: finalAnswer?.id ?? `generated-image-message:${firstImageItemId}`,
            text,
            interrupted: finalAnswer?.interrupted === true,
          };
          state.answer = message;
          const artifacts = yield* buildAgentMessageArtifacts(context, message, true);
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CODEX_PROVIDER,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: artifacts.turnItem,
          });
          state.saved.clear();
        });

        const finalizeCodexTurn = (request: {
          readonly silenceOwner?: () =>
            | false
            | { failureCode: string; failureMessage: string; promptDropped?: true };
          readonly context: ActiveCodexTurnContext;
          readonly nativeTurnId: string;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc;
          readonly promptDropped?: true;
          readonly failureMessage?: string;
          readonly failureCode?: string | null;
          readonly continueRun?: boolean;
          readonly reportedAgentItemIds?: ReadonlySet<string>;
          readonly stalledRetry?: {
            readonly state: ActiveCodexProviderRetry;
            readonly failure: NonNullable<ActiveCodexTurnContext["latestProviderFailure"]>;
          };
          readonly evidenceKind?: "provider_result" | "attributed_abort" | "local_failure";
          readonly failureErrorInfo?: CodexErrorInfo;
          readonly nativeTerminal?: true;
        }) =>
          // Capacity continuation already holds the permit across finalization and restart.
          (request.continueRun ? Function.identity : turnTerminalizationPermit.withPermits(1))(
            Effect.gen(function* () {
              const current = (yield* Ref.get(activeTurns)).get(request.nativeTurnId);
              if (current !== request.context) return false;
              const decision = request.silenceOwner?.();
              if (decision === false) return false;
              const input = decision ? { ...request, ...decision } : request;
              if (input.stalledRetry !== undefined) {
                // Checked under the permit so item/started cannot clear the retry mid-finalize.
                const retries = yield* Ref.get(providerRetries);
                if (
                  retries.get(input.context.providerTurnId) !== input.stalledRetry.state ||
                  (yield* Ref.get(interruptingNativeTurns)).has(input.nativeTurnId)
                )
                  return false;
                input.context.latestProviderFailure ??= input.stalledRetry.failure;
              }
              input.context.fileChangeKindsByItem.clear();
              const providerRetry = yield* Ref.modify(providerRetries, (current) => {
                const retry = current.get(input.context.providerTurnId);
                if (retry === undefined) {
                  return [undefined, current] as const;
                }
                const updated = new Map(current);
                updated.delete(input.context.providerTurnId);
                return [retry, updated] as const;
              });
              if (
                providerRetry !== undefined &&
                !input.continueRun &&
                (providerRetry.context !== undefined ||
                  input.status !== "failed" ||
                  input.context.subagent !== null)
              ) {
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CODEX_PROVIDER,
                  turnItem: codexRetryTurnItem(
                    input.context,
                    providerRetry,
                    input.status === "failed" &&
                      providerRetry.context !== input.context &&
                      providerRetry.context !== undefined
                      ? "interrupted"
                      : providerTurnStatusToTerminal(input.status),
                    input.completedAt,
                  ),
                });
              }
              if (input.status !== "completed" && !input.continueRun) {
                yield* Ref.update(terminalizedNonCompletedNativeTurns, (current) => {
                  const updated = new Set(current);
                  for (const turn of continuedRuns.get(input.context.providerTurnId) ?? [
                    input.context,
                  ])
                    updated.add(turn.nativeTurnId);
                  return updated;
                });
              }
              // Replies still buffered at turn end never completed; one a later reply superseded
              // (as after a silent stream retry) is dropped, while the latest and async ones stay.
              const latestReply = input.context.latestAgentMessageId;
              yield* agentMessageDeltas.flushTurn(input.nativeTurnId, (id) =>
                !input.reportedAgentItemIds?.has(id) &&
                latestReply !== undefined &&
                id !== latestReply &&
                !input.context.asyncMessageIds.has(id)
                  ? "discard"
                  : "complete",
              );
              yield* reasoningDeltas.flushTurn(input.nativeTurnId);
              yield* planDeltas.flushTurn(input.nativeTurnId);
              for (const [key, part] of reasoningParts) {
                if (part.turnId === input.nativeTurnId) reasoningParts.delete(key);
              }
              // Failed compaction can end the turn without item/completed.
              for (const nativeItemId of input.context.compactionStartUsage.keys()) {
                yield* emitCompactionItem(
                  input.context,
                  nativeItemId,
                  providerTurnStatusToTerminal(input.status),
                  input.completedAt,
                );
              }
              yield* projectGeneratedImages(input.context, input.nativeTurnId);
              if (input.status !== "completed") {
                yield* clearImageWork(input.context);
              } else {
                const images = imageTurns.get(input.nativeTurnId);
                if (images !== undefined) {
                  yield* emitImageWorkState(input.context, images.running.size > 0);
                }
              }
              const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
              const activation =
                nativeThreadId == null ? undefined : goalActivations.get(nativeThreadId);
              const holdsForGoal =
                input.context.subagent === null &&
                input.status === "completed" &&
                nativeThreadId != null &&
                (goalsByNativeThread.get(nativeThreadId)?.status === "active" ||
                  (activation !== undefined && !activation.stopped));
              input.context.sourceHandoffTerminal?.(
                input.nativeTerminal === true &&
                  input.status === "completed" &&
                  !input.continueRun &&
                  !holdsForGoal,
              );
              const executedModel = input.context.reportedModel?.();
              const completedTurn: OrchestrationV2ProviderTurn = {
                id: input.context.providerTurnId,
                providerThreadId: input.context.providerThread.id,
                nodeId: input.context.providerNodeId,
                runAttemptId:
                  input.context.subagent === null ? input.context.input.attemptId : null,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: input.nativeTurnId,
                  strength: "strong",
                },
                ordinal: input.context.providerTurnOrdinal,
                status: input.status,
                startedAt: input.context.startedAt,
                completedAt: input.completedAt,
                ...(input.promptDropped === true ? { promptDropped: true } : {}),
                turnTokenUsage: completeCodexTurnTokenUsage(
                  usageStateForThread(
                    input.context.providerThread.nativeThreadRef?.nativeId ??
                      String(input.context.providerThread.id),
                  ),
                  input.nativeTurnId,
                  input.status === "completed",
                  executedModel,
                ),
                ...(executedModel === undefined ? {} : { model: executedModel }),
              };
              if (input.context.subagent !== null) {
                // If the parent and its subagent task have already ended, the provider turn's
                // terminal update can close the subscription. Publish both nodes before it.
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CODEX_PROVIDER,
                  node: {
                    id: input.context.providerNodeId,
                    threadId: input.context.projectionThreadId,
                    runId: null,
                    parentNodeId: null,
                    rootNodeId: input.context.rootNodeId,
                    kind: "root_turn",
                    status: input.status,
                    countsForRun: false,
                    providerThreadId: input.context.providerThread.id,
                    providerTurnId: input.context.providerTurnId,
                    nativeItemRef: input.context.subagent.task.nativeTaskRef,
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: input.context.providerNodeStartedAt,
                    completedAt: input.completedAt,
                  },
                });
                yield* emitProviderEvent({
                  type: "provider_thread.updated",
                  driver: CODEX_PROVIDER,
                  providerThread: {
                    ...input.context.providerThread,
                    status: "idle",
                    updatedAt: input.completedAt,
                  },
                });
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CODEX_PROVIDER,
                  node: {
                    id: input.context.subagent.subagentNodeId,
                    threadId: input.context.subagent.parentContext.projectionThreadId,
                    runId: input.context.subagent.parentContext.projectionRunId,
                    parentNodeId: input.context.subagent.parentContext.itemParentNodeId,
                    rootNodeId: input.context.subagent.parentContext.rootNodeId,
                    kind: "subagent",
                    status: input.status,
                    countsForRun: false,
                    providerThreadId: input.context.providerThread.id,
                    providerTurnId: input.context.subagent.parentContext.providerTurnId,
                    nativeItemRef: input.context.subagent.task.nativeTaskRef,
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: input.context.subagent.startedAt,
                    completedAt: input.completedAt,
                  },
                });
              }
              if (!holdsForGoal) {
                yield* emitProviderEvent({
                  type: "provider_turn.updated",
                  driver: CODEX_PROVIDER,
                  threadId: input.context.projectionThreadId,
                  providerTurn: completedTurn,
                  ...(input.nativeTerminal === true
                    ? { evidenceKind: "provider_result" as const }
                    : {}),
                });
              }
              if (input.context.subagent !== null) {
                yield* emitSubagentTaskUpdate({
                  subagent: input.context.subagent,
                  status: input.status,
                  completedAt: input.completedAt,
                });
                // Codex does not wake a completed parent turn, leaving child results unread.
                // Only direct children wake an idle root turn; grandchildren report to their
                // own parent, and running root turns receive results natively.
                const parent = input.context.subagent.parentContext;
                const parentNativeThreadId = parent.providerThread.nativeThreadRef?.nativeId;
                if (
                  continuationRequests !== undefined &&
                  parent.subagent === null &&
                  (input.status === "completed" || input.status === "failed") &&
                  !(yield* Ref.get(interruptingNativeTurns)).has(input.nativeTurnId) &&
                  !(yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(parent.nativeTurnId) &&
                  (parentNativeThreadId == null ||
                    (!capacityContinuations.has(parentNativeThreadId) &&
                      capacityByThread.get(parentNativeThreadId)?.state.phase !==
                        "awaiting_start")) &&
                  ![...(yield* Ref.get(activeTurns)).values()].some(
                    (active) =>
                      active.subagent === null &&
                      active.providerThread.id === parent.providerThread.id,
                  )
                ) {
                  const task = input.context.subagent.task;
                  yield* continuationRequests.offer({
                    threadId: parent.projectionThreadId,
                    providerThreadId: parent.providerThread.id,
                    driver: CODEX_PROVIDER,
                    detail: codexNativeSubagentDetail(task),
                    // The detail is the whole wake; Codex buffers no output for it.
                    delivery: "message_text",
                    notification: backgroundWorkNotification([
                      {
                        kind: "subagent",
                        label: codexNativeSubagentLabel(task),
                        outcome: input.status,
                        childThreadId: input.context.subagent.childThreadId,
                      },
                    ]),
                  });
                }
              }
              const evidence = input.context.silenceEvidence;
              const retainSilentWriters =
                !!evidence?.writers.size &&
                (input.silenceOwner !== undefined || evidence.recovered === true);
              if (input.status === "interrupted" || input.status === "failed") {
                if (!retainSilentWriters)
                  yield* terminalizeRunningCommandItems(
                    input.context,
                    input.nativeTurnId,
                    input.status,
                    input.completedAt,
                  );
                yield* terminalizeMcpCaptures(input.context, input.nativeTurnId);
              }
              const unfinishedToolStatus: "cancelled" | "interrupted" | "failed" =
                input.status === "interrupted" || input.status === "failed"
                  ? input.status
                  : "cancelled";
              // A completed turn does not establish whether an unfinished search succeeded.
              for (const item of input.context.runningWebSearchItems.values()) {
                const artifacts = yield* buildWebSearchArtifacts({
                  context: input.context,
                  item,
                  status: unfinishedToolStatus,
                  updatedAt: input.completedAt,
                });
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CODEX_PROVIDER,
                  node: artifacts.node,
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CODEX_PROVIDER,
                  turnItem: artifacts.turnItem,
                });
              }
              input.context.runningWebSearchItems.clear();
              for (const item of input.context.runningFileChangeItems.values()) {
                yield* emitFileChangeArtifacts(input.context, item, {
                  status: unfinishedToolStatus,
                  updatedAt: input.completedAt,
                });
              }
              input.context.runningFileChangeItems.clear();
              yield* terminalizeRunningDynamicTools(
                input.context,
                input.nativeTurnId,
                unfinishedToolStatus,
                input.completedAt,
                input.status === "interrupted" || input.status === "failed",
              );
              if (input.context.subagent === null && !input.continueRun) {
                yield* emitOrDeferRootTerminal({
                  ...input,
                  executedModel,
                  ...(providerRetry === undefined ? {} : { providerRetry }),
                  ...(holdsForGoal ? { goalHoldTurn: completedTurn } : {}),
                });
              }
              failoverNativeEvidence.forget(input.nativeTurnId);
              const waiter = (yield* Ref.get(turnWaiters)).get(input.nativeTurnId);
              if (waiter !== undefined) {
                yield* Deferred.succeed(waiter, undefined);
              }
              const interruptInProgress = (yield* Ref.get(interruptingNativeTurns)).has(
                input.nativeTurnId,
              );
              const retainSettledContext =
                retainSilentWriters ||
                (input.status === "completed" &&
                  (yield* turnHasRetainedBackgroundWork(input.nativeTurnId)));
              // A held goal predicts when settleGoalHold completes it.
              if (
                input.status === "completed" &&
                input.context.subagent === null &&
                !input.continueRun &&
                !holdsForGoal &&
                nativeThreadId != null
              ) {
                yield* samplePromptSuggestion(
                  input.context,
                  nativeThreadId,
                  input.nativeTurnId,
                ).pipe(Effect.forkIn(scope));
              }
              if (retainSettledContext) {
                yield* Ref.update(settledTurns, (current) => {
                  const updated = new Map(current);
                  updated.set(input.nativeTurnId, input.context);
                  return updated;
                });
                // Recheck after recording settlement; background work may have finished before a settled turn existed to release.
                yield* releaseSettledTurnIfIdle(input.nativeTurnId);
                const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(
                  input.nativeTurnId,
                );
                if (
                  !retainSilentWriters &&
                  nativeThreadId != null &&
                  commands !== undefined &&
                  commands.size > 0
                ) {
                  // Fork requests off the notification reader so it can read their responses.
                  yield* settleExitedCommandItems(nativeThreadId, input.nativeTurnId).pipe(
                    Effect.forkIn(scope, { startImmediately: true }),
                  );
                }
              }
              yield* Ref.update(activeTurns, (current) => {
                const updated = new Map(current);
                updated.delete(input.nativeTurnId);
                return updated;
              });
              if (input.context.nativeStartReady !== undefined) {
                yield* Deferred.succeed(input.context.nativeStartReady, undefined);
              }
              if (!input.continueRun && input.context.capacityRetryPending !== undefined) {
                yield* Deferred.succeed(input.context.capacityRetryPending, undefined);
              }
              yield* flushReadyRootTerminals();
              if (!retainSettledContext && !interruptInProgress) {
                yield* Ref.update(runningCommandItemsByTurn, (current) => {
                  if (!current.has(input.nativeTurnId)) {
                    return current;
                  }
                  const updated = new Map(current);
                  updated.delete(input.nativeTurnId);
                  return updated;
                });
                yield* Ref.update(runningDynamicToolsByTurn, (current) => {
                  if (!current.has(input.nativeTurnId)) {
                    return current;
                  }
                  const updated = new Map(current);
                  updated.delete(input.nativeTurnId);
                  return updated;
                });
              }
              if (!retainSettledContext) {
                imageTurns.delete(input.nativeTurnId);
              }
              return true;
            }),
          );

        // A retry that ends on 429 is the same exhaustion responseTooManyFailedAttempts reports.
        const failStalledProviderRetry = Effect.fn("CodexAdapter.failStalledProviderRetry")(
          function* (
            context: ActiveCodexTurnContext,
            state: ActiveCodexProviderRetry,
            errorInfo: CodexErrorInfo | null | undefined,
          ) {
            const generic429 =
              state.failure.class === "transport_error" &&
              state.failure.code === state.nativeCode &&
              codexErrorHttpStatus(errorInfo) === 429;
            const quotaMessage =
              generic429 && /\byou['’]ve hit your usage limit\b/i.test(state.failure.message);
            const finalized = yield* finalizeCodexTurn({
              context,
              nativeTurnId: context.nativeTurnId,
              status: "failed",
              completedAt: yield* DateTime.now,
              stalledRetry: {
                state,
                failure: {
                  nativeMessage: state.nativeMessage,
                  nativeCode: state.nativeCode,
                  ...(state.errorInfo === undefined ? {} : { errorInfo: state.errorInfo }),
                  needsQuotaCheck: generic429 && !quotaMessage,
                  failure: {
                    ...state.failure,
                    retryable: false,
                    ...(quotaMessage ? { class: "usage_limit" } : {}),
                  },
                },
              },
            });
            if (!finalized) return;
            const nativeThreadId = yield* getNativeThreadId(context.providerThread);
            yield* client
              .request("turn/interrupt", { threadId: nativeThreadId, turnId: context.nativeTurnId })
              .pipe(
                Effect.timeout("10 seconds"),
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.codex-stalled-retry-interrupt-failed", {
                    nativeThreadId,
                    nativeTurnId: context.nativeTurnId,
                    cause,
                  }),
                ),
              );
          },
        );
        const silenceStops = new WeakMap<ActiveCodexTurnContext, SilenceStop>();
        // Jones: watches a root turn from Codex's acknowledgement of `turn/start`, including one
        // still waiting for `turn/started`. The guard counts the whole native thread's frames and
        // open work, so a turn queued behind a busy one is not silent. A provider retry and a stop
        // keep their own deadlines.
        const armTurnSilenceWatch = Effect.fn("CodexAdapter.armTurnSilenceWatch")((
          producer: CodexRuntimeProducer,
          context: ActiveCodexTurnContext,
        ) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          const evidence = context.silenceEvidence;
          if (nativeThreadId == null || context.subagent !== null || !evidence) return Effect.void;
          const turnId = context.nativeTurnId;
          const owns = () =>
            ownsNativeBinding(producer, nativeThreadId, context.providerThread.id) &&
            Ref.getUnsafe(activeTurns).get(turnId) === context &&
            !Ref.getUnsafe(interruptingNativeTurns).has(turnId) &&
            !holdsRetryDeadline(Ref.getUnsafe(providerRetries), context.providerTurnId) &&
            !nativeStopsEnqueued.has(context) &&
            !hasGoalStop(nativeThreadId) &&
            (context.queuedRootStop === undefined ||
              !Deferred.isDoneUnsafe(context.queuedRootStop.authorized));
          const params = { threadId: nativeThreadId, turnId };
          return turnSilence
            .watch({
              runtimeGeneration: producer.generation,
              nativeThreadId,
              nativeTurnId: turnId,
              isCurrent: Effect.map(
                Ref.get(activeTurns),
                (turns) => producer.active && turns.get(context.nativeTurnId) === context,
              ),
              isSuppressed: Effect.gen(function* () {
                return (
                  holdsRetryDeadline(yield* Ref.get(providerRetries), context.providerTurnId) ||
                  (yield* Ref.get(interruptingNativeTurns)).has(context.nativeTurnId)
                );
              }),
              onSilent: (silentMs, observation) =>
                recoverSilentCodexTurn({
                  ...params,
                  observation,
                  owns,
                  read: readCodexSilenceTurn(producer.client, params),
                  writers: evidence.writers,
                  delivered: () => context.promptPending === false,
                  track: (item) =>
                    turnTerminalizationPermit.withPermits(1)(
                      Effect.suspend(() => (owns() ? trackOpenItem(context, item) : Effect.void)),
                    ),
                  observeTerminal: (payload) =>
                    turnTerminalizationPermit.withPermits(1)(
                      Effect.gen(function* () {
                        if (!owns()) return;
                        evidence.recovered = true;
                        silenceFences.hold(
                          producer,
                          nativeThreadId,
                          turnId,
                          evidence.writers,
                          false,
                        );
                        yield* observeNativeTerminal(producer, payload);
                      }),
                    ),
                  interrupt: (canEnqueue, onEnqueued) =>
                    requestAdmission("turn/interrupt", params, producer).pipe(
                      Effect.andThen(
                        withRequestAdmission(producer.client.request("turn/interrupt", params), {
                          onEnqueued,
                          canEnqueue: () => canEnqueue() && !observedNativeTerminals.has(context),
                        }),
                      ),
                    ),
                  completeItem: handleCompletedItem,
                  complete: (payload) =>
                    Ref.getUnsafe(activeTurns).get(turnId) === context &&
                    ownsNativeBinding(producer, nativeThreadId, context.providerThread.id)
                      ? handleNativeCompletion(payload)
                      : Effect.void,
                  fence: (proof) => {
                    if (proof) silenceStops.set(context, proof);
                    else silenceStops.delete(context);
                  },
                  fail: (confirmed, dropped, incomplete) =>
                    DateTime.now.pipe(
                      Effect.flatMap((now) =>
                        finalizeCodexTurn({
                          context,
                          nativeTurnId: turnId,
                          status: "failed",
                          completedAt: now,
                          evidenceKind: "local_failure",
                          silenceOwner: () => {
                            if (
                              !owns() ||
                              (observedNativeTerminals.has(context) &&
                                !silenceStops.get(context)?.terminal)
                            )
                              return false;
                            // Recheck after acquiring the same permit as item/started.
                            const stopped =
                              confirmed &&
                              evidence.writers.size === 0 &&
                              !Ref.getUnsafe(runningCommandItemsByTurn).get(turnId)?.size;
                            silenceFences.hold(
                              producer,
                              nativeThreadId,
                              turnId,
                              evidence.writers,
                              incomplete,
                            );
                            return {
                              ...(dropped && context.promptPending === true
                                ? { promptDropped: true as const }
                                : {}),
                              failureMessage: codexTurnSilenceMessage(
                                silentMs,
                                observation.progressed,
                                stopped,
                              ),
                              failureCode: stopped
                                ? "codex_silence_stop_confirmed"
                                : CODEX_TURN_SILENT,
                            };
                          },
                        }),
                      ),
                      Effect.asVoid,
                      Effect.orDie,
                    ),
                }).pipe(Effect.provideService(CodexProducerContext, producer)),
            })
            .pipe(Effect.forkIn(producer.scope, { startImmediately: true }), Effect.asVoid);
        });
        // Jones hooks around upstream's capacity retry: only a turn whose start
        // owner is still the current binding may continue, and the continuation
        // is sent by that owner with its retained settings.
        const capacityRetryAdmissible = (context: ActiveCodexTurnContext) => {
          const owner = capacityByTurn.get(context.nativeTurnId);
          return (
            owner !== undefined &&
            owner.input.nativeCreationGuard === undefined &&
            currentCapacityBinding(owner)
          );
        };
        const capacityRestartAdmitted = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
        ) {
          const owner = capacityByTurn.get(context.nativeTurnId);
          if (owner === undefined || !currentCapacityBinding(owner)) return false;
          if (adapterOptions.resolveRuntime === undefined) return true;
          const current = yield* adapterOptions.resolveRuntime.pipe(
            Effect.scoped,
            Effect.timeout("30 seconds"),
            Effect.exit,
          );
          return (
            current._tag === "Success" &&
            current.value.revision === currentProducer.resolvedRuntime?.revision &&
            currentCapacityBinding(owner)
          );
        });
        const startCapacityContinuation = (failed: ActiveCodexTurnContext) =>
          Effect.suspend(() => {
            const owner = capacityByTurn.get(failed.nativeTurnId);
            if (owner === undefined)
              return Effect.fail(
                toProtocolError("Codex capacity continuation lost its start owner."),
              );
            const binding = runtimeBinding(
              failed.providerThread,
              owner.state.binding.runtimeGeneration,
            );
            if (binding === undefined)
              return Effect.fail(
                toProtocolError("Codex capacity continuation lost its native binding."),
              );
            const request = makeCapacityContinuationRequest(owner, failed);
            return sendCapacityTurn(request, request.state.retryOrdinal).pipe(
              Effect.provideService(CurrentStartedTurnContinuation, {
                runId: failed.input.runId,
                attemptId: failed.input.attemptId,
                binding,
              }),
              Effect.onError(() =>
                request.startDispatched
                  ? request.state.phase === "awaiting_start"
                    ? finishUnknownCapacityStart(request)
                    : Effect.void
                  : Effect.sync(() => {
                      reduceCapacity(request, { type: "cancel", reason: "runtime_changed" });
                      releaseCapacityRequest(request);
                    }),
              ),
            );
          });

        // Codex can end an overloaded turn without retry advice. Continue its
        // persisted history with empty input instead of resending the user message.
        const retryCapacityFailure = Effect.fn("CodexAdapter.retryCapacityFailure")(function* (
          terminal: Parameters<typeof finalizeCodexTurn>[0],
        ) {
          const context = terminal.context;
          const code =
            terminal.failureErrorInfo == null
              ? context.latestProviderFailure?.nativeCode
              : codexErrorInfoCode(terminal.failureErrorInfo);
          const lateInterrupt =
            code === "other" &&
            // Empty continuations have no prompt to acknowledge. Only the first
            // retry can rely on a recorded prompt alone.
            context.promptPending !== true &&
            (context.modelOutputSinceLateInterrupt === true ||
              ((context.lateInterruptRetryAttempt ?? 0) === 0 &&
                context.promptPending === false)) &&
            Option.isSome(
              decodeLateInterrupt(
                terminal.failureMessage ?? context.latestProviderFailure?.nativeMessage,
              ),
            );
          if (
            terminal.status !== "failed" ||
            // Jones hook: exact capacity text and native retry ownership.
            (!lateInterrupt &&
              !capacityRetryFacts.retryable(
                context,
                terminal.failureMessage === undefined
                  ? undefined
                  : {
                      code:
                        terminal.failureErrorInfo == null
                          ? null
                          : codexErrorInfoCode(terminal.failureErrorInfo),
                      message: terminal.failureMessage,
                    },
              )) ||
            !capacityRetryAdmissible(context) ||
            context.subagent !== null ||
            (context.input.message.attachments.length === 0 &&
              context.input.message.text.trim().toLowerCase() === "/compact")
          )
            return false;

          return yield* turnTerminalizationPermit.withPermits(1)(
            Effect.gen(function* () {
              if ((yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context) return true;
              if (context.capacityRetryPending !== undefined) return true;
              const maxAttempts = lateInterrupt
                ? CODEX_LATE_INTERRUPT_MAX_RETRIES
                : CODEX_CAPACITY_MAX_RETRIES;
              const priorAttempts =
                (lateInterrupt
                  ? context.lateInterruptRetryAttempt
                  : context.capacityRetryAttempt) ?? 0;
              // Jones failover hook: an overload that used every retry raises failover once.
              if (
                !lateInterrupt &&
                priorAttempts >= maxAttempts &&
                !(yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
              )
                capacityRetryFacts.markExhausted(context);
              if (
                priorAttempts >= maxAttempts ||
                (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
              )
                return false;

              const attempt = priorAttempts + 1;
              if (lateInterrupt) context.lateInterruptRetryAttempt = attempt;
              else context.capacityRetryAttempt = attempt;
              const pending = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
              context.capacityRetryPending = pending;
              const retryDelayMs = codexCapacityRetryPolicy.delayMs(attempt);
              const now = yield* DateTime.now;
              const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
              const state: ActiveCodexProviderRetry = {
                context: previous?.context ?? context,
                nativeMessage:
                  terminal.failureMessage ??
                  context.latestProviderFailure?.nativeMessage ??
                  "Selected model is at capacity.",
                nativeCode: code ?? null,
                failure: makeProviderFailure({
                  message:
                    context.latestProviderFailure?.failure.message ?? terminal.failureMessage,
                  code,
                  class: "provider_error",
                  retryable: true,
                }),
                retry: { attempt, maxAttempts, retryDelayMs },
                itemOrdinal:
                  previous?.itemOrdinal ??
                  (yield* resolveItemOrdinal(context, codexFailureItemKey(context))),
                id: previous === undefined ? codexFailureItemId(context) : previous.id,
                startedAt: previous?.startedAt ?? now,
              };
              yield* Ref.update(providerRetries, (current) =>
                new Map(current).set(context.providerTurnId, state),
              );
              const sleepingThreadId = context.providerThread.nativeThreadRef?.nativeId;
              if (sleepingThreadId != null)
                sleepingCapacityRetries.set(sleepingThreadId, { terminal, retry: state });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: codexRetryTurnItem(context, state, "running", now),
              });
              yield* Effect.sleep(retryDelayMs).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const nativeThreadId = yield* getNativeThreadId(context.providerThread);
                    // Jones hook: the retry belongs to its start owner's runtime and binding.
                    if (!(yield* capacityRestartAdmitted(context))) {
                      const owner = capacityByTurn.get(terminal.nativeTurnId);
                      if (owner !== undefined)
                        yield* cancelCapacityRequest(owner, "runtime_changed");
                      return;
                    }
                    const claimed = yield* turnTerminalizationPermit.withPermits(1)(
                      Effect.gen(function* () {
                        // Jones: Stop, cancellation or an adopted goal successor unschedules the retry.
                        const scheduled =
                          sleepingCapacityRetries.get(nativeThreadId)?.terminal === terminal;
                        if (scheduled) sleepingCapacityRetries.delete(nativeThreadId);
                        if (
                          !scheduled ||
                          (yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context ||
                          hasGoalStop(nativeThreadId) ||
                          (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
                        )
                          return false;
                        capacityContinuations.set(nativeThreadId, { context, retry: state });
                        yield* finalizeCodexTurn({ ...terminal, continueRun: true });
                        return true;
                      }),
                    );
                    if (!claimed) return;
                    // Notifications before the RPC response also take the terminalization permit.
                    yield* startCapacityContinuation(context).pipe(
                      Effect.catch((cause) =>
                        Effect.gen(function* () {
                          if (yield* Deferred.isDone(pending)) return;
                          yield* Effect.logWarning(
                            "orchestration-v2.codex-capacity-retry-start-failed",
                            {
                              providerTurnId: context.providerTurnId,
                              cause,
                            },
                          );
                          yield* emitProviderEvent({
                            type: "turn_item.updated",
                            driver: CODEX_PROVIDER,
                            turnItem: codexRetryTurnItem(
                              context,
                              state,
                              "failed",
                              yield* DateTime.now,
                            ),
                          });
                          yield* Deferred.succeed(pending, undefined);
                          const limited = cause._tag === "CodexRoutedAccountUsageLimit";
                          yield* turnTerminalizationPermit.withPermits(1)(
                            emitOrDeferRootTerminal({
                              ...terminal,
                              providerRetry: state,
                              ...(limited
                                ? {
                                    evidenceKind: "local_failure" as const,
                                    failureCode: "usageLimitExceeded",
                                    failureErrorInfo: "usageLimitExceeded" as const,
                                    failureMessage: cause.message,
                                  }
                                : {}),
                            }),
                          );
                        }),
                      ),
                      Effect.ensuring(
                        Effect.sync(() => {
                          if (capacityContinuations.get(nativeThreadId)?.context === context)
                            capacityContinuations.delete(nativeThreadId);
                        }),
                      ),
                    );
                  }),
                ),
                Effect.forkIn(scope, { startImmediately: true }),
              );
              return true;
            }),
          );
        });
        const handleNativeCompletion = Effect.fn("CodexAdapter.handleNativeCompletion")(function* (
          payload: CodexSchema.V2TurnCompletedNotification,
        ): Effect.fn.Return<void> {
          const binding = {
            runtimeGeneration: ((yield* CodexProducerContext) ?? currentProducer).generation,
            nativeThreadId: payload.threadId,
          };
          if (handoffCompaction.ownsTurn(binding, payload.turn.id)) {
            yield* handoffCompaction.completed(
              binding,
              payload.turn.id,
              payload.turn.status === "completed",
            );
            return;
          }
          const request =
            capacityByTurn.get(payload.turn.id) ?? capacityByThread.get(payload.threadId);
          if (
            request !== undefined &&
            request.state.binding.nativeThreadId === payload.threadId &&
            request.state.phase === "awaiting_start"
          ) {
            if (
              request.earlyStarts.size + request.earlyErrors.size + request.earlyCompletions.size >=
              32
            ) {
              yield* finishUnknownCapacityStart(request);
            } else {
              request.earlyCompletions.set(payload.turn.id, payload);
            }
            return;
          }
          const compacted = yield* Ref.modify(threadsAwaitingContextRestore, (current) => {
            if (!current.has(payload.threadId)) return [false, current] as const;
            const next = new Set(current);
            next.delete(payload.threadId);
            return [true, next] as const;
          });
          if (compacted && !compactionKeepsAdditionalContext)
            // Fork requests off the notification reader so it can read their responses.
            yield* restoreAdditionalContext(
              payload.threadId,
              ((yield* CodexProducerContext) ?? currentProducer).client,
            ).pipe(Effect.forkIn(scope, { startImmediately: true }));

          yield* endOrphanTurn(payload.threadId, payload.turn.id);
          const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
          if (context?.providerThread.nativeThreadRef?.nativeId !== payload.threadId) {
            return;
          }
          // Jones: the closing items can hold the only record that Codex read a steer.
          for (const item of payload.turn.items) {
            if (item.type === "userMessage") yield* markSteerRecorded(context, item.clientId);
          }
          const producer = (yield* CodexProducerContext) ?? currentProducer;
          const nativeStatus = mapCodexTurnStatus(payload.turn.status);
          interruptedSteers.terminal(
            producer.generation,
            payload.threadId,
            payload.turn.id,
            nativeStatus === "interrupted" ? context : undefined,
          );
          if (nativeStatus === "interrupted" && silenceStops.has(context)) {
            const captured = yield* turnTerminalizationPermit.withPermits(1)(
              Effect.gen(function* () {
                const proof = silenceStops.get(context);
                if (
                  !proof ||
                  Ref.getUnsafe(activeTurns).get(context.nativeTurnId) !== context ||
                  !ownsNativeBinding(producer, payload.threadId, context.providerThread.id) ||
                  Ref.getUnsafe(interruptingNativeTurns).has(context.nativeTurnId)
                )
                  return false;
                proof.terminal = payload;
                for (const item of payload.turn.items) yield* trackOpenItem(context, item);
                return true;
              }),
            );
            if (captured) return;
          }
          if (completionProvesQueuedInput(payload.turn)) {
            yield* confirmQueuedInlineDelivery(context, producer, payload.threadId);
          }
          const status =
            nativeStatus === "completed" &&
            nativeStopsEnqueued.has(context) &&
            (yield* Ref.get(interruptingNativeTurns)).has(payload.turn.id)
              ? "interrupted"
              : nativeStatus;
          // Codex can acknowledge turn/start before recording the user message.
          const promptDropped =
            nativeStatus === "interrupted" &&
            context.promptPending === true &&
            !payload.turn.items.some((item) => item.type === "userMessage");
          const terminal = {
            context,
            nativeTurnId: payload.turn.id,
            status,
            ...(context.providerThread.nativeThreadRef?.nativeId === payload.threadId
              ? { nativeTerminal: true as const }
              : {}),
            completedAt: codexTimestamp(payload.turn.completedAt),
            reportedAgentItemIds: new Set(
              payload.turn.items.filter((item) => item.type === "agentMessage").map(({ id }) => id),
            ),
            ...(promptDropped ? { promptDropped: true as const } : {}),
            ...(payload.turn.error?.message === undefined
              ? {}
              : {
                  failureMessage: payload.turn.error.message,
                  ...(payload.turn.error.codexErrorInfo == null
                    ? {}
                    : { failureErrorInfo: payload.turn.error.codexErrorInfo }),
                }),
          };
          // Codex reports a tool that lost its helper only to the model, and completes the turn.
          if (
            context.subagent === null &&
            status !== "interrupted" &&
            (yield* producer.programReplaced)
          ) {
            yield* emitSystemNotice(
              context,
              `codex-program-replaced:${payload.turn.id}`,
              "Codex was updated outside T3 Code",
              "Send another message if a tool failed. Codex was updated.",
              "warning",
            );
          }
          if (!(yield* retryCapacityFailure(terminal))) yield* finalizeCodexTurn(terminal);
        });
        yield* client.handleServerNotification("turn/completed", handleNativeCompletion);

        // Jones: an unconfirmed native start is never replayed. When the start was
        // upstream's capacity continuation, the failed turn it continued ends here.
        const finishUnknownCapacityStart = Effect.fn("CodexAdapter.finishUnknownCapacityStart")(
          function* (request: CapacityRequest, status: "failed" | "interrupted" = "failed") {
            if (request.startDispatched) {
              if (request.lateStartDispatch === undefined) nativeStartUnknown = true;
              else lateStarts.markUnknown(request.lateStartDispatch);
            }
            yield* request.forwardPendingStartStop ?? Effect.void;
            const reconcileInline = request.reconcileLateInline;
            request.reconcileLateInline = undefined;
            yield* reconcileInline ?? Effect.void;
            reduceCapacity(request, {
              type: "startUnknown",
              retryOrdinal: request.state.retryOrdinal,
            });
            const context = request.continuationOf ?? request.acknowledgedContext;
            if (context === undefined || request.terminalEmitted) {
              releaseCapacityRequest(request);
              return;
            }
            request.terminalEmitted = true;
            const nativeThreadId = request.state.binding.nativeThreadId;
            // Upstream's continueRun finalization moved the retry item into the
            // continuation entry; a sleeping retry still keeps it in providerRetries.
            const continuation = capacityContinuations.get(nativeThreadId);
            const continuedRetry =
              continuation?.context === context ? continuation.retry : undefined;
            if (continuedRetry !== undefined) capacityContinuations.delete(nativeThreadId);
            const providerRetry = yield* Ref.modify(providerRetries, (current) => {
              const retry = current.get(context.providerTurnId);
              if (retry === undefined) return [continuedRetry, current] as const;
              const updated = new Map(current);
              updated.delete(context.providerTurnId);
              return [retry, updated] as const;
            });
            if (providerRetry !== undefined)
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: codexRetryTurnItem(context, providerRetry, status, yield* DateTime.now),
              });
            if (context.capacityRetryPending !== undefined)
              yield* Deferred.succeed(context.capacityRetryPending, undefined);
            const base = {
              type: "turn.terminal" as const,
              evidenceKind: "local_failure" as const,
              driver: CODEX_PROVIDER,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              runOrdinal: context.input.runOrdinal,
              threadDisposition: "broken" as const,
            };
            const event: CodexRootTerminalEvent =
              status === "interrupted"
                ? { ...base, status: "interrupted", failure: null }
                : {
                    ...base,
                    status: "failed",
                    failureItemOrdinal: yield* resolveItemOrdinal(
                      context,
                      `terminal-failure:${context.providerTurnId}`,
                    ),
                    failure: makeProviderFailure({
                      class: "unknown",
                      code: "codex_start_unknown",
                      message:
                        "Codex did not confirm the continuation start. The request will not be replayed.",
                      retryable: false,
                    }),
                  };
            releaseCapacityRequest(request);
            if (
              Array.from((yield* Ref.get(activeTurns)).values()).some((candidate) =>
                isContinuedRunDescendant(candidate, context),
              )
            ) {
              yield* Ref.update(deferredRootTerminals, (current) =>
                new Map(current).set(context.nativeTurnId, { context, event }),
              );
            } else {
              yield* emitRootTerminal(context, event);
            }
          },
        );
        const cancelCapacityRequest = Effect.fn("CodexAdapter.cancelCapacityRequest")(function* (
          request: CapacityRequest,
          reason: CodexCapacityCancellationReason,
        ) {
          if (request.state.phase === "awaiting_start") {
            if (reason === "stop") request.stopRequested = true;
            yield* finishUnknownCapacityStart(
              request,
              reason === "stop" ? "interrupted" : "failed",
            );
            if (request.pendingStartCancelled !== undefined)
              yield* Deferred.succeed(request.pendingStartCancelled, undefined);
            return;
          }
          reduceCapacity(request, { type: "cancel", reason });
          // A capacity retry still waiting on upstream's delay ends with its owner.
          const sleeping = withdrawSleepingCapacityRetry(request);
          if (sleeping === undefined) return;
          const status = reason === "runtime_changed" ? "failed" : "interrupted";
          yield* finalizeCodexTurn({
            context: sleeping.terminal.context,
            nativeTurnId: sleeping.terminal.nativeTurnId,
            status,
            completedAt: yield* DateTime.now,
            evidenceKind: "local_failure",
            ...(status === "failed"
              ? {
                  failureMessage:
                    "Codex runtime or binding changed while waiting for capacity. Send a new message to continue.",
                  failureCode: "serverOverloaded",
                }
              : {}),
          });
        });
        const sendCapacityTurn = Effect.fn("CodexAdapter.sendCapacityTurn")(function* (
          request: CapacityRequest,
          retryOrdinal: number,
        ) {
          if (hasUnknownNativeStart() || !currentCapacityBinding(request)) {
            return yield* toProtocolError(
              "Codex continuation does not match the current session and native binding.",
            );
          }
          if (request.input.nativeCreationGuard !== undefined && retryOrdinal !== 0)
            return yield* toProtocolError("Native creation cannot replay a provider start.");
          if (request.input.nativeCreationGuard !== undefined)
            yield* NativeProvider.assertNativeProviderStartOperation(
              request.input.nativeCreationGuard,
              request.input.threadId,
              request.input.runId,
            );
          yield* NativeProvider.revalidateNativeProviderGuard(request.input.nativeCreationGuard, {
            threadId: request.input.threadId,
            cwd: request.input.runtimePolicy.cwd,
            runtimeGeneration: currentProducer.generation,
          });
          yield* request.input.revalidateStartAdmission ?? Effect.void;
          if (
            request.state.phase !== "awaiting_start" ||
            request.state.retryOrdinal !== retryOrdinal
          )
            return;
          if (!currentCapacityBinding(request))
            return yield* toProtocolError("Native physical binding changed before send.");
          const continuity = yield* bindContinuity(request.input, currentProducer);
          const projection =
            continuity === undefined ? undefined : yield* continuity.turnStartContext;
          const continuityContext =
            projection?.outcome === "context" ? codexContinuityContext(projection.text) : undefined;
          if (continuityContext === null)
            return yield* new GoalContinuityError({ reason: "projection_too_large" });
          // Retries resend no prompt, so they carry no submission trigger.
          const turnTrigger =
            retryOrdinal === 0 && request.params.input.length > 0
              ? codexTurnTrigger(request.input)
              : undefined;
          const params = {
            ...request.params,
            ...(turnTrigger === undefined ? {} : { turnTrigger }),
            ...(projection?.outcome === "context"
              ? {
                  additionalContext: {
                    ...request.params.additionalContext,
                    ...continuityContext,
                  },
                }
              : {}),
          };
          const inlineHistory = retryOrdinal === 0 ? yield* CodexInlineHistoryStart : undefined;
          // A retry has no app start of its own, so the Stop that cancelled it is its evidence.
          const stoppedByApp =
            retryOrdinal === 0
              ? yield* CodexPendingStartStop
              : Effect.sync(() => request.stopRequested === true);
          const promptedInline =
            inlineHistory !== undefined &&
            (request.input.inlineContextLength ?? 0) > 0 &&
            params.input.some((item) => item.type === "text");
          const terminalReceipt =
            promptedInline && inlineHistory.hasPendingHandoffs
              ? yield* Deferred.make<CodexStartTerminal | null>()
              : undefined;
          const startOrTerminal = yield* Deferred.make<void>();
          const startCancelled = yield* Deferred.make<void>();
          if (continuity !== undefined && !(yield* continuity.checkContinuation))
            return yield* new GoalContinuityError({ reason: "recovery_required" });
          if (!currentCapacityBinding(request))
            return yield* toProtocolError(
              "Native physical binding changed during continuity recovery.",
            );
          yield* assertControlAdmission(
            providerThreadTarget(request.input.providerThread, request.input.threadId),
          );
          yield* request.input.revalidateStartAdmission ?? Effect.void;
          const producer = currentProducer;
          yield* startup.stage("account verification");
          yield* requireRoutedCodexUsage(
            producer.client,
            request.input.runtimePolicy,
            codexProducerEnvironment(producer),
            retryOrdinal === 0,
          );
          const onPromptOffer = retryOrdinal === 0 ? request.input.onPromptOffer : undefined;
          yield* onPromptOffer ?? Effect.void;
          // Stop can commit while the account RPCs or the offer record are outstanding.
          if (
            request.input.runtimePolicy.autoAccountDigest !== undefined ||
            onPromptOffer !== undefined
          )
            yield* request.input.revalidateStartAdmission ?? Effect.void;
          if (!currentCapacityBinding(request))
            return yield* toProtocolError("Native physical binding changed before dispatch.");
          // A native goal successor may have been adopted while admission ran.
          if (
            request.state.phase !== "awaiting_start" ||
            request.state.retryOrdinal !== retryOrdinal
          )
            return;
          const binding = request.state.binding;
          if (
            hasUnknownNativeStart() ||
            lateStarts.blocksStart(binding) ||
            hasPendingRootStop(producer, binding.nativeThreadId)
          )
            return yield* toProtocolError(
              "The original Codex start no longer has safe native admission.",
            );
          const currentGeneration = () =>
            ownsNativeBinding(producer, binding.nativeThreadId, binding.providerThreadId)
              ? producer.generation
              : undefined;
          // Completion can retire the old context while the start is in flight.
          // Keep its ownership across the reply, as in upstream's start path.
          const previousTurns = new Map([
            ...Ref.getUnsafe(settledTurns),
            ...Ref.getUnsafe(activeTurns),
          ]);
          const replyTurnOwner = (turnId: string) =>
            previousTurns.get(turnId) ??
            Ref.getUnsafe(activeTurns).get(turnId) ??
            Ref.getUnsafe(settledTurns).get(turnId);
          const inlineBinding = promptedInline
            ? runtimeBinding(request.input.providerThread, producer.generation)
            : undefined;
          const isAwaitingStart = () =>
            request.state.phase === "awaiting_start" && request.state.retryOrdinal === retryOrdinal;
          const dispatchBudget = retryOrdinal === 0 ? yield* startup.dispatch : undefined;
          const enqueued = Deferred.makeUnsafe<void>();
          const onEnqueued = () => {
            request.startSent = true;
            dispatchBudget?.enqueued();
            Deferred.doneUnsafe(enqueued, Effect.void);
            sourceHandoffs.forget(binding.nativeThreadId);
            lateStarts.consumeReleasedStart(binding);
            inlineHistory?.tryDispatch();
            request.startDispatched = true;
            const dispatch = lateStarts.begin(
              binding,
              [...request.state.retiredNativeTurnIds, ...previousTurns.keys()],
              terminalReceipt === undefined
                ? undefined
                : (terminal) => Deferred.doneUnsafe(terminalReceipt, Effect.succeed(terminal)),
            );
            request.lateStartDispatch = dispatch;
            pendingStartNotifications.begin(dispatch);
            if (stoppedByApp !== undefined) {
              const stopClosed = Deferred.makeUnsafe<void>();
              dispatch.onStartOrTerminal = () => {
                if (dispatch.acknowledgedTurnCompleted)
                  Deferred.doneUnsafe(stopClosed, Effect.void);
                Deferred.doneUnsafe(startOrTerminal, Effect.void);
              };
              dispatch.onRetired = () => Deferred.doneUnsafe(stopClosed, Effect.void);
              const ownsStop = () =>
                lateStarts.ownsDispatch(dispatch) && currentGeneration() !== undefined;
              let stopScheduled = false;
              let stopEnqueued = false;
              request.forwardPendingStartStop = Effect.gen(function* () {
                // The app worker can become idle before the original ACK names a turn.
                if (!ownsStop() || !(yield* stoppedByApp) || !ownsStop()) return false;
                lateStarts.markUnknown(dispatch, { retainForStop: true });
                const turnId = dispatch.nativeTurnId;
                if (turnId === undefined) return true;
                const canEnqueue = () =>
                  !stopEnqueued &&
                  !dispatch.overflow &&
                  !dispatch.conflictingTurnActivity &&
                  (dispatch.observedTurnId === undefined || dispatch.observedTurnId === turnId) &&
                  !dispatch.acknowledgedTurnCompleted &&
                  ownsStop() &&
                  replyTurnOwner(turnId) === undefined;
                if (!stopScheduled && canEnqueue()) {
                  stopScheduled = true;
                  // A queued ACK names the original turn but Codex cannot
                  // interrupt it until it starts. The producer owns the wait.
                  yield* Effect.gen(function* () {
                    yield* Deferred.await(startOrTerminal);
                    if (!canEnqueue()) return;
                    yield* requestRootInterrupt(producer, binding.nativeThreadId, turnId, {
                      canEnqueue,
                      onEnqueued: () => {
                        stopEnqueued = true;
                      },
                    }).pipe(
                      Effect.raceFirst(Deferred.await(stopClosed)),
                      Effect.catch((cause) =>
                        cause._tag === "CodexInterruptAcknowledgementTimeout"
                          ? Effect.logWarning("Codex did not acknowledge Stop for a late start.")
                          : stopEnqueued
                            ? Effect.logWarning(
                                "Codex could not interrupt an acknowledged late start.",
                              )
                            : Effect.void,
                      ),
                    );
                  }).pipe(
                    Effect.interruptible,
                    Effect.forkIn(producer.scope, { startImmediately: true }),
                  );
                }
                return true;
              });
            }
            if (
              inlineHistory === undefined ||
              inlineBinding === undefined ||
              terminalReceipt === undefined
            )
              return;
            const closeStopOnRetirement = dispatch.onRetired;
            dispatch.onRetired = () => {
              closeStopOnRetirement?.();
              Deferred.doneUnsafe(terminalReceipt, Effect.succeed(null));
            };
            request.reconcileLateInline = inlineHistory
              .reconcileLate(
                terminalReceipt,
                inlineBinding,
                request.input,
                (terminal) =>
                  currentGeneration() !== undefined &&
                  lateStarts.ownsLateTerminal(dispatch, terminal),
                (terminal) => lateStarts.releaseLateTerminal(dispatch, terminal),
              )
              .pipe(
                Effect.interruptible,
                Effect.forkIn(producer.scope, { startImmediately: true }),
                Effect.asVoid,
              );
          };
          const unverifiedRejection = () =>
            toProtocolError("Codex did not confirm that it rejected the turn start");
          const reconcileRejection = Effect.fnUntraced(function* (
            error: CodexErrors.CodexAppServerError,
            proof: CodexStartRejectionProof,
          ) {
            // A wire rejection can be contradicted while SQLite commits. Keep the
            // existing pending event and live hold until there is independent proof.
            if (inlineHistory?.hasPendingHandoffs)
              return yield* toProtocolError("Codex inline history delivery remains uncertain.");
            // With no pending history marker this only releases the live dispatch. Later
            // activity can constrain later dispatches without undoing a stored write.
            if (!proof.release()) return yield* unverifiedRejection();
            request.startDispatched = false;
            return yield* error;
          });
          // Keep the original RPC waiter in its producer's scope so it can
          // reconcile an exact reply after the caller's deadline.
          request.pendingStartCancelled = startCancelled;
          let sendClosed = false;
          const pendingStart = yield* Effect.suspend(() => {
            if (!isAwaitingStart()) return Effect.undefined;
            return withRequestAdmission(
              producer.client.request(
                "turn/start",
                retryOrdinal === 0 ? params : { ...params, input: [] },
              ),
              {
                canEnqueue: () =>
                  (dispatchBudget?.canEnqueue() ?? true) &&
                  !sendClosed &&
                  !Deferred.isDoneUnsafe(startCancelled) &&
                  isAwaitingStart() &&
                  currentGeneration() !== undefined &&
                  currentCapacityBinding(request) &&
                  !hasUnknownNativeStart() &&
                  !lateStarts.blocksStart(binding) &&
                  !hasPendingRootStop(producer, binding.nativeThreadId) &&
                  (inlineHistory?.canDispatch() ?? true),
                onEnqueued,
              },
            ).pipe(
              Effect.flatMap((started) =>
                Effect.gen(function* () {
                  const generation = currentGeneration();
                  const dispatch = request.lateStartDispatch;
                  if (
                    dispatch !== undefined &&
                    generation !== undefined &&
                    replyTurnOwner(started.turn.id) === undefined
                  ) {
                    lateStarts.acknowledge(
                      dispatch,
                      generation,
                      started.turn.id,
                      params.additionalContext,
                      promptedInline
                        ? () => inlineHistory.markAcknowledged(started.turn.startedAt === null)
                        : undefined,
                    );
                    if (
                      dispatch.nativeTurnId === started.turn.id &&
                      (started.turn.startedAt !== null ||
                        dispatch.startedTurnIds.has(started.turn.id) ||
                        dispatch.acknowledgedTurnCompleted)
                    )
                      dispatch.onStartOrTerminal?.();
                    // The ordinary ACK must bind before subsequent native frames can
                    // complete the turn or close the producer. The cancelled caller
                    // checks Stop in finishUnknownCapacityStart when it already has
                    // an ACK. Check here if the caller has already relinquished it.
                    if (
                      dispatch.unknown &&
                      (yield* request.forwardPendingStartStop ?? Effect.succeed(false))
                    ) {
                      return { kind: "stopped" as const };
                    }
                  }
                  return { kind: "acknowledged" as const, started };
                }),
              ),
              Effect.catch(
                Effect.fnUntraced(function* (error) {
                  const dispatch = request.lateStartDispatch;
                  if (dispatch === undefined) {
                    // A native Goal successor can adopt an unsent capacity retry.
                    if (request.state.phase === "running" && !request.startSent) return undefined;
                    return yield* error;
                  }
                  const rejection = lateStarts.reject(dispatch, currentGeneration, error);
                  // Never expose an ambiguous response as proof of prompt non-application.
                  if (rejection.kind === "unverified") return yield* unverifiedRejection();
                  if (rejection.kind === "not_applied") {
                    if (rejection.canReconcileLate)
                      return yield* reconcileRejection(error, rejection);
                    return { kind: "rejected" as const, error, proof: rejection };
                  }
                  return yield* error;
                }),
              ),
            );
          }).pipe(Effect.forkIn(producer.scope, { startImmediately: true }));
          // Stop ends the caller's wait and leaves reconciliation to the producer.
          const reply = yield* Fiber.join(pendingStart).pipe(
            Effect.raceFirst(
              Deferred.await(startCancelled).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    toProtocolError(
                      request.startSent
                        ? "Codex start was cancelled before acknowledgement; its native outcome remains unknown."
                        : "Codex start was cancelled before it reached the outgoing queue.",
                    ),
                  ),
                ),
              ),
            ),
            // Initial dispatch owns the queue wait. Only a successful offer
            // starts the full, independent acknowledgement clock.
            dispatchBudget === undefined
              ? Effect.timeout(CODEX_START_ACK_TIMEOUT_MS)
              : Effect.raceFirst(
                  Deferred.await(enqueued).pipe(
                    Effect.andThen(Effect.never.pipe(Effect.timeout(CODEX_START_ACK_TIMEOUT_MS))),
                  ),
                ),
            Effect.onError(() =>
              Effect.suspend(() => {
                if (request.startSent) return Effect.void;
                sendClosed = true;
                return Fiber.interrupt(pendingStart);
              }),
            ),
          );
          if (reply === undefined) return;
          if (reply.kind === "stopped")
            return yield* toProtocolError(
              "Codex acknowledged the start after the application run was stopped.",
            );
          if (reply.kind === "rejected") return yield* reconcileRejection(reply.error, reply.proof);
          const dispatch = request.lateStartDispatch;
          if (dispatch === undefined) return yield* unverifiedRejection();
          const started = reply.started;
          const previousTurn = replyTurnOwner(started.turn.id);
          if (
            currentGeneration() !== undefined &&
            previousTurn !== undefined &&
            (previousTurn.input.attemptId !== request.input.attemptId ||
              previousTurn.input.runId !== request.input.runId)
          ) {
            // This definitive reply names an already-owned effect. It cannot
            // bind this request or turn that older completion into a new ACK.
            pendingStartNotifications.clear(dispatch);
            lateStarts.release(dispatch);
            request.lateStartDispatch = undefined;
            request.startDispatched = false;
            return yield* toProtocolError(
              "Codex returned a turn belonging to an earlier run. Stop the existing turn before retrying this message.",
            );
          }
          if (
            request.state.phase !== "awaiting_start" ||
            request.state.retryOrdinal !== retryOrdinal ||
            currentGeneration() === undefined ||
            !currentCapacityBinding(request) ||
            hasUnknownNativeStart() ||
            dispatch.nativeTurnId !== started.turn.id ||
            request.state.retiredNativeTurnIds.includes(started.turn.id) ||
            (retryOrdinal > 0 &&
              ((yield* Ref.get(activeTurns)).has(started.turn.id) ||
                (yield* Ref.get(settledTurns)).has(started.turn.id)))
          ) {
            return yield* toProtocolError(
              "Codex start acknowledgement no longer matches the current request.",
            );
          }
          yield* NativeProvider.acknowledgeNativeProviderGuard(request.input.nativeCreationGuard, {
            threadId: request.input.threadId,
            runId: request.input.runId,
            providerInstanceId: adapterOptions.instanceId,
            attemptId: request.input.attemptId,
            providerThread: request.input.providerThread,
            runtimeGeneration: currentProducer.generation,
          });
          if (!currentCapacityBinding(request))
            return yield* toProtocolError("Native physical binding changed after acknowledgement.");
          const earlyStart = request.earlyStarts.get(started.turn.id);
          const earlyError = request.earlyErrors.get(started.turn.id);
          const earlyCompletion = request.earlyCompletions.get(started.turn.id);
          pendingStartNotifications.acknowledge(
            dispatch,
            started.turn.id,
            Effect.gen(function* () {
              if (request.terminalEmitted) return;
              if (earlyError !== undefined) yield* handleNativeError(earlyError);
              if (earlyCompletion !== undefined) yield* handleNativeCompletion(earlyCompletion);
            }),
          );
          const queuedStartStop =
            retryOrdinal === 0 && started.turn.startedAt === null
              ? yield* CodexQueuedStartStop
              : undefined;
          const acknowledgeSourceHandoff =
            !dispatch.unknown && retryOrdinal === 0 && params.input.length > 0
              ? yield* sourceHandoffs.send(
                  {
                    instanceId: adapterOptions.instanceId,
                    sessionId: input.providerSessionId,
                    generation: producer.generation,
                    threadId: request.input.threadId,
                    providerThreadId: request.input.providerThread.id,
                    nativeThreadId: binding.nativeThreadId,
                    runId: request.input.runId,
                    attemptId: request.input.attemptId,
                    rootNodeId: request.input.rootNodeId,
                  },
                  producer.resolvedRuntime?.managedHandoffProfileKey,
                  params.model,
                  () =>
                    currentGeneration() !== undefined &&
                    !producer.unloadedThreads.has(binding.nativeThreadId),
                  () =>
                    !hasUnknownNativeStart() &&
                    !startup.isUncertain(producer) &&
                    capacityByThread.size === 0 &&
                    sourceHandoffIsIdle(),
                )
              : undefined;
          const context = yield* registerRootTurn({
            turnInput: request.input,
            hasPrompt: retryOrdinal === 0 && params.input.length > 0,
            ...(acknowledgeSourceHandoff === undefined ? {} : { acknowledgeSourceHandoff }),
            nativeTurnId: started.turn.id,
            startedAt: codexTimestamp(started.turn.startedAt),
            waitForNativeStart: started.turn.startedAt === null,
            hasObservedNativeTerminal: () => dispatch.acknowledgedTurnCompleted === true,
            ...(retryOrdinal !== 0 || started.turn.startedAt !== null
              ? {}
              : {
                  prepareQueuedRoot: Effect.fnUntraced(function* (turn: ActiveCodexTurnContext) {
                    if (promptedInline)
                      turn.queuedInlineDelivery = {
                        producer,
                        record: inlineHistory.recordQueuedDelivery,
                      };
                    // Install the shared Stop receipt before publishing the active turn.
                    if (queuedStartStop !== undefined && turn.nativeStartReady !== undefined) {
                      yield* retainRootStop(
                        turn,
                        producer,
                        binding.nativeThreadId,
                        queuedStartStop(turn.providerTurnId),
                      );
                    }
                  }),
                }),
          });
          // A replay overflow or cancellation after this ACK must still close the registered root.
          request.acknowledgedContext ??= context;
          capacityByTurn.set(started.turn.id, request);
          reduceCapacity(request, {
            type: "startAcknowledged",
            retryOrdinal,
            nativeTurnId: started.turn.id,
          });
          // The ACK has bound the original input. A native goal successor seen
          // during replay must enter through goal bookkeeping, not adopt it again.
          yield* Ref.update(pendingRootTurns, (current) => {
            if (current.get(request.state.binding.nativeThreadId)?.turnInput !== request.input)
              return current;
            const updated = new Map(current);
            updated.delete(request.state.binding.nativeThreadId);
            return updated;
          });
          request.earlyStarts.clear();
          request.earlyErrors.clear();
          request.earlyCompletions.clear();
          if (earlyStart !== undefined && context.nativeStartReady !== undefined)
            yield* Deferred.succeed(context.nativeStartReady, undefined);
          const canReplayPendingStart = () =>
            !capacityScopeClosed &&
            producer.active &&
            producer === currentProducer &&
            !dispatch.unknown &&
            (currentCapacityBinding(request) || request.terminalEmitted);
          yield* Effect.gen(function* () {
            while (canReplayPendingStart()) {
              const replay = pendingStartNotifications.take(dispatch);
              if (replay === undefined) break;
              yield* replay;
            }
          }).pipe(Effect.provideService(CodexStartReplayDispatch, dispatch));
          pendingStartNotifications.clear(dispatch);
          if (!canReplayPendingStart())
            return yield* toProtocolError(
              "Native physical binding changed during notification replay.",
            );
          lateStarts.release(dispatch);
          request.lateStartDispatch = undefined;
        });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            capacityScopeClosed = true;
            for (const request of capacityByThread.values())
              yield* cancelCapacityRequest(request, "closed");
            capacityByThread.clear();
            capacityByTurn.clear();
          }),
        );

        const pauseActiveGoal = Effect.fn("CodexAdapter.pauseActiveGoal")(function* (
          providerThread: OrchestrationV2ProviderThread,
          targetProducer?: CodexRuntimeProducer,
          ownsStop?: () => boolean,
        ) {
          const producer = targetProducer ?? (yield* CodexProducerContext) ?? currentProducer;
          const nativeThreadId = yield* getNativeThreadId(providerThread);
          const current = () =>
            producer.active &&
            producer === currentProducer &&
            producer.bindings.get(nativeThreadId)?.id === providerThread.id &&
            !capacityScopeClosed &&
            providerThread.providerSessionId === input.providerSessionId &&
            providerThread.providerInstanceId === adapterOptions.instanceId &&
            providerThread.nativeThreadRef?.driver === CODEX_PROVIDER &&
            providerThread.nativeThreadRef.nativeId === nativeThreadId;
          // Goal control is best effort, but only a matching native acknowledgement
          // proves a persisted pause. An unknown write must never be replayed.
          const result = yield* Effect.gen(function* () {
            if (ownsStop?.() === false) return "inactive";
            if (!current()) return "context_changed";
            const trackedGoal = goalsByNativeThread.get(nativeThreadId);
            const response = goalsByNativeThread.has(nativeThreadId)
              ? {
                  goal: trackedGoal == null ? null : { ...trackedGoal, threadId: nativeThreadId },
                }
              : yield* producer.client.raw
                  .request("thread/goal/get", { threadId: nativeThreadId })
                  .pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(CodexSchema.V2ThreadGoalGetResponse)),
                  );
            if (ownsStop?.() === false) return "inactive";
            if (!current()) return "context_changed";
            if (response.goal === null) return "inactive";
            if (response.goal === undefined) return "missing_goal";
            if (response.goal.threadId !== nativeThreadId) return "native_thread_mismatch";
            if (response.goal.status !== "active") return "inactive";
            yield* requestAdmission("thread/goal/set", {
              threadId: nativeThreadId,
              status: "paused",
            });
            if (ownsStop?.() === false) return "inactive";
            if (!current()) return "context_changed";
            const pause = goalsByNativeThread.has(nativeThreadId)
              ? producer.client.request("thread/goal/set", {
                  threadId: nativeThreadId,
                  status: "paused",
                })
              : producer.client.raw
                  .request("thread/goal/set", { threadId: nativeThreadId, status: "paused" })
                  .pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(CodexSchema.V2ThreadGoalSetResponse)),
                  );
            const acknowledgement = yield* ownsStop === undefined
              ? pause
              : withRequestAdmission(pause, { canEnqueue: () => current() && ownsStop() });
            if (ownsStop?.() === false) return "inactive";
            if (!current()) return "context_changed";
            return acknowledgement.goal.threadId === nativeThreadId &&
              acknowledgement.goal.status === "paused"
              ? "paused"
              : "pause_not_acknowledged";
          }).pipe(
            Effect.timeout("1 second"),
            Effect.catch((cause) =>
              Effect.succeed(
                ownsStop?.() === false
                  ? "inactive"
                  : cause._tag === "TimeoutError"
                    ? "timeout"
                    : cause._tag === "CodexAppServerRequestError" && cause.code === -32601
                      ? "unsupported"
                      : "goal_rpc_or_decode_error",
              ),
            ),
            Effect.exit,
          );
          if (
            result._tag === "Success" &&
            (result.value === "paused" || result.value === "inactive")
          )
            return;
          const reason =
            result._tag === "Success" ? result.value : "goal_rpc_decode_or_timeout_error";
          yield* Effect.logWarning("orchestration-v2.codex-goal-pause-unknown", {
            reason,
            providerThreadId: providerThread.id,
          });
          return reason;
        });
        const emitInterruptWarning = Effect.fn("CodexAdapter.emitInterruptWarning")(function* (
          context: ActiveCodexTurnContext | undefined,
          code: string,
          title: string,
          message: string,
        ) {
          if (context === undefined) return;
          const itemKey = `${code}:${context.providerTurnId}`;
          const item = makeProviderFailureTurnItem({
            driver: CODEX_PROVIDER,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId: context.providerNodeId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            itemOrdinal: yield* resolveItemOrdinal(context, itemKey),
            occurredAt: yield* DateTime.now,
            failure: makeProviderFailure({ class: "unknown", code, retryable: false, message }),
          });
          yield* emitProviderEvent(
            {
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                ...item,
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CODEX_PROVIDER,
                  nativeItemId: itemKey,
                }),
                title,
              },
            },
            context,
          );
        });
        const emitGoalPauseWarning = (context: ActiveCodexTurnContext | undefined) =>
          emitInterruptWarning(
            context,
            "codex_goal_pause_unknown",
            "Goal may still be active",
            "Codex could not confirm that its goal was paused. Stop still attempted to interrupt the turn; the goal may remain active.",
          );

        const startCapacityTurn = (
          turnInput: ProviderAdapterTurnInput,
          suppliedInput?: ReadonlyArray<CodexSchema.V2UserInput>,
        ) =>
          Effect.flatMap(startup.beforePrompt, (beforePrompt) => {
            let request: CapacityRequest | undefined;
            return Effect.gen(function* () {
              const threadId = yield* getNativeThreadId(turnInput.providerThread);
              // A turn writes the rollout a "no rollout found" archive did not find.
              archivedThreads.delete(threadId);
              if (hasUnknownNativeStart() || capacityScopeClosed || !currentProducer.active)
                return yield* toProtocolError(
                  "Codex has an unconfirmed or closed native session and cannot send another turn.",
                );
              const issuer = currentProducer;
              if (!appThreadByNativeThread.has(threadId)) {
                appThreadByNativeThread.set(threadId, turnInput.threadId);
                yield* reportStartupPhase();
              }
              const previous = capacityByThread.get(threadId);
              if (
                previous !== undefined &&
                previous.input.attemptId === turnInput.attemptId &&
                previous.input.runId === turnInput.runId
              ) {
                return yield* toProtocolError(
                  "Codex already owns this logical attempt; its prompt cannot be sent twice.",
                );
              }
              if (previous !== undefined) {
                yield* cancelCapacityRequest(previous, "superseded");
              }

              const codexInput =
                suppliedInput ??
                (turnInput.restartContinuationOfRunId === undefined && turnInput.resume !== true
                  ? yield* toCodexInput(turnInput, turnInput.modelSelection.model)
                  : []);
              let mcpSession = yield* mcpSessions.read(turnInput.threadId);
              const continuity = yield* bindContinuity(turnInput, currentProducer);
              // Resolve before parameter construction, then refresh again at the
              // actual send (including capacity retries). Never cache this data.
              if (continuity !== undefined) yield* continuity.turnStartContext;
              const models =
                adapterOptions.models === undefined ? [] : yield* adapterOptions.models;
              yield* startup.stage("configuration");
              const config = yield* readCodexConfig(turnInput.runtimePolicy.cwd, true);
              yield* startup.stage("context preparation");
              const pinned = pinnedMcpServers.get(issuer)?.get(threadId);
              const mcpServerNames = config === undefined ? undefined : codexMcpServerNames(config);
              const asyncCompaction = yield* backgroundCompactionEnabled;
              let reloadTools = false;
              if (
                pinned?.hasT3Mcp &&
                mcpSession !== undefined &&
                mcpServerNames !== undefined &&
                turnInput.resume !== true &&
                turnInput.restartContinuationOfRunId === undefined &&
                turnInput.nativeCreationGuard === undefined &&
                // Unloading ends commands and subagents that still run between turns, and new
                // gateway routes drop the MCP sessions they hold.
                !(yield* runtime.hasPendingBackgroundWorkForThread!(turnInput.providerThread))
              ) {
                if (mcpSession.refreshGatewayTools) {
                  mcpSession = yield* mcpSession.refreshGatewayTools(turnInput.appThread);
                }
                reloadTools =
                  mcpSession !== undefined &&
                  pinned.toolsFingerprint !== (mcpSession.tools?.fingerprint ?? "");
              }
              // Reloading without the server list would lose the user's disabled MCP overrides.
              if (
                pinned !== undefined &&
                mcpServerNames !== undefined &&
                (pinned.backgroundCompaction !== asyncCompaction ||
                  [...pinned.servers].some((server) => !mcpServerNames.all.includes(server)) ||
                  reloadTools)
              ) {
                const stillOwns = () =>
                  issuer === currentProducer &&
                  issuer.active &&
                  ownsNativeBinding(issuer, threadId, turnInput.providerThread.id);
                yield* turnInput.revalidateStartAdmission ?? Effect.void;
                if (
                  !stillOwns() ||
                  turnInput.nativeCreationGuard !== undefined ||
                  (yield* findActiveTurnByNativeThreadId(threadId)) !== undefined ||
                  (yield* (
                    runtime.hasPendingBackgroundWorkForThread?.(turnInput.providerThread) ??
                    Effect.succeed(false)
                  ))
                )
                  return yield* toProtocolError(
                    "Codex cannot reload the captured MCP settings while native work is unresolved.",
                  );
                yield* runtime.unloadThread!({
                  providerThread: turnInput.providerThread,
                  awaitClosed: true,
                });
                const reloadedMcpSession = yield* readThreadMcpSession(
                  turnInput.threadId,
                  turnInput.runtimePolicy.cwd,
                  mcpServerNames,
                );
                yield* turnInput.revalidateStartAdmission ?? Effect.void;
                if (!stillOwns() || threadRetirements.owns(issuer, threadId))
                  return yield* toProtocolError(
                    "The captured Codex thread changed before reloading its MCP settings.",
                  );
                const resumed = yield* resumeNativeThread(
                  threadId,
                  mcpServerNames,
                  reloadedMcpSession,
                  {
                    excludeTurns: true,
                    ...codexThreadRuntimeParams({
                      threadId: turnInput.threadId,
                      mcpSession: reloadedMcpSession,
                      mcpServerNames,
                      reasoningEffort: codexReasoningEffort(models, turnInput.modelSelection),
                      backgroundCompaction: asyncCompaction,
                      lateBackgroundCompaction: supportsCompactionThreshold,
                      mcpToolRefresh: supportsMcpToolRefresh,
                    }),
                  },
                ).pipe(Effect.provideService(CodexProducerContext, issuer));
                if (!stillOwns() || resumed.thread.id !== threadId)
                  return yield* toProtocolError(
                    "Codex did not reload the captured native conversation.",
                  );
                issuer.unloadedThreads.delete(threadId);
              }
              const configuredReasoningSummary = config?.model_reasoning_summary ?? undefined;
              const ownsModelSelection =
                turnInput.modelSelection.instanceId === adapterOptions.instanceId;
              const turnStartParams = yield* buildCodexTurnStartParams({
                ...(ownsModelSelection
                  ? {
                      models,
                      cyberAccess: codexCyberAccess(models, turnInput.modelSelection.model),
                    }
                  : {}),
                ...(configuredReasoningSummary === undefined ? {} : { configuredReasoningSummary }),
                nativeThreadId: threadId,
                codexInput,
                runtimePolicy: turnInput.runtimePolicy,
                modelSelection: turnInput.modelSelection,
                ...(turnInput.configuredReasoningEffort === undefined
                  ? {}
                  : { configuredReasoningEffort: turnInput.configuredReasoningEffort }),
                hasT3Mcp: mcpSession !== undefined,
                ...(turnInput.agentFeedback === undefined
                  ? {}
                  : { agentFeedback: turnInput.agentFeedback }),
                browserToolsAvailable: mcpSession?.browserToolsAvailable ?? true,
                deviceToolsAvailable: mcpSession?.capabilities?.has("device") ?? false,
                homeWidgetsAvailable: Option.exists(
                  yield* Effect.serviceOption(FeatureFlags.FeatureFlags),
                  (flags) => flags.homeWidgets,
                ),
                subscriptionSharing: adapterOptions.resolveRuntime !== undefined,
                ...(turnInput.appContext === undefined ? {} : { appContext: turnInput.appContext }),
              });
              yield* Ref.update(pendingRootTurns, (current) => {
                const updated = new Map(current);
                updated.set(threadId, { turnInput, hasPrompt: codexInput.length > 0 });
                return updated;
              });
              request = makeCapacityRequest(
                turnInput,
                turnStartParams,
                threadId,
                currentProducer.generation,
              );
              capacityByThread.set(threadId, request);
              yield* sendCapacityTurn(request, 0);
              yield* Ref.update(pendingRootTurns, (current) => {
                const updated = new Map(current);
                updated.delete(threadId);
                return updated;
              });
            }).pipe(
              Effect.catchTags({
                GoalContinuityError: (cause) =>
                  Effect.fail(
                    toProtocolError(
                      "Jones goal continuity requires recovery before native dispatch.",
                      cause,
                    ),
                  ),
              }),
              Effect.onError(() =>
                request === undefined
                  ? Effect.void
                  : request.startDispatched
                    ? finishUnknownCapacityStart(request)
                    : Effect.sync(() => {
                        reduceCapacity(request!, { type: "cancel", reason: "runtime_changed" });
                        releaseCapacityRequest(request!);
                      }),
              ),
              Effect.ensuring(
                Effect.flatMap(getNativeThreadId(turnInput.providerThread), (threadId) =>
                  Ref.update(pendingRootTurns, (current) => {
                    const updated = new Map(current);
                    updated.delete(threadId);
                    return updated;
                  }),
                ).pipe(Effect.ignore),
              ),
              Effect.mapError((cause) =>
                isProviderAdapterTurnStartError(cause)
                  ? cause
                  : new ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      ...(beforePrompt !== undefined &&
                      (request === undefined || !request.startSent)
                        ? { refusedBeforePrompt: true, cause: beforePrompt(cause) }
                        : { cause }),
                    }),
              ),
            );
          });

        /** Settles a /goal turn that never reaches Codex. State changes reply through the goal row. */
        const completeGoalCommandTurn = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          reply: string | null,
        ) {
          yield* startup.complete;
          const now = yield* DateTime.now;
          const nativeId = `goal-command:${turnInput.attemptId}`;
          const context: ActiveCodexTurnContext = {
            input: turnInput,
            projectionAppThread: turnInput.appThread,
            projectionThreadId: turnInput.threadId,
            projectionRunId: turnInput.runId,
            nativeTurnId: nativeId,
            asyncMessageIds: new Set(),
            providerThread: turnInput.providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_PROVIDER,
              nativeTurnId: nativeId,
            }),
            providerTurnOrdinal: turnInput.providerTurnOrdinal,
            providerNodeId: turnInput.rootNodeId,
            providerNodeStartedAt: now,
            itemParentNodeId: turnInput.rootNodeId,
            rootNodeId: turnInput.rootNodeId,
            subagent: null,
            startedAt: now,
            itemPositions: new Map(),
            fileChangeKindsByItem: new Map(),
            messagePhases: new Map(),
            finalAnswerItemIds: new Set(),
            completedFinalAnswerTexts: new Set(),
            compactionStartUsage: new Map(),
            runningWebSearchItems: new Map(),
            runningFileChangeItems: new Map(),
          };
          const providerTurn = {
            id: context.providerTurnId,
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: null,
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt: now,
            completedAt: null,
          } satisfies OrchestrationV2ProviderTurn;
          yield* emitProviderEvent(
            {
              type: "provider_turn.updated",
              driver: CODEX_PROVIDER,
              threadId: turnInput.threadId,
              providerTurn,
            },
            context,
          );
          yield* rememberRootProviderThread(turnInput.providerThread);
          if (reply !== null) {
            const artifacts = yield* buildAgentMessageArtifacts(
              context,
              { id: nativeId, text: reply },
              true,
            );
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CODEX_PROVIDER,
              message: artifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn: { ...providerTurn, status: "completed", completedAt: now },
          });
          yield* emitRootTerminal(context, {
            type: "turn.terminal",
            providerTurn: { ...providerTurn, status: "completed", completedAt: now },
            evidenceKind: "provider_result",
            driver: CODEX_PROVIDER,
            providerThreadId: turnInput.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: turnInput.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        });

        const heldGoalTurn = (
          providerThread: OrchestrationV2ProviderThread,
          providerTurnId: ProviderTurnId,
        ) => {
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          const hold = nativeThreadId == null ? undefined : goalHolds.get(nativeThreadId);
          return hold?.context.providerTurnId === providerTurnId && nativeThreadId != null
            ? { nativeThreadId, hold }
            : undefined;
        };

        /** Resolve Stop after pausing; Codex can settle or continue to a newer turn while pause is in flight. */
        const resolveGoalStopTarget = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterInterruptInput,
          ownsStop?: () => boolean,
        ) {
          const exactTurn = {
            turnInput,
            goalTurns: [] as ReadonlyArray<ActiveCodexTurnContext>,
            goalPauseIssue: undefined,
            settledGoalHold: false,
          };
          const goalThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
          if (goalThreadId == null || turnInput.preserveGoal === true || ownsStop?.() === false) {
            return exactTurn;
          }
          goalsPausedForWake.delete(goalThreadId);
          const releaseStop = holdGoalStop(goalThreadId, ownsStop);
          return yield* Effect.gen(function* () {
            // The run can settle while the pause is in flight, which drops its record.
            const requestedTurnId = latestRunTurnId(turnInput.providerTurnId);
            const heldBefore = goalHolds.get(goalThreadId)?.context;
            const turnsBefore = [
              ...(continuedRuns.get(requestedTurnId) ?? []),
              ...Array.from((yield* Ref.get(activeTurns)).values()).filter(
                (context) => context.providerTurnId === requestedTurnId,
              ),
              ...(heldBefore?.providerTurnId === requestedTurnId ? [heldBefore] : []),
            ];
            if (ownsStop?.() === false) return exactTurn;
            const activation = goalActivations.get(goalThreadId);
            if (activation !== undefined) activation.stopped = true;
            const goalPauseIssue = yield* pauseActiveGoal(
              turnInput.providerThread,
              undefined,
              ownsStop,
            );
            return yield* turnTerminalizationPermit.withPermits(1)(
              Effect.gen(function* () {
                if (ownsStop?.() === false) return exactTurn;
                if (goalPauseIssue === undefined) {
                  const goal = goalsByNativeThread.get(goalThreadId);
                  if (goal?.status === "active")
                    goalsByNativeThread.set(goalThreadId, { ...goal, status: "paused" });
                }
                const providerTurnId = latestRunTurnId(turnInput.providerTurnId);
                const hold = goalHolds.get(goalThreadId);
                const held = hold !== undefined && hold.context.providerTurnId === providerTurnId;
                const goalTurns: ReadonlyArray<ActiveCodexTurnContext> = Array.from(
                  new Set([
                    ...turnsBefore,
                    ...(continuedRuns.get(providerTurnId) ?? []),
                    ...(held ? [hold.context] : []),
                  ]),
                );
                if (!held || !(yield* canEmitFor((yield* CodexProducerContext) ?? currentProducer)))
                  return {
                    ...exactTurn,
                    turnInput: { ...turnInput, providerTurnId },
                    goalTurns,
                    goalPauseIssue,
                  };
                if (ownsStop?.() === false) return exactTurn;
                goalHolds.delete(goalThreadId);
                yield* settleGoalHold(hold, "interrupted");
                return {
                  turnInput: {
                    ...turnInput,
                    providerTurnId,
                    ...(ownsStop === undefined ? { requestRuntimeRestart: true } : {}),
                  },
                  goalTurns,
                  goalPauseIssue,
                  settledGoalHold: true,
                };
              }),
            );
          }).pipe(Effect.ensuring(Effect.sync(releaseStop)));
        });

        // Codex refuses to resume a session archived elsewhere until it is unarchived, and
        // one it is still unloading after thread/unsubscribe until it emits thread/closed.
        const resumeNativeThread = Effect.fn("CodexAdapter.resumeNativeThread")(function* (
          threadId: string,
          mcpServerNames: CodexMcpServerNames,
          mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
          params: Record<string, unknown> & ReturnType<typeof codexThreadRuntimeParams>,
        ) {
          const producer = (yield* CodexProducerContext) ?? currentProducer;
          const loadId =
            pinnedMcpServers.get(producer)?.get(threadId)?.loadId ?? String(++loadSequence);
          const ownedParams = withListenerOwner(params, loadId);
          let startedLoad: McpProviderSessions.StartupLoad | undefined;
          const resume = Effect.acquireUseRelease(
            Effect.sync(() => {
              nativeResumesInFlight++;
              // MCP startup is reported before the resume is answered.
              startedLoad = beginMcpStartupLoad(threadId) ?? startedLoad;
            }),
            () =>
              startup.observe(
                producer,
                requestThreadResume(producer, threadId, ownedParams).pipe(
                  // Record the actual server reply before startup fencing wraps ambiguous
                  // bindings. A lost reply still leaves its load open for late reports.
                  Effect.tapError((cause) =>
                    Effect.sync(() => {
                      if (
                        cause._tag === "CodexAppServerRequestError" &&
                        cause.operation === "receive-response" &&
                        cause.method === "thread/resume" &&
                        startedLoad !== undefined
                      ) {
                        startedLoad.ended = true;
                      }
                    }),
                  ),
                  Effect.flatMap(decodeCodexResumeMetadata),
                ),
                "binding",
                "thread/resume",
              ),
            () =>
              Effect.suspend(() => {
                nativeResumesInFlight--;
                if (nativeResumesInFlight > 0 || deferredThreadNames.size === 0) return Effect.void;
                // Read each name when it is sent: a newer rename may have replaced or sent it.
                return Effect.forEach(
                  [...deferredThreadNames.keys()],
                  (id) => {
                    const name = deferredThreadNames.get(id);
                    return name === undefined ? Effect.void : applyThreadName(id, name);
                  },
                  { discard: true },
                ).pipe(Effect.forkIn(scope), Effect.asVoid);
              }),
          );
          return yield* resume.pipe(
            Effect.catchTags({
              CodexAppServerRequestError: (cause) => {
                if (!isNonApplyingStartupRejection(cause, "thread/resume"))
                  return Effect.fail(cause);
                if (/\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)) {
                  return startup
                    .observe(
                      producer,
                      producer.client.raw.request("thread/unarchive", { threadId }),
                      "reply",
                      "thread/unarchive",
                    )
                    .pipe(
                      // The retried resume can still fail, and the thread is unarchived either way.
                      Effect.tap(() => Effect.sync(() => archivedThreads.delete(threadId))),
                      // Jones: the retirement tracker drops its archive record too.
                      Effect.tap(() => threadRetirements.observeUnarchived(producer, threadId)),
                      Effect.andThen(resume),
                    );
                }
                if (/\bthread \S+ is closing\b/i.test(cause.errorMessage)) {
                  return threadRetirements
                    .awaitIdleClose(producer, threadId)
                    .pipe(Effect.timeoutOption("10 seconds"), Effect.andThen(resume));
                }
                return Effect.fail(cause);
              },
            }),
            Effect.tap((response) =>
              Effect.sync(() => {
                if (response.thread.id !== threadId) return;
                archivedThreads.delete(threadId);

                pinMcpServers(
                  producer,
                  threadId,
                  mcpServerNames,
                  Object.hasOwn(params.config, "features.async_compaction"),
                  mcpSession,
                  loadId,
                );
              }),
            ),
            // A resume applies new settings without sending thread/settings/updated.
            Effect.tap((response) =>
              decodeCodexChildModel(response).pipe(
                Effect.flatMap((resumed) =>
                  resumed.thread.id === threadId
                    ? updateSubagentSelection(
                        threadId,
                        resumed.model,
                        resumed.reasoningEffort,
                        resumed.serviceTier,
                      )
                    : Effect.void,
                ),
                Effect.ignore,
              ),
            ),
          );
        });

        const startNativeTurn = Effect.fn("CodexAdapter.startNativeTurn")(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          codexInput: ReadonlyArray<CodexSchema.V2UserInput>,
          // The turn continues the goal for a run a restart cut off, when the goal is still active.
          continuesRestartGoal = false,
        ) {
          const threadId = yield* getNativeThreadId(turnInput.providerThread);
          const orphan = orphanTurns.get(threadId);
          if (orphan !== undefined) {
            yield* startup.stage("prior turn completion");
            // A turn that never ends fails this start: its prompt would join that turn.
            const ended = yield* Deferred.await(orphan.ended).pipe(
              Effect.timeoutOption(CODEX_APP_SERVER_REQUEST_DEADLINE),
            );
            if (Option.isNone(ended)) {
              return yield* toProtocolError(
                `Codex did not report the end of the turn it started on load within ${CODEX_APP_SERVER_REQUEST_DEADLINE}; the new turn was not started.`,
              );
            }
          }
          yield* startup.stage("context preparation");
          const goal = continuesRestartGoal ? goalsByNativeThread.get(threadId) : undefined;
          const input =
            goal?.status === "active"
              ? yield* toCodexInput(
                  withRestartGoalContext(turnInput.message, goal),
                  turnInput.modelSelection.model,
                )
              : codexInput;
          return yield* startCapacityTurn(turnInput, input);
        });

        /** Starts a turn and then activates its stopped goal; Stop cancels activation. */
        const activateGoal = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          threadId: string,
          codexInput: ReturnType<typeof toCodexInput>,
          // Jones: a restart after a usage limit rechecks its goal right before activating it.
          restart?: {
            readonly start: Effect.Effect<
              unknown,
              Effect.Error<ReturnType<typeof startNativeTurn>>
            >;
            readonly admit: Effect.Effect<boolean>;
          },
        ) {
          // Hold fast first turns until activation.
          const activation = {
            input: turnInput,
            stopped: false,
            wakeObjective:
              restart === undefined && goalsPausedForWake.delete(threadId)
                ? goalsByNativeThread.get(threadId)?.objective
                : undefined,
          };
          goalActivations.set(threadId, activation);
          yield* Effect.gen(function* () {
            const goalBeforeStart = goalsByNativeThread.get(threadId);
            yield* applyThreadName(threadId, turnInput.appThread.title);
            yield* restart?.start ?? startNativeTurn(turnInput, yield* codexInput);
            if (activation.stopped) return;
            // A blocked update can land while the first turn starts; do not force active.
            // A goal already blocked before `/goal resume` is the one the user asked to reactivate.
            const goalAfterStart = goalsByNativeThread.get(threadId);
            if (goalAfterStart !== goalBeforeStart && goalAfterStart?.status === "blocked") return;
            if (restart !== undefined && (!(yield* restart.admit) || activation.stopped)) return;
            const goalAtRequest = goalsByNativeThread.get(threadId);
            const { goal } = yield* client.request("thread/goal/set", {
              threadId,
              status: "active",
            });
            // Jones: the restarted goal can end before Codex confirms the restart.
            const goalAtReply = goalsByNativeThread.get(threadId);
            if (
              restart !== undefined &&
              goalAtReply !== goalAtRequest &&
              goalAtReply?.status !== "active"
            )
              return;
            goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
            if (activation.stopped) {
              const paused = yield* client.request("thread/goal/set", {
                threadId,
                status: "paused",
              });
              goalsByNativeThread.set(threadId, providerGoalFromCodex(paused.goal));
            }
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                const goal = goalsByNativeThread.get(threadId);
                if (
                  !activation.stopped &&
                  goalActivations.get(threadId) === activation &&
                  goal?.status === "paused" &&
                  goal.objective === activation.wakeObjective
                ) {
                  goalsPausedForWake.add(threadId);
                  yield* emitGoalUpdate(threadId);
                }
              }),
            ),
            Effect.ensuring(
              turnTerminalizationPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (goalActivations.get(threadId) === activation) {
                    goalActivations.delete(threadId);
                  }
                  if (goalsByNativeThread.get(threadId)?.status !== "active") {
                    yield* releaseGoalHold(threadId);
                  }
                }),
              ),
            ),
          );
        });

        // The adapter owns native reads and activation. Jones owns restart admission and retry.
        const restartLimitedGoal = (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          threadId: string,
          startTurn: ReturnType<typeof startNativeTurn>,
        ) =>
          CodexGoalRestart.restartLimitedGoal({
            turn: { ...turnInput, nativeThreadId: threadId },
            goals: adapterOptions.failoverEvidence!.goals!,
            startTurn,
            scope,
            activate: (restart) => activateGoal(turnInput, threadId, Effect.succeed([]), restart),
            activating: () => goalActivations.has(threadId),
            current: () => goalsByNativeThread.get(threadId),
            read: Effect.suspend(() => client.request("thread/goal/get", { threadId })).pipe(
              Effect.timeout(STOP_REQUEST_BUDGET_MS),
              Effect.map(({ goal }) => goal ?? null),
              Effect.catch((error) =>
                Effect.succeed(
                  isCodexGoalsUnsupportedError(error)
                    ? ("unsupported" as const)
                    : ("unknown" as const),
                ),
              ),
            ),
            publish: Effect.fn("CodexAdapter.publishRestartGoal")(function* (
              goal: CodexThreadGoal | null,
              unchanged: boolean,
            ) {
              if (unchanged)
                recordNativeGoal(threadId, goal == null ? null : providerGoalFromCodex(goal));
              yield* emitGoalUpdate(threadId);
            }),
            ownContext: Ref.get(activeTurns).pipe(
              Effect.map((turns) =>
                Array.from(turns.values()).find(
                  (context) => context.subagent === null && context.input.runId === turnInput.runId,
                ),
              ),
            ),
            saysStopped: (context, message) =>
              emitSystemNotice(
                context,
                `goal-not-restarted:${turnInput.runId}`,
                "Goal still stopped",
                message,
                "warning",
              ),
          });

        // Codex reports a thread's goal after it answers the load, so the report can still be in
        // flight. Reading the goal also delivers a turn Codex started before it answers the read.
        // A failed read leaves the goal unknown, and it fails: an unknown goal is not an absent one.
        const readUnreportedGoal = (threadId: string) =>
          Effect.suspend(() =>
            goalsByNativeThread.has(threadId)
              ? Effect.void
              : client.request("thread/goal/get", { threadId }).pipe(
                  withAppServerDeadline("thread/goal/get"),
                  // A Codex without goals has none to read.
                  Effect.catchIf(isCodexGoalsUnsupportedError, () =>
                    Effect.succeed({ goal: null }),
                  ),
                  Effect.flatMap(({ goal }) => {
                    if (goalsByNativeThread.has(threadId)) return Effect.void;
                    recordNativeGoal(threadId, goal == null ? null : providerGoalFromCodex(goal));
                    return emitGoalUpdate(threadId);
                  }),
                  // A report that arrived during a failed read is the answer. A read with no answer
                  // retired the session, and that still fails.
                  Effect.catchIf(
                    (error) =>
                      // oxlint-disable-next-line t3code/no-inline-schema-compile -- legacy Jones guard compiled where it is used
                      !Schema.is(CodexAppServerUnresponsiveError)(error) &&
                      goalsByNativeThread.has(threadId),
                    () => Effect.void,
                  ),
                ),
          );

        /**
         * Ends a restart load whose run did not take the goal over, so the goal pauses like it
         * does for a turn no run owns. The load stays in place until the pause is done, so a turn
         * Codex reports in between is stopped here and does not pause the goal out of sight.
         */
        const endRestartLoad = Effect.fnUntraced(function* (
          threadId: string,
          load: NonNullable<ReturnType<typeof restartLoads.get>>,
          // A run that ended no longer reads this thread's events, so the session stores the pause.
          runEnded: boolean,
        ) {
          const owned = () => restartLoads.get(threadId) === load;
          if (!owned()) return;
          if (!load.loaded) {
            // No answer yet: the goal is not T3's to pause, and Stop does not wait for Codex.
            if (runEnded) load.ended = true;
            else restartLoads.delete(threadId);
            return;
          }
          goalUpdatesHeld.add(threadId);
          yield* Effect.gen(function* () {
            yield* readUnreportedGoal(threadId);
            // The read took time: a retry of the run can own the load by now.
            if (!owned()) return;
            if (goalsByNativeThread.get(threadId)?.status === "active") {
              const { goal } = yield* client
                .request("thread/goal/set", { threadId, status: "paused" })
                .pipe(withAppServerDeadline("thread/goal/set"));
              recordNativeGoal(threadId, providerGoalFromCodex(goal));
            }
            if (owned()) restartLoads.delete(threadId);
          }).pipe(
            Effect.catch((cause) => {
              // The goal can still be active. The load of a run that ended stays in place as
              // ended, so no retry takes it, and the next end, turn or orphan turn pauses again.
              if (owned()) {
                if (runEnded) load.ended = true;
                if (load.ended !== true) restartLoads.delete(threadId);
              }
              return Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause });
            }),
            Effect.ensuring(
              Effect.suspend(() => {
                goalUpdatesHeld.delete(threadId);
                return emitGoalUpdate(threadId, runEnded);
              }),
            ),
          );
        });

        /**
         * Whether a turn continues the goal for a run a restart cut off. Any other turn on a
         * restart load means that run never took the goal over. So does a turn on a load whose
         * run ended with the goal not paused.
         */
        const continuesRestartLoad = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          threadId: string,
        ) {
          const load = restartLoads.get(threadId);
          if (
            (load?.ended === true && load.loaded) ||
            (turnInput.restartContinuationOfRunId === undefined && load?.runId !== turnInput.runId)
          ) {
            if (load !== undefined) {
              yield* endRestartLoad(threadId, load, false);
              // Only a failed pause of a stopped goal leaves the load in place. The goal can
              // still be active, so this turn does not start, and the next one pauses again.
              if (restartLoads.get(threadId) === load) {
                return yield* toProtocolError(
                  "Codex did not pause the stopped goal; the new turn was not started.",
                );
              }
            }
            return false;
          }
          // A turn Codex started on load must stop before this one.
          yield* readUnreportedGoal(threadId);
          return true;
        });

        /**
         * Setting or resuming a goal starts the first goal turn with this run's
         * turn configuration (approvals, sandbox, model, plan mode), since a
         * turn Codex starts on its own reuses the last turn's settings.
         */
        const runGoalCommand = Effect.fn("CodexAdapter.runGoalCommand")(
          function* (
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            command: OrchestrationV2GoalCommand,
          ) {
            yield* rejectIfRetired;
            if (command.type === "set") yield* validateCodexGoalObjective(command.objective);
            const threadId = yield* getNativeThreadId(turnInput.providerThread);
            rootProviderThreads.set(threadId, turnInput.providerThread);
            const readGoal = client
              .request("thread/goal/get", { threadId })
              .pipe(
                Effect.map((response) =>
                  response.goal == null ? null : providerGoalFromCodex(response.goal),
                ),
              );
            const current = yield* readGoal;
            recordNativeGoal(threadId, current);
            if (command.type === "show") {
              return yield* completeGoalCommandTurn(
                turnInput,
                current === null ? "No goal is set." : describeCodexGoal(current),
              );
            }
            goalsPausedForWake.delete(threadId);
            restartLoads.delete(threadId);
            const producer = (yield* CodexProducerContext) ?? currentProducer;
            // Keep mutation custody through synthetic completion or the actual queue offer.
            const goalAdmission = {
              goalMutationIsCurrent: () =>
                ownsNativeBinding(producer, threadId, turnInput.providerThread.id),
            };
            const clearGoal = startup.observe(
              producer,
              client.request("thread/goal/clear", { threadId }),
              goalAdmission,
            );
            if (command.type === "clear") {
              const { cleared } = yield* clearGoal;
              goalsByNativeThread.set(threadId, null);
              return yield* completeGoalCommandTurn(turnInput, cleared ? null : "No goal is set.");
            }
            if (current === null && command.type !== "set") {
              return yield* completeGoalCommandTurn(turnInput, "No goal is set.");
            }
            if (command.type === "pause") {
              const { goal } = yield* startup.observe(
                producer,
                client.request("thread/goal/set", {
                  threadId,
                  status: "paused",
                }),
                goalAdmission,
              );
              goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
              return yield* completeGoalCommandTurn(turnInput, null);
            }
            yield* requireRoutedCodexUsage(
              producer.client,
              turnInput.runtimePolicy,
              codexProducerEnvironment(producer),
            );
            if (turnInput.runtimePolicy.autoAccountDigest !== undefined)
              yield* turnInput.revalidateStartAdmission ?? Effect.void;
            if (producer !== currentProducer || !producer.active)
              return yield* toProtocolError("Codex goal binding changed before dispatch.");
            if (command.type === "set") {
              goalUpdatesHeld.add(threadId);
              if (current !== null) yield* clearGoal;
              // Keep paused until our turn starts so Codex cannot start one first.
              const { goal } = yield* startup.observe(
                producer,
                client.request("thread/goal/set", {
                  threadId,
                  objective: command.objective,
                  status: "paused",
                }),
                goalAdmission,
              );
              goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
            }
            // A bare objective gets echoed back, and "start this goal" gets a
            // create_goal call that Codex rejects because the goal already exists.
            yield* activateGoal(
              turnInput,
              threadId,
              command.type === "set"
                ? toCodexInput({
                    ...turnInput,
                    message: {
                      ...turnInput.message,
                      text: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${command.objective}`,
                    },
                  })
                : Effect.succeed([]),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  const threadId = turnInput.providerThread.nativeThreadRef?.nativeId;
                  return threadId == null || !goalUpdatesHeld.has(threadId)
                    ? Effect.void
                    : releaseGoalUpdates(threadId);
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CODEX_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const mcpAppsError = (detail: string) => (cause: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CODEX_PROVIDER,
            detail,
            payload: cause,
          });
        // Codex unloads idle threads; MCP requests against one fail until it is resumed.
        // The session's model and cwd belong to whichever thread opened this shared
        // app-server, so leave them out: Codex resumes with the thread's saved settings
        // and loads that workspace's project MCP servers.
        const withLoadedThread = <A, E, R>(
          providerThread: OrchestrationV2ProviderThread,
          threadId: string,
          request: Effect.Effect<A, E, R>,
        ) =>
          request.pipe(
            Effect.catchIf(isCodexThreadNotFoundError, () =>
              Effect.all([
                // Codex resumes in the thread's saved cwd, whose project config can add servers.
                readCodexThreadHistoryMetadata(client.raw, threadId).pipe(
                  Effect.map(({ cwd }) => cwd),
                  Effect.orElseSucceed(() => undefined),
                  withAppServerDeadline("thread/read"),
                  Effect.flatMap((cwd) =>
                    readMcpServerNames(cwd).pipe(
                      Effect.flatMap((names) =>
                        Effect.all([
                          readThreadMcpSession(providerThread.appThreadId, cwd, names),
                          Effect.succeed(names),
                        ]),
                      ),
                    ),
                  ),
                ),
                backgroundCompactionEnabled,
              ]).pipe(
                Effect.flatMap(([[mcpSession, mcpServerNames], backgroundCompaction]) =>
                  resumeNativeThread(threadId, mcpServerNames, mcpSession, {
                    excludeTurns: true,
                    ...codexThreadRuntimeParams({
                      backgroundCompaction,
                      lateBackgroundCompaction: supportsCompactionThreshold,
                      mcpToolRefresh: supportsMcpToolRefresh,
                      threadId: providerThread.appThreadId,
                      mcpSession,
                      mcpServerNames,
                    }),
                  }),
                ),
                Effect.andThen(request),
              ),
            ),
          );
        const mcpApps: ProviderAdapter.ProviderAdapterMcpApps = {
          listTools: Effect.fn("CodexAdapter.listTools")(
            function* (toolsInput) {
              const threadId = yield* getNativeThreadId(toolsInput.providerThread);
              const response = yield* withLoadedThread(
                toolsInput.providerThread,
                threadId,
                ensureInitialized.pipe(
                  Effect.andThen(
                    client.request("mcpServerStatus/list", {
                      threadId,
                      serverName: toolsInput.server,
                      detail: "toolsAndAuthOnly",
                    }),
                  ),
                ),
              );
              const server = response.data.find((entry) => entry.name === toolsInput.server);
              return Object.values(server?.tools ?? {});
            },
            Effect.mapError(mcpAppsError("Failed to list Codex MCP tools.")),
          ),
          callTool: Effect.fn("CodexAdapter.callTool")(
            function* (callInput) {
              const threadId = yield* getNativeThreadId(callInput.providerThread);
              const response = yield* withLoadedThread(
                callInput.providerThread,
                threadId,
                ensureInitialized.pipe(
                  Effect.andThen(
                    client.request("mcpServer/tool/call", {
                      threadId,
                      server: callInput.server,
                      tool: callInput.tool,
                      arguments: callInput.arguments as Schema.Json,
                    }),
                  ),
                ),
              );
              return {
                content: response.content,
                ...(response.structuredContent === undefined
                  ? {}
                  : { structuredContent: response.structuredContent }),
                ...(response.isError === true ? { isError: true } : {}),
                ...(response._meta === undefined ? {} : { _meta: response._meta }),
              };
            },
            Effect.mapError(mcpAppsError("Codex MCP tool call failed.")),
          ),
          readResource: Effect.fn("CodexAdapter.readResource")(
            function* (readInput) {
              const threadId = yield* getNativeThreadId(readInput.providerThread);
              const response = yield* withLoadedThread(
                readInput.providerThread,
                threadId,
                ensureInitialized.pipe(
                  Effect.andThen(
                    client.request("mcpServer/resource/read", {
                      threadId,
                      server: readInput.server,
                      uri: readInput.uri,
                    }),
                  ),
                ),
              );
              return { contents: response.contents };
            },
            Effect.mapError(mcpAppsError("Codex MCP resource read failed.")),
          ),
        };

        // turn/steer carries no settings, and the turns Codex starts on its own reuse the thread's.
        const applyServiceTier = Effect.fn("CodexAdapter.applyServiceTier")(function* (
          threadId: string,
          modelSelection: ModelSelection | undefined,
        ) {
          const serviceTier =
            adapterOptions.resolveRuntime === undefined
              ? getCodexServiceTierOptionValue(modelSelection)
              : undefined;
          if (serviceTier === undefined) return;
          const applied = yield* client
            .request("thread/settings/update", { threadId, serviceTier })
            .pipe(
              Effect.as(true),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.codex-service-tier-update-failed", {
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          if (!applied) return;
          for (const turn of (yield* Ref.get(activeTurns)).values()) {
            if (turn.providerThread.nativeThreadRef?.nativeId === threadId) {
              turn.appliedServiceTier = serviceTier;
            }
          }
        });

        const liveTierResults = new WeakMap<
          ActiveCodexTurnContext,
          {
            revision: number;
            result: "confirmed" | "unsupported" | "unconfirmed";
          }
        >();
        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          listenerLoadId: (thread) => {
            const id = thread.nativeThreadRef?.nativeId;
            return id == null ? undefined : pinnedMcpServers.get(currentProducer)?.get(id)?.loadId;
          },
          instanceId: adapterOptions.instanceId,
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            return withStartupPhase(session);
          },
          eventOriginMode: "captured",
          events: Stream.fromQueue(events),
          isUsageLoginCurrent,
          onTurnItemDelivered: (item) => {
            undeliveredResults.delete(item);
          },
          canReuseContextUsage: canReuseCodexContextUsage,
          normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
          // Exec sessions, background terminals and subagents all live in the app-server process.
          backgroundTasksEndWithProcess: true,
          // Idle release can beat delayed subagent resumes: Codex reports them completed between turns with no resume-expected signal.
          hasPendingBackgroundWork: Effect.gen(function* () {
            if (
              currentProducer.active &&
              (lateStarts.hasPendingStop(currentProducer.generation) ||
                hasPendingRootStop(currentProducer))
            )
              return true;
            if (Array.from(capacityByThread.values()).some(capacityWorkPending)) return true;
            for (const items of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
              if (items.size > 0) {
                return true;
              }
            }
            for (const items of (yield* Ref.get(runningDynamicToolsByTurn)).values()) {
              if (items.size > 0) {
                return true;
              }
            }
            if ((yield* Ref.get(pendingMcpCaptures)).size > 0) {
              return true;
            }
            for (const state of imageTurns.values()) {
              if (state.running.size > 0 || state.saved.size > 0) return true;
            }
            const registeredSubagents = yield* Ref.get(subagentThreads);
            for (const subagent of registeredSubagents.values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            if (undeliveredResults.size > 0) return true;
            // Start-Process can finish while its worker still belongs to the app-server's kill job.
            if (client.windowsShellThreads !== undefined) {
              const threads = yield* client.windowsShellThreads;
              return threads.some(
                (id) => appThreadByNativeThread.has(id) || registeredSubagents.has(id),
              );
            }
            return false;
          }),
          readThreadActivity: Effect.fn("CodexAdapter.readThreadActivity")(
            function* (providerThread) {
              const unavailable = (
                reason: string,
              ): RuntimeObservation.ProviderRuntimeObservation => ({ status: "unknown", reason });
              const producer = currentProducer;
              const nativeId = providerThread.nativeThreadRef?.nativeId;
              const bound = nativeId == null ? undefined : producer.bindings.get(nativeId);
              if (
                !producer.active ||
                bound === undefined ||
                bound.id !== providerThread.id ||
                bound.appThreadId !== providerThread.appThreadId ||
                bound.providerSessionId !== input.providerSessionId ||
                bound.providerInstanceId !== adapterOptions.instanceId ||
                providerThread.providerInstanceId !== bound.providerInstanceId ||
                providerThread.providerSessionId !== bound.providerSessionId ||
                providerThread.driver !== CODEX_PROVIDER ||
                providerThread.nativeThreadRef?.driver !== CODEX_PROVIDER ||
                providerThread.runtimeIdentity?.runtimeGeneration !== producer.generation
              )
                return unavailable("runtime_binding_changed");
              const binding = runtimeBinding(bound, producer.generation);
              if (binding === undefined) return unavailable("native_binding_unavailable");
              const active = yield* Ref.get(activeTurns);
              const contexts = [...active.values(), ...(yield* Ref.get(settledTurns)).values()];
              const allAgents = [...(yield* Ref.get(subagentThreads)).values()];
              const roots = [
                ...contexts,
                ...allAgents.map((agent) => approvalOwnerCodexTurn(agent.parentContext).owner),
              ].filter(
                (context) =>
                  context.providerThread.id === providerThread.id &&
                  context.providerThread.runtimeIdentity?.runtimeGeneration === producer.generation,
              );
              const owns = (context: ActiveCodexTurnContext) =>
                roots.some((root) => context === root || isDescendantCodexTurn(context, root));
              const commands = yield* Ref.get(runningCommandItemsByTurn);
              const tools = yield* Ref.get(runningDynamicToolsByTurn);
              const agents = allAgents.filter((agent) => owns(agent.parentContext));
              const turnItems: Parameters<
                typeof BackgroundLiveness.providerSessionBackgroundLiveness
              >[0]["turnItems"][number][] = [];
              for (const context of contexts.filter(owns)) {
                for (const item of commands.get(context.nativeTurnId)?.values() ?? []) {
                  turnItems.push({
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CODEX_PROVIDER,
                      nativeItemId: item.id,
                    }),
                    threadId: binding.threadId,
                    providerThreadId: binding.providerThreadId,
                    parentItemId: context.subagent?.turnItemId ?? null,
                    nodeId: context.subagent?.subagentNodeId ?? null,
                    type: "command_execution",
                    status: "running",
                  });
                }
                for (const item of tools.get(context.nativeTurnId)?.values() ?? []) {
                  turnItems.push({
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CODEX_PROVIDER,
                      nativeItemId: item.id,
                    }),
                    threadId: binding.threadId,
                    providerThreadId: binding.providerThreadId,
                    parentItemId: context.subagent?.turnItemId ?? null,
                    nodeId: context.subagent?.subagentNodeId ?? null,
                    type: "dynamic_tool",
                    status: "running",
                    input: item.arguments,
                  });
                }
              }
              const background = BackgroundLiveness.providerSessionBackgroundLiveness({
                runtimeLive: producer.active,
                threadId: binding.threadId,
                providerThreadId: binding.providerThreadId,
                providerThreads: [],
                subagents: agents.map((agent) => ({
                  id: agent.subagentNodeId,
                  threadId: binding.threadId,
                  status: [...agent.nativeTurnIds].some((id) => active.has(id))
                    ? "running"
                    : agent.task.status,
                })),
                turnItems,
              });
              const observedAt = DateTime.formatIso(yield* DateTime.now);
              if (
                !producer.active ||
                currentProducer !== producer ||
                producer.bindings.get(binding.nativeThreadId) !== bound
              )
                return unavailable("runtime_binding_changed");
              const request = capacityByThread.get(binding.nativeThreadId);
              const nativeBusy =
                roots.some((root) => active.has(root.nativeTurnId)) ||
                (request !== undefined &&
                  currentCapacityBinding(request) &&
                  capacityWorkPending(request));
              if (background === null && !nativeBusy)
                return unavailable("native_background_coverage_incomplete");
              return {
                binding,
                observedAt,
                backgroundCoverage: "partial",
                status: background ?? "busy",
              } satisfies RuntimeObservation.ProviderRuntimeObservation;
            },
          ),
          // Untraced: the run's event stream calls this once per provider event.
          hasPendingBackgroundWorkForThread: Effect.fnUntraced(function* (providerThread) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            const producer = currentProducer;
            if (
              nativeThreadId != null &&
              ownsNativeBinding(producer, nativeThreadId, providerThread.id) &&
              (lateStarts.hasPendingStop(producer.generation, nativeThreadId) ||
                hasPendingRootStop(producer, nativeThreadId, { ignoreIdleObservers: true }))
            )
              return true;
            const request = capacityByThread.get(nativeThreadId ?? "");
            if (
              request !== undefined &&
              request.input.providerThread.id === providerThread.id &&
              capacityWorkPending(request)
            )
              return true;
            const contexts = [
              ...(yield* Ref.get(activeTurns)).values(),
              ...(yield* Ref.get(settledTurns)).values(),
            ];
            for (const context of contexts) {
              // A parent turn that ended is in neither list while its subagent still runs.
              if (
                context.providerThread.id !== providerThread.id &&
                !isSubagentOfProviderThread(context, providerThread.id)
              )
                continue;
              if (yield* turnHasRetainedBackgroundWork(context.nativeTurnId)) return true;
              if (
                context.subagent !== null &&
                (yield* Ref.get(activeTurns)).has(context.nativeTurnId)
              )
                return true;
            }
            return false;
          }),
          ensureThread: Effect.fn("CodexAdapter.ensureThread")(
            function* (threadInput) {
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              const guard = NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
                threadId: threadInput.threadId,
                cwd: threadInput.runtimePolicy.cwd,
              });
              yield* guard;
              yield* ensureInitialized;
              const revalidate = ((yield* CurrentRevalidation) ?? Effect.void).pipe(
                Effect.mapError((cause) => new UnappliedEnsureThread(threadInput.threadId, cause)),
              );
              yield* revalidate;
              yield* requireRoutedCodexUsage(
                producer.client,
                threadInput.runtimePolicy,
                codexProducerEnvironment(producer),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new UnappliedEnsureThread(
                      threadInput.threadId,
                      cause._tag === "CodexRoutedAccountUsageLimit"
                        ? new ProviderAdapter.ProviderAdapterProtocolError({
                            driver: CODEX_PROVIDER,
                            detail: cause.message,
                            cause,
                          })
                        : cause,
                    ),
                ),
              );
              const mcpServerNames = yield* readMcpServerNames(threadInput.runtimePolicy.cwd);
              const mcpSession = yield* readThreadMcpSession(
                threadInput.threadId,
                threadInput.runtimePolicy.cwd,
                mcpServerNames,
              );
              const models =
                adapterOptions.models === undefined ? [] : yield* adapterOptions.models;
              const backgroundCompaction = yield* backgroundCompactionEnabled;
              yield* guard;
              yield* rejectIfRetired;
              yield* admitThread(producer, threadInput.threadId);
              yield* revalidate;
              const loadId = String(++loadSequence);
              const response = yield* startup.observe(
                producer,
                client.request("thread/start", {
                  ...withListenerOwner(
                    codexThreadRuntimeParams({
                      threadId: threadInput.threadId,
                      mcpSession,
                      mcpServerNames,
                      modelSelection: threadInput.modelSelection,
                      includeServiceTier: adapterOptions.resolveRuntime === undefined,
                      runtimePolicy: threadInput.runtimePolicy,
                      reasoningEffort: codexReasoningEffort(models, threadInput.modelSelection),
                      backgroundCompaction,
                      lateBackgroundCompaction: supportsCompactionThreshold,
                      mcpToolRefresh: supportsMcpToolRefresh,
                    }),
                    loadId,
                  ),
                  threadSource: IdAllocator.isDelegatedTaskThread(threadInput.threadId)
                    ? "subagent"
                    : "user",
                }),
                "binding",
                "thread/start",
              );
              pinMcpServers(
                producer,
                response.thread.id,
                mcpServerNames,
                backgroundCompaction,
                mcpSession,
                loadId,
              );
              // MCP startup can report before the first turn, so the thread names its owner now.
              appThreadByNativeThread.set(response.thread.id, threadInput.threadId);
              const native = providerThreadFromCodexThread({
                appThreadId: threadInput.threadId,
                idAllocator,
                ownerNodeId: threadInput.existingProviderThread?.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                thread: response.thread,
              });
              const thread =
                threadInput.existingProviderThread === undefined
                  ? native
                  : {
                      ...threadInput.existingProviderThread,
                      ...native,
                      id: threadInput.existingProviderThread.id,
                    };
              const bound = yield* bindRuntimeThread(
                producer,
                thread,
                threadInput.modelSelection,
                codexObservedRuntimeIdentity("thread/start", response),
              );
              yield* reportStartupPhase();
              yield* reportMcpStartup(response.thread.id);
              return bound;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CODEX_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("CodexAdapter.resumeThread")(
            function* (threadInput) {
              if (NativeProvider.isNativeProviderGuardActive(nativeCreationGuard))
                return yield* toProtocolError(
                  "Native creation cannot resume or replace a conversation.",
                );
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              const nativeThreadId = yield* getNativeThreadId(threadInput.providerThread);
              if (threadInput.providerThread.driver !== CODEX_PROVIDER)
                return yield* toProtocolError(
                  "Cannot resume Codex without a valid saved Codex conversation.",
                );
              const appThreadId = threadInput.threadId ?? threadInput.providerThread.appThreadId;
              if (appThreadId !== null) yield* admitThread(producer, appThreadId);
              else if (input.runtimeLifecycle !== undefined)
                return yield* toProtocolError(
                  "A managed Codex resume needs an owning application thread.",
                );
              yield* assertRuntimeUseActive;
              if (
                appThreadId === null &&
                [...pendingPublications.values()].some((pending) => pending.producer === producer)
              )
                return yield* new ProviderRuntimeBindingError({
                  driver: CODEX_PROVIDER,
                  detail: "Codex metadata resume cannot settle a retained publication.",
                });
              const completeMetadata =
                appThreadId === null
                  ? yield* startup.captureUnmanagedResume(
                      producer,
                      nativeThreadId,
                      () => producer.active && producer === currentProducer,
                    )
                  : undefined;
              const revalidate = (yield* CurrentRevalidation) ?? Effect.void;
              yield* revalidate;
              const mcpServerNames = yield* readMcpServerNames(threadInput.runtimePolicy?.cwd);
              const asyncCompaction = yield* backgroundCompactionEnabled;
              const mcpSession = yield* readThreadMcpSession(
                appThreadId,
                threadInput.runtimePolicy?.cwd,
                mcpServerNames,
              );
              const resume = resumeNativeThread(nativeThreadId, mcpServerNames, mcpSession, {
                excludeTurns: true,
                ...codexThreadRuntimeParams({
                  backgroundCompaction: asyncCompaction,
                  lateBackgroundCompaction: supportsCompactionThreshold,
                  mcpToolRefresh: supportsMcpToolRefresh,
                  threadId: appThreadId,
                  mcpSession,
                  mcpServerNames,
                  includeServiceTier: adapterOptions.resolveRuntime === undefined,
                  ...(threadInput.modelSelection === undefined
                    ? {}
                    : {
                        modelSelection: threadInput.modelSelection,
                        // A loaded thread runs at its load effort; a higher turn/start effort is ignored.
                        reasoningEffort: codexReasoningEffort(
                          adapterOptions.models === undefined ? [] : yield* adapterOptions.models,
                          threadInput.modelSelection,
                        ),
                      }),
                  ...(threadInput.runtimePolicy === undefined
                    ? {}
                    : { runtimePolicy: threadInput.runtimePolicy }),
                }),
                ...(threadInput.restartContinuationRunId === undefined ||
                threadInput.runtimePolicy === undefined
                  ? {}
                  : yield* codexLoadPermissions(threadInput.runtimePolicy)),
              });
              // Codex resumes an active goal's turns right after the response; own them before it.
              const previousRoot = rootProviderThreads.get(nativeThreadId);
              rootProviderThreads.set(nativeThreadId, threadInput.providerThread);
              // A Stop whose pause Codex rejected keeps its ended load through a reload of the same
              // thread. The goal can still be active, so no new load replaces it, and it counts
              // as not loaded until Codex accepts this load or starts a turn on it.
              const stoppedLoad = restartLoads.get(nativeThreadId);
              const restartLoad =
                stoppedLoad?.ended === true
                  ? stoppedLoad
                  : threadInput.restartContinuationRunId === undefined
                    ? undefined
                    : { runId: threadInput.restartContinuationRunId, loaded: false };
              if (restartLoad === undefined) restartLoads.delete(nativeThreadId);
              else {
                restartLoad.loaded = false;
                restartLoads.set(nativeThreadId, restartLoad);
              }
              goalUpdatesHeld.add(nativeThreadId);
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(revalidate),
                Effect.andThen(
                  readRoutedCodexAccount(
                    producer.client,
                    threadInput.runtimePolicy,
                    codexProducerEnvironment(producer),
                    false,
                    routingStore,
                  ),
                ),
                Effect.andThen(revalidate),
                Effect.andThen(
                  appThreadId === null
                    ? resume
                    : Effect.suspend(() => {
                        appThreadByNativeThread.set(nativeThreadId, appThreadId);
                        return reportingResume(appThreadId, resume).pipe(
                          Effect.ensuring(
                            Effect.sync(() => {
                              if (appThreadByNativeThread.get(nativeThreadId) === appThreadId)
                                appThreadByNativeThread.delete(nativeThreadId);
                            }),
                          ),
                        );
                      }),
                ),
                // Stay registered: a lost or undecodable response may still have resumed the thread.
                Effect.onError(() =>
                  Effect.suspend(() => {
                    if (previousRoot !== undefined) {
                      rootProviderThreads.set(nativeThreadId, previousRoot);
                    }
                    return releaseGoalUpdates(nativeThreadId);
                  }),
                ),
              );
              if (response.thread.id !== nativeThreadId) {
                yield* releaseGoalUpdates(nativeThreadId);
                return yield* new ProviderRuntimeBindingError({
                  driver: CODEX_PROVIDER,
                  detail:
                    "Codex resumed a different native conversation; continuation is unconfirmed.",
                });
              }

              if (restartLoad !== undefined) restartLoad.loaded = true;
              const resumed = {
                ...threadInput.providerThread,
                appThreadId,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                status: "idle",
                nativeThreadRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: response.thread.id,
                  strength: "strong",
                },
                nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
                updatedAt: codexTimestamp(response.thread.updatedAt),
              } satisfies OrchestrationV2ProviderThread;
              if (completeMetadata !== undefined)
                return yield* completeMetadata(response.thread.id, resumed).pipe(
                  Effect.ensuring(releaseGoalUpdates(nativeThreadId)),
                );
              return yield* bindRuntimeThread(
                producer,
                resumed,
                threadInput.modelSelection ?? input.modelSelection,
                codexObservedRuntimeIdentity("thread/resume", response),
              ).pipe(Effect.ensuring(releaseGoalUpdates(nativeThreadId)));
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isCodexActiveWriterError(cause)
                    ? new ProviderAdapter.ProviderAdapterThreadInUseError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: threadInput.providerThread.id,
                        detail: CODEX_THREAD_IN_USE_MESSAGE,
                        cause,
                      })
                    : new ProviderAdapter.ProviderAdapterResumeThreadError({
                        driver: CODEX_PROVIDER,
                        providerSessionId: input.providerSessionId,
                        providerThreadId: threadInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          compactThread: Effect.fn("CodexAdapter.compactThread")(
            function* (turnInput) {
              const threadId = yield* getNativeThreadId(turnInput.providerThread);
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              yield* bindContinuity(turnInput, producer);
              yield* requireRoutedCodexUsage(
                producer.client,
                turnInput.runtimePolicy,
                codexProducerEnvironment(producer),
              );
              yield* turnInput.revalidateStartAdmission ?? Effect.void;
              if (producer !== currentProducer || !producer.active)
                return yield* toProtocolError("Codex compact binding changed before dispatch.");
              yield* Ref.update(pendingRootTurns, (current) =>
                new Map(current).set(threadId, { turnInput }),
              );
              // Cleared on interrupt too, as startTurn does: an interrupted start
              // must not adopt the native turn that a late turn/started reports.
              yield* client.request("thread/compact/start", { threadId }).pipe(
                Effect.onError(() =>
                  Ref.update(pendingRootTurns, (current) => {
                    const next = new Map(current);
                    next.delete(threadId);
                    return next;
                  }),
                ),
              );
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause,
                    }),
                ),
              ),
          ),
          injectHistory: Effect.fn("CodexAdapter.injectHistory")(
            function* (
              input: Parameters<
                NonNullable<ProviderAdapter.ProviderAdapterSessionRuntime["injectHistory"]>
              >[0],
            ) {
              const prepared = yield* Effect.gen(function* () {
                if (hasUnknownNativeStart())
                  return yield* toProtocolError(
                    "Codex has an unconfirmed native effect; history injection is not safe.",
                  );
                const producer = (yield* CodexProducerContext) ?? currentProducer;
                yield* NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
                  threadId: input.providerThread.appThreadId,
                  runtimeGeneration: producer.generation,
                });
                const threadId = yield* getNativeThreadId(input.providerThread);
                const items = historyResponseItems(input.messages, input.context);
                yield* requireRoutedCodexUsage(
                  producer.client,
                  input.runtimePolicy,
                  codexProducerEnvironment(producer),
                );
                yield* input.revalidateStartAdmission ?? Effect.void;
                yield* requestAdmission("thread/inject_items", { threadId }, producer);
                const canEnqueue = () =>
                  ownsNativeBinding(producer, threadId, input.providerThread.id) &&
                  !hasUnknownNativeStart() &&
                  !lateStarts.blocksStart({
                    runtimeGeneration: producer.generation,
                    nativeThreadId: threadId,
                  });
                if (!canEnqueue())
                  return yield* toProtocolError(
                    "Codex history injection no longer has safe native admission.",
                  );
                return { producer, threadId, items, canEnqueue };
              }).pipe(Effect.mapError((cause) => new HistoryNotApplied({ cause })));
              let enqueued = false;
              return yield* withRequestAdmission(
                prepared.producer.client.request("thread/inject_items", {
                  threadId: prepared.threadId,
                  items: prepared.items,
                }),
                {
                  canEnqueue: prepared.canEnqueue,
                  onEnqueued: () => {
                    enqueued = true;
                  },
                },
              ).pipe(
                Effect.mapError((cause) => (enqueued ? cause : new HistoryNotApplied({ cause }))),
                Effect.as(true),
                Effect.catchTags({
                  CodexAppServerRequestError: (error) => {
                    const outcome = historyInjectionRejection(error);
                    if (outcome === "unsupported") return Effect.succeed(false);
                    return Effect.fail(
                      outcome === "not_applied" ? new HistoryNotApplied({ cause: error }) : error,
                    );
                  },
                }),
              );
            },
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: "Failed to inject historical context",
                  cause,
                }),
            ),
          ),
          endRestartLoad: ({ providerThread, runId }) =>
            Effect.suspend(() => {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              const load = nativeThreadId == null ? undefined : restartLoads.get(nativeThreadId);
              return nativeThreadId == null || load?.runId !== runId
                ? Effect.void
                : endRestartLoad(nativeThreadId, load, true);
            }),
          retryRestartLoad: ({ providerThread, runId, retryRunId }) =>
            Effect.sync(() => {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              const load = nativeThreadId == null ? undefined : restartLoads.get(nativeThreadId);
              if (nativeThreadId != null && load?.runId === runId && load.ended !== true) {
                restartLoads.set(nativeThreadId, { ...load, runId: retryRunId });
              }
            }),
          resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
          prefersMessageReferences: true,
          supportsRestartSteerReceipts: () => supportsRestartSteerReceipts,
          reportsSteerAcceptance: true,
          startTurn: (turnInput) => {
            const continuation =
              turnInput.restartContinuationOfRunId !== undefined || turnInput.resume === true;
            const goalCommand = !continuation ? parseCodexGoalCommand(turnInput.message) : null;
            if (goalCommand !== null) return runGoalCommand(turnInput, goalCommand);
            const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
            return Effect.gen(function* () {
              yield* rejectIfRetired;
              const continuesRestartGoal =
                nativeThreadId != null && (yield* continuesRestartLoad(turnInput, nativeThreadId));
              const projectedGoal = turnInput.providerThread.goal;
              if (
                !continuation &&
                nativeThreadId != null &&
                projectedGoal?.status === "paused" &&
                projectedGoal.resumeOnWake === true &&
                !goalsByNativeThread.has(nativeThreadId)
              ) {
                const observed = yield* client
                  .request("thread/goal/get", { threadId: nativeThreadId })
                  .pipe(Effect.timeoutOption(STOP_REQUEST_BUDGET_MS));
                if (Option.isNone(observed))
                  return yield* toProtocolError(
                    "Codex could not verify the native goal before prompt delivery.",
                  );
                const { goal } = observed.value;
                recordNativeGoal(
                  nativeThreadId,
                  goal == null ? null : providerGoalFromCodex(goal),
                  projectedGoal,
                );
              }
              if (nativeThreadId != null) limitedGoals.turnStarted(nativeThreadId);
              const claimed =
                nativeThreadId == null
                  ? undefined
                  : yield* (
                      adapterOptions.failoverEvidence?.goals?.claim({
                        ...turnInput,
                        nativeThreadId,
                      }) ?? Effect.undefined
                    );
              const restartsGoal =
                nativeThreadId != null &&
                claimed !== undefined &&
                (claimed !== "unavailable" ||
                  (goalsByNativeThread.get(nativeThreadId) ?? projectedGoal)?.status ===
                    "usage_limited");
              if (
                !continuation &&
                nativeThreadId != null &&
                goalsPausedForWake.has(nativeThreadId) &&
                goalsByNativeThread.get(nativeThreadId)?.status === "paused"
              ) {
                return yield* activateGoal(
                  turnInput,
                  nativeThreadId,
                  toCodexInput(turnInput, turnInput.modelSelection.model),
                );
              }
              if (restartsGoal) {
                return yield* restartLimitedGoal(
                  turnInput,
                  nativeThreadId,
                  startNativeTurn(
                    turnInput,
                    turnInput.resume !== true
                      ? yield* toCodexInput(turnInput, turnInput.modelSelection.model)
                      : [],
                    continuesRestartGoal,
                  ),
                );
              }
              // Not in startNativeTurn: a capacity retry would replay its captured, possibly stale title.
              if (nativeThreadId != null) {
                yield* applyThreadName(nativeThreadId, turnInput.appThread.title);
              }
              yield* startNativeTurn(
                turnInput,
                // A restart continuation sends its continue prompt; only a resume is empty.
                turnInput.resume !== true
                  ? yield* toCodexInput(turnInput, turnInput.modelSelection.model)
                  : [],
                continuesRestartGoal,
              );
            }).pipe(
              // Kept until the turn starts: Codex can report the turn it started on load until then.
              Effect.tap(() =>
                Effect.sync(() => {
                  if (nativeThreadId != null) restartLoads.delete(nativeThreadId);
                }),
              ),
              Effect.mapError((cause) =>
                isProviderAdapterTurnStartError(cause)
                  ? cause
                  : new ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause,
                    }),
              ),
            );
          },
          steerTurn: Effect.fn("CodexAdapter.steerTurn")(
            function* (turnInput) {
              yield* boundedSteer({
                instanceId: adapterOptions.instanceId,
                target: providerThreadTarget(turnInput.providerThread, turnInput.threadId),
                prepare: Effect.gen(function* () {
                  const threadId = yield* getNativeThreadId(turnInput.providerThread);
                  const latestTurnId = latestRunTurnId(turnInput.providerTurnId);
                  const held = heldGoalTurn(turnInput.providerThread, latestTurnId);
                  const heldTurnId =
                    held === undefined
                      ? latestTurnId
                      : ((yield* Deferred.await(held.hold.next))?.providerTurnId ?? latestTurnId);
                  let activeTurn = Array.from((yield* Ref.get(activeTurns)).values()).find(
                    (candidate) => candidate.providerTurnId === heldTurnId,
                  );
                  const startingRetry = capacityContinuations.get(threadId)?.context;
                  if (activeTurn === undefined && startingRetry?.providerTurnId === heldTurnId) {
                    activeTurn = startingRetry;
                  }
                  // The bounded-steer budget includes upstream's capacity continuation
                  // handoff; steering never dispatches another start.
                  let continuedFrom: ActiveCodexTurnContext | undefined;
                  while (activeTurn?.capacityRetryPending !== undefined) {
                    continuedFrom = activeTurn;
                    activeTurn = yield* Deferred.await(activeTurn.capacityRetryPending);
                  }
                  if (activeTurn === undefined || activeTurn.rejectedSuccessor) {
                    return yield* new GoalNotificationNotDelivered();
                  }
                  if (
                    turnInput.modelSelection !== undefined &&
                    !modelSelectionsEqual(turnInput.modelSelection, activeTurn.input.modelSelection)
                  )
                    return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                    });
                  // Codex loads skills only from turn/start; turn/steer ignores even a typed skill item.
                  // Declining runs the message as the next turn.
                  if (
                    turnInput.message.text.search(SKILL_MENTION_PATTERN) !== -1 &&
                    steerInvokesCodexSkill(
                      turnInput.message.text,
                      yield* readSkillNames(
                        activeTurn.input.runtimePolicy.cwd,
                        turnInput.message.text,
                      ),
                    )
                  ) {
                    return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                    });
                  }
                  const providerTurnId = activeTurn.providerTurnId;
                  const producer = currentProducer;
                  const codexInput = yield* toCodexInput(
                    turnInput,
                    activeTurn.input.modelSelection.model,
                  );
                  // Steer has no additionalContext field, so send changed notes as quoted input.
                  const sentContext = lateStarts.acceptedContext(threadId);
                  const unsentNotes = (turnInput.appContext ?? []).filter(
                    (entry) => sentContext?.[entry.key]?.value !== entry.text,
                  );
                  const steerInput = [
                    ...unsentNotes.map((entry) => ({
                      type: "text" as const,
                      text: `<external_${entry.key}>${entry.text}</external_${entry.key}>`,
                    })),
                    ...codexInput,
                  ];
                  // The continuation's pending handoff resolves while registerRootTurn
                  // is still adopting it, before it enters activeTurns.
                  const adopting =
                    continuedFrom !== undefined &&
                    capacityContinuations.get(threadId)?.context === continuedFrom;
                  const capturedTurn = activeTurn;
                  const currentTarget = () =>
                    producer.active &&
                    producer === currentProducer &&
                    capturedTurn.input.runId === turnInput.runId &&
                    capturedTurn.providerThread.id === turnInput.providerThread.id &&
                    capturedTurn.providerThread.providerInstanceId === adapterOptions.instanceId &&
                    capturedTurn.providerThread.providerSessionId === input.providerSessionId &&
                    capturedTurn.providerThread.nativeThreadRef?.nativeId === threadId &&
                    producer.bindings.get(threadId)?.id === capturedTurn.providerThread.id;
                  yield* requireRoutedCodexUsage(
                    producer.client,
                    capturedTurn.input.runtimePolicy,
                    codexProducerEnvironment(producer),
                  );
                  yield* turnInput.revalidateSteerAdmission ?? Effect.void;
                  if (
                    !currentTarget() ||
                    !(adopting || (yield* Ref.get(activeTurns)).has(activeTurn.nativeTurnId))
                  ) {
                    return yield* toProtocolError("Codex steer binding changed before dispatch.");
                  }
                  return {
                    binding: {
                      instanceId: adapterOptions.instanceId,
                      threadId: turnInput.threadId,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      runtimeGeneration: producer.generation,
                      nativeThreadId: threadId,
                      nativeTurnId: activeTurn.nativeTurnId,
                    },
                    producerScope: producer.scope,
                    send: Effect.suspend(() => {
                      if (!currentTarget())
                        return Effect.fail(
                          CodexErrors.CodexAppServerRequestError.invalidRequest(
                            "Codex steer target changed before dispatch.",
                          ),
                        );
                      const acceptContext =
                        unsentNotes.length === 0
                          ? undefined
                          : lateStarts.prepareContextUpdate(threadId, (current) => ({
                              ...current,
                              ...Object.fromEntries(
                                unsentNotes.map((entry) => [
                                  entry.key,
                                  { kind: "untrusted" as const, value: entry.text },
                                ]),
                              ),
                            }));
                      // Register before sending: Codex can record the steer before it answers the request.
                      const clientUserMessageId = turnInput.message.messageId;
                      const pendingSteers = (capturedTurn.pendingSteers ??= new Map());
                      const pendingSteer = {
                        type: "steer.updated",
                        driver: CODEX_PROVIDER,
                        threadId: turnInput.threadId,
                        runId: turnInput.runId,
                        messageId: turnInput.message.messageId,
                        status: "pending",
                      } satisfies CodexSteerUpdate;
                      pendingSteers.set(clientUserMessageId, {
                        update: pendingSteer,
                        message: turnInput.message,
                      });
                      return emitProviderEvent(pendingSteer, capturedTurn).pipe(
                        Effect.andThen(
                          producer.client
                            .request("turn/steer", {
                              clientUserMessageId,
                              expectedTurnId: capturedTurn.nativeTurnId,
                              input: steerInput,
                              threadId,
                            })
                            .pipe(
                              // Codex can record a steer and still refuse it. The record proves the agent has it.
                              Effect.catchIf(
                                (error) =>
                                  isNonApplyingRejection(error) &&
                                  !pendingSteers.has(clientUserMessageId),
                                () => Effect.succeed({ turnId: capturedTurn.nativeTurnId }),
                              ),
                              Effect.tap(({ turnId }) =>
                                Effect.sync(() => {
                                  if (turnId === capturedTurn.nativeTurnId && currentTarget())
                                    acceptContext?.();
                                }),
                              ),
                              // A steer Codex did not take is not waiting to be read; the caller handles the
                              // failure. One the orchestrator requeues is reported unread instead.
                              Effect.onError((cause) =>
                                Effect.gen(function* () {
                                  // Both stay registered, so a later record of the steer still wins.
                                  if (
                                    turnInput.onRefused !== undefined &&
                                    Option.exists(
                                      Cause.findErrorOption(cause),
                                      isNonApplyingRejection,
                                    )
                                  )
                                    return yield* turnInput.onRefused(clientUserMessageId);
                                  const unconfirmed = turnInput.onUnconfirmed;
                                  if (!pendingSteers.has(clientUserMessageId)) return;
                                  if (unconfirmed !== undefined && (yield* unconfirmed)) return;
                                  if (!pendingSteers.delete(clientUserMessageId)) return;
                                  const unread =
                                    turnInput.requeuedIfUnread === true ||
                                    unconfirmed !== undefined;
                                  yield* emitProviderEvent(
                                    { ...pendingSteer, status: unread ? "cancelled" : "completed" },
                                    capturedTurn,
                                  );
                                }),
                              ),
                            ),
                        ),
                      );
                    }),
                  };
                }),
              }).pipe(Effect.provideService(ControlAdmission.ControlAdmission, controlAdmission));
              if (turnInput.onNativeSteerOutcome !== undefined) return "provider_accepted" as const;
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerDeclinedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          applyThreadTitle: Effect.fn("CodexAdapter.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId != null) yield* applyThreadName(nativeThreadId, title);
          }),
          applyModelSelection: Effect.fn("CodexAdapter.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            const threadId = providerThread.nativeThreadRef?.nativeId;
            if (threadId != null) yield* applyServiceTier(threadId, modelSelection);
          }),
          applyLiveServiceTier: Effect.fn("CodexAdapter.applyLiveServiceTier")(function* (change) {
            const { providerThread, runId, attemptId, serviceTier, configurationRevision } = change;
            const identity = providerThread.runtimeIdentity;
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            const producer = currentProducer;
            if (identity === undefined || nativeId == null) return "stale" as const;
            const binding = runtimeBinding(providerThread, producer.generation);
            if (
              binding === undefined ||
              providerThread.providerSessionId !== input.providerSessionId ||
              identity.runtimeGeneration !== producer.generation
            )
              return "stale" as const;
            const admission = yield* assertControlAdmission(
              providerThreadTarget(providerThread),
            ).pipe(Effect.option);
            if (Option.isNone(admission)) return "stale" as const;
            const turn = yield* findActiveTurnByNativeThreadId(nativeId);
            if (
              turn === undefined ||
              turn.subagent !== null ||
              turn.input.runId !== runId ||
              turn.input.attemptId !== attemptId ||
              turn.providerThread.id !== providerThread.id ||
              turn.capacityRetryPending !== undefined
            )
              return "stale" as const;
            const stillCurrent = () =>
              ownsNativeBinding(producer, nativeId, providerThread.id) &&
              !producer.unloadedThreads.has(nativeId) &&
              !observedNativeTerminals.has(turn) &&
              !Ref.getUnsafe(interruptingNativeTurns).has(turn.nativeTurnId) &&
              (turn.queuedRootStop === undefined ||
                !Deferred.isDoneUnsafe(turn.queuedRootStop.authorized)) &&
              Ref.getUnsafe(activeTurns).get(turn.nativeTurnId) === turn;
            if (!stillCurrent()) return "stale" as const;
            const previous = liveTierResults.get(turn);
            if (previous?.result === "unconfirmed" || previous?.revision === configurationRevision)
              return previous.result;
            if (tierObservations.has(nativeId)) return "unconfirmed" as const;
            const reported = yield* Deferred.make<void>();
            const pending = {
              producer,
              tier: serviceTier,
              reported,
              observed: null as string | null,
            };
            let submitted = false;
            const result = yield* Effect.gen(function* () {
              const acknowledgement = yield* withRequestAdmission(
                producer.client.request("thread/settings/update", {
                  threadId: nativeId,
                  serviceTier,
                }),
                {
                  canEnqueue: stillCurrent,
                  onEnqueued: () => {
                    submitted = true;
                    tierObservations.set(nativeId, pending);
                    liveTierResults.set(turn, {
                      revision: configurationRevision,
                      result: "unconfirmed",
                    });
                  },
                },
              ).pipe(Effect.result);
              if (acknowledgement._tag === "Failure") {
                if (!submitted) return "stale" as const;
                const error = acknowledgement.failure;
                return error._tag === "CodexAppServerRequestError" &&
                  error.operation === "receive-response" &&
                  error.code === -32601
                  ? ("unsupported" as const)
                  : ("unconfirmed" as const);
              }
              yield* Deferred.await(reported);
              if (!stillCurrent() || pending.observed !== serviceTier)
                return "unconfirmed" as const;
              yield* emitProviderEvent(
                {
                  type: "runtime_identity.observed",
                  driver: CODEX_PROVIDER,
                  binding,
                  requested: identity.requested,
                  observed: {
                    ...producer.observability.withSettings(nativeId, identity.observed),
                    serviceTier: {
                      status: "observed",
                      value: serviceTier,
                      sourceEvent: "thread/settings/updated",
                    },
                  },
                },
                turn,
              ).pipe(Effect.provideService(CodexProducerContext, producer));
              return "confirmed" as const;
            }).pipe(
              Effect.timeoutOrElse({
                duration: "3 seconds",
                orElse: () =>
                  Effect.succeed(submitted ? ("unconfirmed" as const) : ("stale" as const)),
              }),
              Effect.ensuring(
                Effect.sync(() => {
                  if (tierObservations.get(nativeId) === pending) tierObservations.delete(nativeId);
                }),
              ),
            );
            if (result !== "stale")
              liveTierResults.set(turn, { revision: configurationRevision, result });
            return result;
          }),
          isThreadArchived: (providerThread) =>
            archivedThreads.has(providerThread.nativeThreadRef?.nativeId ?? ""),
          releaseOnNetworkChange: Effect.succeed(true),
          programReplaced: Effect.suspend(() => currentProducer.programReplaced),
          // Dropping this connection's subscription lets the shared app-server
          // shut the native thread (and its MCP servers) down once it is idle.
          unloadThread: Effect.fn("CodexAdapter.unloadThread")(
            function* (unloadInput) {
              const thread = unloadInput.providerThread;
              const nativeThreadId = yield* getNativeThreadId(thread);
              const producer = currentProducer;
              const generation = thread.runtimeIdentity?.runtimeGeneration;
              if (generation !== undefined && generation !== producer.generation) {
                if (unloadInput.awaitClosed === true)
                  return yield* toProtocolError(
                    "The captured Codex generation changed before handoff.",
                  );
                return;
              }
              const binding =
                generation === producer.generation &&
                producer.bindings.get(nativeThreadId)?.id === thread.id
                  ? runtimeBinding(thread, producer.generation)
                  : undefined;
              if (unloadInput.awaitClosed === true && binding === undefined)
                return yield* toProtocolError(
                  "Codex handoff cannot prove the current native binding.",
                );
              sessionApprovals.delete(nativeThreadId);
              const request = capacityByThread.get(nativeThreadId);
              if (request !== undefined) yield* cancelCapacityRequest(request, "closed");
              // Another writer can take an unloaded thread, so its goal is no longer T3's to pause.
              restartLoads.delete(nativeThreadId);
              // Archive also unloads, inline and without thread/closed; resumeNativeThread
              // unarchives it on the next turn.
              if (
                unloadInput.archive === true &&
                !archivedThreads.has(nativeThreadId) &&
                pinnedMcpServers.get(producer)?.has(nativeThreadId) !== true &&
                (yield* wasArchivedByCodex(producer.client.raw, nativeThreadId))
              ) {
                archivedThreads.add(nativeThreadId);
              }
              // A thread already archived here is not archived again; Codex refuses it.
              const unloaded = yield* unloadInput.archive === true
                ? archivedThreads.has(nativeThreadId)
                  ? Effect.succeed(true)
                  : threadRetirements.trackIdleArchive(
                      producer,
                      nativeThreadId,
                      producer.resolvedRuntime?.config.setupMode === "managed"
                        ? binding
                        : undefined,
                      producer.client.request("thread/archive", { threadId: nativeThreadId }).pipe(
                        // Codex answers an already archived thread with "no rollout found".
                        Effect.tapError((cause) =>
                          Effect.sync(() => {
                            if (
                              cause._tag === "CodexAppServerRequestError" &&
                              /\bno rollout found\b/i.test(cause.errorMessage)
                            )
                              archivedThreads.add(nativeThreadId);
                          }),
                        ),
                        Effect.tap(() => Effect.sync(() => archivedThreads.add(nativeThreadId))),
                      ),
                    )
                : threadRetirements.trackIdleUnsubscribe(
                    producer,
                    nativeThreadId,
                    binding,
                    producer.client
                      .request("thread/unsubscribe", { threadId: nativeThreadId })
                      .pipe(
                        Effect.tap(({ status }) => {
                          if (status !== "notLoaded" || unloadInput.awaitClosed !== true)
                            return Effect.void;
                          return threadRetirements.observeClosed(producer, nativeThreadId);
                        }),
                      ),
                  );
              if (
                unloadInput.awaitClosed === true &&
                binding !== undefined &&
                unloadInput.archive !== true
              ) {
                const closed = yield* threadRetirements
                  .confirmIdleClose(producer, binding)
                  .pipe(Effect.timeoutOption(STOP_REQUEST_BUDGET_MS));
                if (!Option.contains(closed, true))
                  return yield* toProtocolError(
                    "Codex did not confirm the captured thread closed.",
                  );
                pinnedMcpServers.get(producer)?.delete(nativeThreadId);
              }
              if (!unloaded) return;
              pinnedMcpServers.get(producer)?.delete(nativeThreadId);
              if (unloadInput.archive || unloadInput.awaitClosed) endMcpStartupLoad(nativeThreadId);
              producer.unloadedThreads.add(nativeThreadId);
              producer.observability.close(nativeThreadId);
              sourceHandoffs.forget(nativeThreadId);
              // No turn/completed arrives for an unloaded thread, so a Stop Codex never
              // confirmed would otherwise keep its turn open for the life of the session.
              yield* endOrphanTurn(nativeThreadId);
              const interrupting = yield* Ref.get(interruptingNativeTurns);
              const completedAt = yield* DateTime.now;
              for (const context of (yield* Ref.get(activeTurns)).values()) {
                if (
                  context.providerThread.id !== unloadInput.providerThread.id ||
                  !interrupting.has(context.nativeTurnId)
                )
                  continue;
                yield* finalizeCodexTurn({
                  context,
                  nativeTurnId: context.nativeTurnId,
                  status: "interrupted",
                  completedAt,
                });
              }
            },
            (effect, unloadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterProtocolError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CODEX_PROVIDER,
                        detail: `Failed to unload Codex thread for provider thread ${unloadInput.providerThread.id}`,
                        cause,
                      }),
                ),
              ),
          ),
          interruptTurn: Effect.fn("CodexAdapter.interruptTurn")(
            function* (requestedInput) {
              if (
                capacityScopeClosed ||
                requestedInput.providerThread.providerSessionId !== input.providerSessionId ||
                requestedInput.providerThread.providerInstanceId !== adapterOptions.instanceId
              )
                return yield* toProtocolError(
                  "Codex Stop does not match the current session and native binding.",
                );
              let capacityInterruptContext: ActiveCodexTurnContext | undefined;
              const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
              const retainedStop = requestedInput.retainStopAfterCallerTimeout === true;
              const producer = (yield* CodexProducerContext) ?? currentProducer;
              const capturedGeneration =
                requestedInput.providerThread.runtimeIdentity?.runtimeGeneration;
              if (capturedGeneration !== undefined && capturedGeneration !== producer.generation)
                return yield* toProtocolError("Codex Stop belongs to an earlier producer.");
              const matchesRetainedBinding = (context: ActiveCodexTurnContext) =>
                context.subagent === null &&
                context.providerThread.id === requestedInput.providerThread.id &&
                context.providerThread.nativeThreadRef?.nativeId === nativeThreadId &&
                context.providerThread.runtimeIdentity?.runtimeGeneration === producer.generation;
              const matchesRequestedTurn = (context: ActiveCodexTurnContext | undefined) =>
                context !== undefined &&
                context.providerTurnId === requestedInput.providerTurnId &&
                matchesRetainedBinding(context);
              const heldGoalContext = () => goalHolds.get(nativeThreadId ?? "")?.context;
              // Goal adoption registers the successor and publishes its lineage under this permit.
              const requestedTurn = retainedStop
                ? yield* turnTerminalizationPermit.withPermits(1)(
                    Effect.sync(() => {
                      const held = heldGoalContext();
                      return (
                        continuedRuns
                          .get(requestedInput.providerTurnId)
                          ?.find(matchesRequestedTurn) ??
                        Array.from(Ref.getUnsafe(activeTurns).values()).find(
                          matchesRequestedTurn,
                        ) ??
                        (matchesRequestedTurn(held) ? held : undefined)
                      );
                    }),
                  )
                : undefined;
              const matchesAttempt = (
                left: ProviderAdapter.ProviderAdapterTurnInput,
                right: ProviderAdapter.ProviderAdapterTurnInput,
              ) => left.runId === right.runId && left.attemptId === right.attemptId;
              const ownsRetainedTurn = (
                context: ActiveCodexTurnContext | undefined,
              ): context is ActiveCodexTurnContext =>
                context !== undefined &&
                matchesRetainedBinding(context) &&
                (context.providerTurnId === requestedInput.providerTurnId ||
                  (requestedTurn !== undefined &&
                    matchesAttempt(requestedTurn.input, context.input)));
              const ownsRetainedCapacity = (request: CapacityRequest) =>
                currentCapacityBinding(request) &&
                request.state.binding.runtimeGeneration === producer.generation &&
                request.input.providerThread.id === requestedInput.providerThread.id &&
                (ownsRetainedTurn(request.acknowledgedContext) ||
                  ownsRetainedTurn(request.continuationOf) ||
                  (requestedTurn !== undefined &&
                    matchesAttempt(requestedTurn.input, request.input)));
              const recovery = capacityByThread.get(nativeThreadId ?? "");
              const ownsRecovery =
                recovery !== undefined &&
                recovery.input.providerThread.id === requestedInput.providerThread.id &&
                (!retainedStop || ownsRetainedCapacity(recovery));
              // A retained Stop follows the captured attempt through native Goal turns,
              // including the interval after completion when there is only a Goal hold.
              const ownsGoalStop = retainedStop
                ? () => {
                    if (
                      nativeThreadId == null ||
                      !ownsNativeBinding(
                        producer,
                        nativeThreadId,
                        requestedInput.providerThread.id,
                      ) ||
                      producer.unloadedThreads.has(nativeThreadId)
                    )
                      return false;
                    const current = capacityByThread.get(nativeThreadId);
                    const activation = goalActivations.get(nativeThreadId);
                    const matchesActivation = (owner: ProviderAdapter.ProviderAdapterTurnInput) =>
                      activation === undefined || matchesAttempt(activation.input, owner);
                    if (current !== undefined)
                      return (
                        current.state.phase !== "terminal" &&
                        ownsRetainedCapacity(current) &&
                        matchesActivation(current.input)
                      );
                    const held = heldGoalContext();
                    return ownsRetainedTurn(held) && matchesActivation(held.input);
                  }
                : undefined;
              const stoppedRetry = ownsRecovery
                ? withdrawSleepingCapacityRetry(recovery)
                : undefined;
              const { turnInput, goalTurns, goalPauseIssue, settledGoalHold } =
                yield* resolveGoalStopTarget(requestedInput, ownsGoalStop);
              if (goalPauseIssue === "context_changed")
                return yield* toProtocolError(
                  "Codex Stop does not match the current session and native binding.",
                );
              if (goalPauseIssue !== undefined) {
                const warningContext =
                  Array.from((yield* Ref.get(activeTurns)).values()).find(
                    (context) => context.providerTurnId === turnInput.providerTurnId,
                  ) ??
                  stoppedRetry?.terminal.context ??
                  recovery?.continuationOf ??
                  Array.from((yield* Ref.get(settledTurns)).values()).find(
                    (context) => context.providerTurnId === turnInput.providerTurnId,
                  );
                yield* emitGoalPauseWarning(warningContext);
              }
              if (ownsRecovery) {
                const pendingStart = recovery.state.phase === "awaiting_start";
                capacityInterruptContext =
                  recovery.continuationOf ?? stoppedRetry?.terminal.context;
                yield* cancelCapacityRequest(recovery, "stop");
                if (stoppedRetry !== undefined)
                  yield* finalizeCodexTurn({
                    context: stoppedRetry.terminal.context,
                    nativeTurnId: stoppedRetry.terminal.nativeTurnId,
                    status: "interrupted",
                    completedAt: yield* DateTime.now,
                    evidenceKind: "local_failure",
                  });
                if (pendingStart && capacityInterruptContext === undefined) {
                  if (goalPauseIssue !== undefined)
                    return yield* toProtocolError(
                      "Codex could not confirm that its goal was paused; the goal may remain active.",
                    );
                  return;
                }
              }
              const capacityInterruptRoots =
                capacityInterruptContext === undefined
                  ? []
                  : (continuedRuns.get(capacityInterruptContext.providerTurnId) ?? [
                      capacityInterruptContext,
                    ]);
              const [activeTurnContexts, settledTurnContexts] =
                yield* turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    return [
                      Array.from((yield* Ref.get(activeTurns)).values()),
                      Array.from((yield* Ref.get(settledTurns)).values()),
                    ] as const;
                  }),
                );
              const activeTurn =
                activeTurnContexts.find(
                  (candidate) =>
                    candidate.providerTurnId === turnInput.providerTurnId &&
                    (!retainedStop || ownsRetainedTurn(candidate)),
                ) ??
                capacityInterruptContext ??
                (turnInput.requestRuntimeRestart === true
                  ? settledTurnContexts.find(
                      (candidate) => candidate.providerThread.id === turnInput.providerThread.id,
                    )
                  : undefined);
              // Finished root turns that still have subagents running, or commands those left behind.
              const outlivedRoots = new Set(
                requestedInput.requestRuntimeRestart === true
                  ? [...activeTurnContexts, ...settledTurnContexts]
                      .filter((context) =>
                        isSubagentOfProviderThread(context, requestedInput.providerThread.id),
                      )
                      .map((context) => approvalOwnerCodexTurn(context).owner)
                      .filter((owner) => !activeTurnContexts.includes(owner))
                  : [],
              );
              const outlivedItsRoot = (context: ActiveCodexTurnContext) =>
                isSubagentOfProviderThread(context, requestedInput.providerThread.id) &&
                outlivedRoots.has(approvalOwnerCodexTurn(context).owner);
              // These have no active root turn to confirm Stop for them.
              const outlivingSubagents = activeTurnContexts.filter(outlivedItsRoot);
              const lineageRoots = Array.from(
                new Set([
                  ...(activeTurn === undefined ? [] : [activeTurn]),
                  ...goalTurns,
                  ...capacityInterruptRoots,
                  ...outlivingSubagents,
                ]),
              );
              const inLineage = (context: ActiveCodexTurnContext) =>
                lineageRoots.some(
                  (root) => context === root || isDescendantCodexTurn(context, root),
                ) ||
                // Not the whole thread: late cleanup must spare subagents of turns started after Stop.
                outlivedItsRoot(context);
              const interruptTargetContexts = [
                ...(activeTurn === undefined ? [] : [activeTurn]),
                ...activeTurnContexts.filter(
                  (candidate) => candidate !== activeTurn && inLineage(candidate),
                ),
                ...settledTurnContexts.filter(
                  (candidate) =>
                    candidate !== activeTurn &&
                    ((turnInput.requestRuntimeRestart === true &&
                      candidate.providerThread.id === turnInput.providerThread.id) ||
                      inLineage(candidate)),
                ),
              ];
              if (interruptTargetContexts.length === 0) {
                if (goalPauseIssue !== undefined)
                  return yield* toProtocolError(
                    "Codex could not confirm that its goal was paused; the goal may remain active.",
                  );
                // Stop on a settled turn this process retains nothing for
                // (released, restarted, or every command already reported).
                if (turnInput.requestRuntimeRestart === true || settledGoalHold) return;
                return yield* toProtocolError(
                  `Provider turn ${turnInput.providerTurnId} is not active and cannot be interrupted.`,
                );
              }
              const interruptTargets: Array<{
                readonly context: ActiveCodexTurnContext;
                readonly completion: Deferred.Deferred<void, never>;
              }> = [];
              const trackedInterruptNativeTurnIds = new Set<string>();
              let joinedPendingStop = false;
              // Untraced: runs once per lineage turn inside the interruptTurn span.
              const trackInterruptTarget = Effect.fnUntraced(function* (
                context: ActiveCodexTurnContext,
              ) {
                const fresh = yield* Deferred.make<void>();
                // An earlier Stop may still wait on this turn; replacing its waiter would strand it.
                const completion = yield* Ref.modify(turnWaiters, (current) => {
                  const pending = current.get(context.nativeTurnId);
                  return pending === undefined
                    ? [fresh, new Map(current).set(context.nativeTurnId, fresh)]
                    : [pending, current];
                });
                joinedPendingStop ||= completion !== fresh;
                yield* Ref.update(interruptingNativeTurns, (current) =>
                  new Set(current).add(context.nativeTurnId),
                );
                const target = { context, completion };
                interruptTargets.push(target);
                trackedInterruptNativeTurnIds.add(context.nativeTurnId);
                return target;
              });
              // Transfer the only terminal to Stop under the permit. Native
              // completion acquires the permit itself, so deliver it outside.
              const captured = yield* turnTerminalizationPermit.withPermits(1)(
                Effect.gen(function* () {
                  const terminals: CodexSchema.V2TurnCompletedNotification[] = [];
                  for (const context of interruptTargetContexts) {
                    yield* trackInterruptTarget(context);
                    const stop = silenceStops.get(context);
                    if (stop?.terminal) {
                      terminals.push(stop.terminal);
                      delete stop.terminal;
                      silenceStops.delete(context);
                    }
                  }
                  return terminals;
                }),
              );
              for (const terminal of captured) yield* handleNativeCompletion(terminal);
              const runningCommands = yield* Ref.get(runningCommandItemsByTurn);
              for (const pending of (yield* Ref.get(pendingRuntimeRequests)).values()) {
                if (pending.type !== "approval" || pending.gatedItem === undefined) continue;
                const { context, itemId } = pending.gatedItem;
                if (!trackedInterruptNativeTurnIds.has(context.nativeTurnId)) continue;
                // Codex asks again for a command that already ran in the sandbox and failed.
                const command = runningCommands.get(context.nativeTurnId)?.get(itemId);
                if (command?.processId !== undefined || command?.aggregatedOutput) continue;
                (context.stoppedAwaitingApprovalItemIds ??= new Set()).add(itemId);
              }
              const registeredActiveTurns = yield* Ref.get(activeTurns);
              for (const target of interruptTargets) {
                if (registeredActiveTurns.get(target.context.nativeTurnId) !== target.context) {
                  yield* Deferred.succeed(target.completion, undefined);
                }
              }

              let rootInterruptAcknowledged =
                activeTurn === undefined || !registeredActiveTurns.has(activeTurn.nativeTurnId);
              const requestTrackedInterrupt = (context: ActiveCodexTurnContext, threadId: string) =>
                withRequestAdmission(
                  requestTurnInterrupt({ threadId, turnId: context.nativeTurnId }),
                  {
                    canEnqueue: () => true,
                    onEnqueued: () => {
                      // Stop bookkeeping starts before dispatch. Only a request enqueued
                      // before native completion can affect terminal attribution.
                      if (!observedNativeTerminals.has(context)) nativeStopsEnqueued.add(context);
                    },
                  },
                );
              const cleanupInterruptState = Effect.gen(function* () {
                yield* Ref.update(turnWaiters, (current) => {
                  const updated = new Map(current);
                  for (const target of interruptTargets) {
                    updated.delete(target.context.nativeTurnId);
                  }
                  return updated;
                });
                yield* Ref.update(interruptingNativeTurns, (current) => {
                  const updated = new Set(current);
                  for (const target of interruptTargets) {
                    updated.delete(target.context.nativeTurnId);
                  }
                  return updated;
                });
                yield* Ref.update(runningCommandItemsByTurn, (current) => {
                  const updated = new Map(current);
                  for (const target of interruptTargets) {
                    if (
                      settledTurnContexts.includes(target.context) ||
                      (target.context === activeTurn && !rootInterruptAcknowledged)
                    )
                      continue;
                    updated.delete(target.context.nativeTurnId);
                  }
                  return updated;
                });
              });

              const finalizeRemainingInterruptLineage = Effect.gen(function* () {
                while (true) {
                  const newlyDiscovered: Array<ActiveCodexTurnContext> = [];
                  const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
                    Effect.gen(function* () {
                      const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(
                        (context) =>
                          inLineage(context) &&
                          (context !== activeTurn || rootInterruptAcknowledged),
                      );
                      for (const context of lineage) {
                        if (trackedInterruptNativeTurnIds.has(context.nativeTurnId)) {
                          continue;
                        }
                        yield* trackInterruptTarget(context);
                        newlyDiscovered.push(context);
                      }
                      return lineage;
                    }),
                  );
                  if (activeLineage.length === 0) {
                    return;
                  }
                  if (newlyDiscovered.length > 0) {
                    const completed = yield* Effect.forEach(
                      newlyDiscovered,
                      (context) =>
                        Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                          requestTrackedInterrupt(context, threadId).pipe(
                            Effect.timeoutOption(STOP_REQUEST_BUDGET_MS),
                            Effect.tap((result) =>
                              Option.isNone(result)
                                ? Effect.logWarning(
                                    "orchestration-v2.codex-child-interrupt-timeout",
                                    {
                                      nativeTurnId: context.nativeTurnId,
                                    },
                                  )
                                : Effect.void,
                            ),
                            Effect.asVoid,
                          ),
                        ).pipe(
                          Effect.catch((cause) =>
                            Effect.logWarning(
                              "orchestration-v2.codex-remaining-lineage-interrupt-failed",
                              {
                                nativeTurnId: context.nativeTurnId,
                                providerSessionId: input.providerSessionId,
                                cause,
                              },
                            ),
                          ),
                        ),
                      { concurrency: 8, discard: true },
                    ).pipe(Effect.timeoutOption(STOP_CHILD_BUDGET_MS));
                    if (Option.isNone(completed)) {
                      yield* Effect.logWarning(
                        "orchestration-v2.codex-remaining-lineage-interrupt-timeout",
                        {
                          nativeTurnIds: newlyDiscovered.map((context) => context.nativeTurnId),
                          providerSessionId: input.providerSessionId,
                        },
                      );
                    }
                  }
                  const completedAt = yield* DateTime.now;
                  for (const context of activeLineage) {
                    yield* finalizeCodexTurn({
                      context,
                      nativeTurnId: context.nativeTurnId,
                      status: "interrupted",
                      completedAt,
                      evidenceKind: "local_failure",
                    });
                  }
                }
              });

              const interruptLateDescendants = Effect.gen(function* () {
                const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(
                      (context) =>
                        !lineageRoots.includes(context) &&
                        inLineage(context) &&
                        !trackedInterruptNativeTurnIds.has(context.nativeTurnId),
                    );
                    for (const context of lineage) {
                      yield* trackInterruptTarget(context);
                    }
                    return lineage;
                  }),
                );
                const completed = yield* Effect.forEach(
                  activeLineage,
                  (context) =>
                    Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                      requestTrackedInterrupt(context, threadId).pipe(
                        Effect.timeoutOption(STOP_REQUEST_BUDGET_MS),
                        Effect.tap((result) =>
                          Option.isNone(result)
                            ? Effect.logWarning("orchestration-v2.codex-child-interrupt-timeout", {
                                nativeTurnId: context.nativeTurnId,
                              })
                            : Effect.void,
                        ),
                        Effect.asVoid,
                      ),
                    ),
                  { concurrency: 8, discard: true },
                ).pipe(Effect.timeoutOption(STOP_CHILD_BUDGET_MS));
                if (Option.isNone(completed)) {
                  yield* Effect.logWarning(
                    "orchestration-v2.codex-late-descendant-interrupt-timeout",
                    {
                      nativeTurnIds: activeLineage.map((context) => context.nativeTurnId),
                      providerSessionId: input.providerSessionId,
                    },
                  );
                }
              });

              const containedTerminalKeys = new Set<string>();
              const attemptedTerminalKeys = new Set<string>();
              const collectTrackedTerminals = Effect.fn("CodexAdapter.collectTrackedTerminals")(
                function* (targets: typeof interruptTargets) {
                  const trackedTerminals = new Map<
                    string,
                    { readonly nativeThreadId: string; readonly processId: string }
                  >();
                  const runningItems = yield* Ref.get(runningCommandItemsByTurn);
                  for (const target of targets) {
                    const nativeThreadId = yield* getNativeThreadId(target.context.providerThread);
                    const items = runningItems.get(target.context.nativeTurnId);
                    for (const item of items?.values() ?? []) {
                      if (item.processId !== undefined) {
                        trackedTerminals.set(`${nativeThreadId}:${item.processId}`, {
                          nativeThreadId,
                          processId: item.processId,
                        });
                      }
                    }
                  }
                  return trackedTerminals;
                },
              );
              const terminateTrackedTerminals = Effect.fn("CodexAdapter.terminateTrackedTerminals")(
                function* (targets: typeof interruptTargets) {
                  const trackedTerminals = yield* collectTrackedTerminals(targets);
                  const pendingTerminals = Array.from(trackedTerminals.entries())
                    .filter(([key]) => !containedTerminalKeys.has(key))
                    .sort(
                      ([leftKey], [rightKey]) =>
                        Number(attemptedTerminalKeys.has(leftKey)) -
                        Number(attemptedTerminalKeys.has(rightKey)),
                    );
                  return yield* Effect.forEach(
                    pendingTerminals,
                    ([key, { nativeThreadId, processId }]) =>
                      Effect.gen(function* () {
                        attemptedTerminalKeys.add(key);
                        yield* terminateBackgroundTerminal(nativeThreadId, processId);
                        containedTerminalKeys.add(key);
                      }).pipe(
                        Effect.as({ success: true as const }),
                        Effect.catch((error) => Effect.succeed({ success: false as const, error })),
                      ),
                  );
                },
              );
              const settleInterruptedLineage = Effect.gen(function* () {
                yield* interruptLateDescendants;
                yield* finalizeRemainingInterruptLineage;

                const terminationResults = yield* terminateTrackedTerminals(interruptTargets);
                const failedTermination = terminationResults.find((result) => !result.success);
                if (failedTermination !== undefined && !failedTermination.success) {
                  return yield* failedTermination.error;
                }
                yield* turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    const completedAt = yield* DateTime.now;
                    for (const target of interruptTargets) {
                      const context = target.context;
                      if ((yield* Ref.get(settledTurns)).get(context.nativeTurnId) !== context)
                        continue;
                      yield* terminalizeRunningCommandItems(
                        context,
                        context.nativeTurnId,
                        "interrupted",
                        completedAt,
                      );
                      yield* terminalizeRunningDynamicTools(
                        context,
                        context.nativeTurnId,
                        "interrupted",
                        completedAt,
                        true,
                      );
                      yield* terminalizeMcpCaptures(context, context.nativeTurnId);
                      yield* Ref.update(runningCommandItemsByTurn, (current) => {
                        const updated = new Map(current);
                        updated.delete(context.nativeTurnId);
                        return updated;
                      });
                      yield* clearImageWork(context);
                      yield* releaseSettledTurnIfIdle(context.nativeTurnId);
                    }
                  }),
                );
              });
              const awaitsNativeStart = (context: ActiveCodexTurnContext) =>
                context.nativeStartReady !== undefined &&
                !Deferred.isDoneUnsafe(context.nativeStartReady);
              // Jones: a Stop keeps watching the queued turn it named after its caller gives up,
              // and interrupts that exact turn if Codex starts it. A Stop captured for another
              // attempt or runtime never outlives its caller.
              const ownsQueuedStop = (context: ActiveCodexTurnContext) =>
                awaitsNativeStart(context) &&
                matchesRetainedBinding(context) &&
                (requestedInput.committedQueuedStopAttemptId === undefined ||
                  requestedInput.committedQueuedStopAttemptId === context.input.attemptId) &&
                (capturedGeneration === undefined || capturedGeneration === producer.generation) &&
                (!retainedStop || ownsRetainedTurn(context));
              const watchesQueuedStart = (context: ActiveCodexTurnContext) =>
                awaitsNativeStart(context) &&
                context.queuedRootStop !== undefined &&
                Deferred.isDoneUnsafe(context.queuedRootStop.authorized);
              const retainQueuedStops = (contexts: ReadonlyArray<ActiveCodexTurnContext>) =>
                Effect.forEach(
                  contexts.filter(ownsQueuedStop),
                  (context) =>
                    Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                      retainRootStop(context, producer, threadId),
                    ),
                  { discard: true },
                );
              // Codex may still be working, so a root stays open and marked interrupting.
              // Whatever ends it later (Codex, Force stop) settles the rest of this Stop.
              const deferToActiveRoots = Effect.gen(function* () {
                const registered = yield* Ref.get(activeTurns);
                const roots = interruptTargets.filter(
                  ({ context }) =>
                    (lineageRoots.includes(context) || watchesQueuedStart(context)) &&
                    registered.get(context.nativeTurnId) === context,
                );
                if (roots.length === 0) return false;
                for (const { context } of roots) {
                  yield* Effect.logWarning("orchestration-v2.codex-interrupt-timeout", {
                    providerSessionId: input.providerSessionId,
                    providerThreadId: context.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeTurnId: context.nativeTurnId,
                  });
                }
                yield* Effect.forEach(roots, (target) => Deferred.await(target.completion), {
                  concurrency: "unbounded",
                  discard: true,
                }).pipe(
                  Effect.andThen(settleInterruptedLineage),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.void
                      : Effect.logWarning("orchestration-v2.codex-late-stop-settle-failed", {
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                  ),
                  Effect.ensuring(cleanupInterruptState),
                  Effect.forkIn(scope),
                );
                return true;
              });

              // Jones: an unanswered root request leaves the native outcome unknown, like a
              // caller deadline. The root stays open until Codex or Force stop ends it.
              let rootAcknowledgementUnknown = false;
              const unconfirmed = yield* Effect.gen(function* () {
                // A capacity retry that has not started has no native turn to interrupt.
                const pendingCapacityRetries = new Set<ActiveCodexTurnContext>();
                for (const target of interruptTargets) {
                  const context = target.context;
                  if (context.capacityRetryPending !== undefined) {
                    pendingCapacityRetries.add(context);
                    yield* finalizeCodexTurn({
                      context,
                      nativeTurnId: context.nativeTurnId,
                      status: "interrupted",
                      completedAt: yield* DateTime.now,
                    });
                  }
                }
                const interruptNativeContext = Effect.fn("CodexAdapter.interruptNativeContext")(
                  function* (context: ActiveCodexTurnContext) {
                    // Null start timestamps ACK queued turns; interruption must wait for turn/started.
                    // The caller bounds this wait; a retained Stop outlives it.
                    if (context.nativeStartReady !== undefined)
                      yield* Deferred.await(context.nativeStartReady);
                    if ((yield* Ref.get(activeTurns)).get(context.nativeTurnId) !== context) return;
                    const nativeThreadId = yield* getNativeThreadId(context.providerThread);
                    const stop = context.queuedRootStop;
                    yield* stop === undefined
                      ? requestTrackedInterrupt(context, nativeThreadId)
                      : sendQueuedRootStop(context, stop, nativeThreadId);
                  },
                );
                let childInterruptFailure:
                  | CodexErrors.CodexAppServerError
                  | ProviderAdapter.ProviderAdapterProtocolError
                  | CodexInterruptAcknowledgementTimeout
                  | undefined;
                // Jones: a wedged child must not prevent the root Stop request. Interrupt the
                // native fleet in bounded batches before the root; every step ends inside the
                // session manager's interrupt timeout (stopBudgets.ts).
                const stopStartedAt = yield* Clock.currentTimeMillis;
                yield* retainQueuedStops(
                  interruptTargets
                    .map(({ context }) => context)
                    .filter((context) => context !== activeTurn),
                );
                const childFleet = yield* Effect.forEach(
                  interruptTargets.filter(
                    (target) =>
                      target.context !== activeTurn && !pendingCapacityRetries.has(target.context),
                  ),
                  (target) =>
                    interruptNativeContext(target.context).pipe(
                      Effect.timeoutOption(STOP_REQUEST_BUDGET_MS),
                      Effect.tap((result) =>
                        Option.isNone(result)
                          ? Effect.logWarning("orchestration-v2.codex-child-interrupt-timeout", {
                              nativeTurnId: target.context.nativeTurnId,
                            })
                          : Effect.void,
                      ),
                      Effect.catch((cause) =>
                        Effect.sync(() => {
                          childInterruptFailure ??= cause;
                        }),
                      ),
                    ),
                  { concurrency: 8, discard: true },
                ).pipe(Effect.timeoutOption(STOP_CHILD_BUDGET_MS));
                if (Option.isNone(childFleet))
                  yield* Effect.logWarning("orchestration-v2.codex-child-fleet-interrupt-timeout", {
                    providerSessionId: input.providerSessionId,
                  });
                if (
                  activeTurn !== undefined &&
                  !pendingCapacityRetries.has(activeTurn) &&
                  (yield* Ref.get(activeTurns)).get(activeTurn.nativeTurnId) === activeTurn
                ) {
                  const nativeThreadId = yield* getNativeThreadId(activeTurn.providerThread);
                  const committedQueuedStop =
                    activeTurn.nativeStartReady !== undefined &&
                    requestedInput.committedQueuedStopAttemptId === activeTurn.input.attemptId &&
                    matchesRequestedTurn(activeTurn) &&
                    (capturedGeneration === undefined ||
                      capturedGeneration === producer.generation);
                  // A late acknowledgement can name the predecessor of the active Goal turn.
                  const retainRootRequest =
                    committedQueuedStop || (retainedStop && ownsRetainedTurn(activeTurn));
                  if (retainRootRequest || ownsQueuedStop(activeTurn))
                    yield* retainRootStop(activeTurn, producer, nativeThreadId);
                  if (activeTurn.nativeStartReady !== undefined) {
                    const startWaitMs = rootStartWaitMs(
                      (yield* Clock.currentTimeMillis) - stopStartedAt,
                    );
                    const ready = yield* Deferred.await(activeTurn.nativeStartReady).pipe(
                      Effect.timeoutOption(startWaitMs),
                    );
                    if (Option.isNone(ready)) {
                      const stop = activeTurn.queuedRootStop;
                      if (
                        stop !== undefined &&
                        Deferred.isDoneUnsafe(stop.authorized) &&
                        (yield* deferToActiveRoots)
                      )
                        return true;
                      return yield* toProtocolError(
                        `Codex did not start the queued turn within ${Math.ceil(startWaitMs / 1000)} seconds; Stop could not be delivered.`,
                      );
                    }
                  }
                  if ((yield* Ref.get(activeTurns)).get(activeTurn.nativeTurnId) === activeTurn) {
                    // Another Stop may have retained the request while this caller waited.
                    const stop = activeTurn.queuedRootStop;
                    // Leave an already-ended root to its in-progress terminal settlement.
                    const terminalObserved = observedNativeTerminals.has(activeTurn);
                    if (!terminalObserved && stop === undefined && retainRootRequest)
                      return yield* toProtocolError(
                        "Codex Stop no longer matches its native turn binding.",
                      );
                    yield* (
                      terminalObserved
                        ? Effect.void
                        : stop === undefined
                          ? requestTrackedInterrupt(activeTurn, nativeThreadId)
                          : sendQueuedRootStop(activeTurn, stop, nativeThreadId)
                    ).pipe(
                      Effect.timeoutOrElse({
                        duration: STOP_REQUEST_BUDGET_MS,
                        orElse: () =>
                          Effect.suspend(() => {
                            rootAcknowledgementUnknown = true;
                            return Effect.fail(
                              new CodexInterruptAcknowledgementTimeout({
                                nativeThreadId,
                                nativeTurnId: activeTurn.nativeTurnId,
                              }),
                            );
                          }),
                      }),
                      Effect.tapError((cause) => {
                        if (cause._tag === "CodexInterruptAcknowledgementTimeout")
                          rootAcknowledgementUnknown = true;
                        return emitInterruptWarning(
                          activeTurn,
                          "codex_stop_acknowledgement_unknown",
                          "Turn may still be running",
                          cause.message,
                        );
                      }),
                    );
                    rootInterruptAcknowledged =
                      !terminalObserved && (stop === undefined || stop.delivery === "acknowledged");
                    rootAcknowledgementUnknown ||= !rootInterruptAcknowledged;
                  }
                }
                if (childInterruptFailure !== undefined) return yield* childInterruptFailure;
                const [, completed] = yield* Effect.all(
                  [
                    terminateTrackedTerminals(interruptTargets),
                    Effect.forEach(
                      interruptTargets,
                      (target) => Deferred.await(target.completion),
                      { concurrency: "unbounded", discard: true },
                    ).pipe(Effect.timeoutOption(CODEX_STOP_CONFIRM_TIMEOUT_MS)),
                  ],
                  { concurrency: "unbounded" },
                );
                if (Option.isSome(completed) || !(yield* deferToActiveRoots)) {
                  yield* settleInterruptedLineage;
                  return false;
                }
                return true;
              }).pipe(
                Effect.onExit((exit) => {
                  if (Exit.isSuccess(exit)) return exit.value ? Effect.void : cleanupInterruptState;
                  const abandon = finalizeRemainingInterruptLineage.pipe(
                    Effect.ensuring(cleanupInterruptState),
                  );
                  // A caller can leave before its queued root was retained.
                  return retainQueuedStops(interruptTargets.map(({ context }) => context)).pipe(
                    Effect.ignore,
                    Effect.andThen(
                      Effect.suspend(() =>
                        // Neither a caller's deadline, a failed retry of a pending Stop, an
                        // unanswered root request, a queued start, nor outliving subagents confirms that the turn ended.
                        Cause.hasInterruptsOnly(exit.cause) ||
                        joinedPendingStop ||
                        rootAcknowledgementUnknown ||
                        outlivingSubagents.length > 0 ||
                        interruptTargets.some(({ context }) => watchesQueuedStart(context))
                          ? Effect.flatMap(deferToActiveRoots, (deferred) =>
                              deferred ? Effect.void : abandon,
                            )
                          : abandon,
                      ),
                    ),
                  );
                }),
              );
              if (unconfirmed) {
                return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  timeoutMs: CODEX_STOP_CONFIRM_TIMEOUT_MS,
                });
              }
              if (goalPauseIssue !== undefined)
                return yield* toProtocolError(
                  "Codex could not confirm that its goal was paused; the goal may remain active.",
                );
            },
            (effect, requestedInput) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
                  return nativeThreadId == null || requestedInput.retainStopAfterCallerTimeout
                    ? undefined
                    : holdGoalStop(nativeThreadId);
                }),
                () => effect,
                (releaseStop) =>
                  releaseStop === undefined ? Effect.void : Effect.sync(releaseStop),
              ).pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterInterruptTimeoutError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: requestedInput.providerThread.id,
                        providerTurnId: requestedInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          respondToRuntimeRequest: Effect.fn("CodexAdapter.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                String(requestInput.requestId),
              );
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CODEX_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: toProtocolError(
                    `No pending Codex runtime request ${requestInput.requestId}.`,
                  ),
                });
              }
              if (pending.type === "user_input") {
                if (requestInput.answers === undefined) {
                  return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: CODEX_PROVIDER,
                    requestId: requestInput.requestId,
                    cause: toProtocolError(
                      `Codex user input request ${requestInput.requestId} requires answers.`,
                    ),
                  });
                }
                yield* Deferred.succeed(pending.answers, requestInput.answers);
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CODEX_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: toProtocolError(
                    `Codex ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  ),
                });
              }
              yield* Deferred.succeed(pending.decision, requestInput.decision);
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CODEX_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          uploadFeedback: Effect.fn("CodexAdapter.uploadFeedback")(
            function* (feedbackInput) {
              const threadId = yield* getNativeThreadId(feedbackInput.providerThread);
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(
                  client.request("feedback/upload", {
                    classification: "bug",
                    includeLogs: true,
                    ...(feedbackInput.reason ? { reason: feedbackInput.reason } : {}),
                    threadId,
                  }),
                ),
              );
              return { feedbackId: response.threadId };
            },
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: "Failed to upload Codex thread feedback.",
                  payload: cause,
                }),
            ),
          ),
          controlGoal: (controlInput) =>
            Effect.suspend(() => {
              const producer = currentProducer;
              const nativeId = controlInput.providerThread.nativeThreadRef?.nativeId ?? "";
              return controlCodexGoal(controlInput, {
                client,
                current: NativeProvider.revalidateNativeProviderGuard(nativeCreationGuard, {
                  threadId: controlInput.providerThread.appThreadId,
                  runtimeGeneration: producer.generation,
                }).pipe(
                  Effect.andThen(
                    Effect.sync(
                      () =>
                        !capacityScopeClosed &&
                        !hasUnknownNativeStart() &&
                        producer.active &&
                        currentProducer === producer &&
                        controlInput.providerThread.runtimeIdentity?.runtimeGeneration ===
                          producer.generation &&
                        producer.bindings.get(nativeId)?.appThreadId ===
                          controlInput.providerThread.appThreadId &&
                        controlInput.providerThread.providerSessionId === input.providerSessionId &&
                        controlInput.providerThread.providerInstanceId ===
                          adapterOptions.instanceId &&
                        producer.bindings.get(nativeId)?.id === controlInput.providerThread.id,
                    ),
                  ),
                  Effect.orElseSucceed(() => false),
                ),
                beforeMutation: (action) =>
                  Effect.sync(() => {
                    if (action === "pause" || action === "clear") {
                      goalsPausedForWake.delete(nativeId);
                      const activation = goalActivations.get(nativeId);
                      if (activation !== undefined) activation.stopped = true;
                    }
                  }),
                observe: (goal) =>
                  turnTerminalizationPermit.withPermits(1)(
                    Effect.gen(function* () {
                      goalsByNativeThread.set(nativeId, goal);
                      yield* emitGoalUpdate(nativeId);
                      if (goal?.status !== "active") yield* releaseGoalHold(nativeId);
                    }),
                  ),
              });
            }),
          readGoalState: Effect.fn("CodexAdapter.readGoalState")(function* (providerThread) {
            if (
              providerThread.providerSessionId !== input.providerSessionId ||
              providerThread.providerInstanceId !== adapterOptions.instanceId
            )
              return unknownProviderGoal("instance_mismatch");
            if (capacityScopeClosed) return unknownProviderGoal("session_stopped");
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (providerThread.nativeThreadRef?.driver !== CODEX_PROVIDER || !nativeThreadId)
              return unknownProviderGoal("native_cursor_missing");
            return yield* readCodexGoalState(
              client,
              Effect.sync(() => ({
                nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? null,
                stopped: capacityScopeClosed,
              })),
            );
          }),
          mcpApps,
          mcpSignIn: {
            // Codex reconnects every loaded thread's servers from their config, the thread-level
            // gateway entries included.
            reconnect: Effect.fn("CodexAdapter.mcpSignIn.reconnect")(function* ({ server }) {
              yield* ensureInitialized.pipe(
                Effect.andThen(client.request("config/mcpServer/reload", undefined)),
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    }),
                ),
              );
            }),
            start: Effect.fn("CodexAdapter.mcpSignIn.start")(
              function* ({ providerThread, server }) {
                const producer = (yield* CodexProducerContext) ?? currentProducer;
                const threadId = yield* getNativeThreadId(providerThread);
                // A notice can outlive its problem, as when another client signed the server in.
                const status = yield* ensureInitialized.pipe(
                  Effect.andThen(
                    withLoadedThread(
                      providerThread,
                      threadId,
                      client.request("mcpServerStatus/list", {
                        serverName: server,
                        threadId,
                        detail: "toolsAndAuthOnly",
                      }),
                    ),
                  ),
                  Effect.orElseSucceed(() => ({ data: [] })),
                );
                if (status.data.some((entry) => entry.runtimeStatus === "connected")) {
                  return { authorizationUrl: null };
                }
                // With the thread, Codex reconnects the server there once the sign-in succeeds.
                const { authorizationUrl } = yield* ensureInitialized.pipe(
                  Effect.andThen(
                    withLoadedThread(
                      providerThread,
                      threadId,
                      client.request("mcpServer/oauth/login", { name: server, threadId }),
                    ),
                  ),
                );
                const params = yield* Effect.try({
                  try: () => new URL(authorizationUrl).searchParams,
                  catch: () =>
                    new ProviderMcpSignInError({
                      server,
                      detail: `Codex returned a sign-in page for ${server} that T3 Code can't open.`,
                    }),
                });
                const redirectUri = params.get("redirect_uri");
                const state = params.get("state");
                if (redirectUri !== null && state !== null) {
                  if (!producer.active || producer !== currentProducer)
                    return yield* new CodexAppServerRetiredError();
                  mcpSignIns.set(server, {
                    producer,
                    redirectUri,
                    state,
                    succeeded: yield* Deferred.make<boolean>(),
                  });
                }
                return { authorizationUrl };
              },
              Effect.mapError((cause) =>
                isProviderMcpSignInError(cause)
                  ? cause
                  : new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CODEX_PROVIDER,
                      detail: "Failed to start a Codex MCP sign-in.",
                      payload: cause,
                    }),
              ),
            ),
            complete: Effect.fn("CodexAdapter.mcpSignIn.complete")(function* ({
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const signIn = mcpSignIns.get(server);
              if (
                signIn === undefined ||
                signIn.producer !== currentProducer ||
                !signIn.producer.active
              )
                return yield* fail(`Start the sign-in to ${server} again.`);
              // A browser on this machine may already have opened Codex's callback page.
              let delivered = true;
              if (!(yield* Deferred.isDone(signIn.succeeded))) {
                const callback = yield* Effect.try({
                  try: () => oauthCallbackUrl(callbackUrl, signIn.redirectUri, signIn.state),
                  catch: () =>
                    fail(
                      "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
                    ),
                });
                if (!LOOPBACK_HOSTNAMES.has(callback.hostname)) {
                  return yield* fail(
                    `Codex takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
                  );
                }
                // Codex listens on the machine it runs on, which may not be the browser's. Its
                // listener closes once a browser reached it, so a refused request can still win.
                delivered = yield* HttpClient.get(callback).pipe(
                  Effect.provide(FetchHttpClient.layer),
                  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
                  Effect.timeout("10 seconds"),
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              }
              const succeeded = yield* Deferred.await(signIn.succeeded).pipe(
                Effect.timeoutOrElse({
                  duration: delivered ? "30 seconds" : "2 seconds",
                  orElse: () =>
                    Effect.fail(
                      fail(
                        delivered
                          ? `Codex didn't finish the sign-in to ${server}. Start again.`
                          : `Codex didn't take the sign-in to ${server}. Start again.`,
                      ),
                    ),
                }),
              );
              // A newer start may have replaced this sign-in while it finished.
              if (mcpSignIns.get(server) === signIn) mcpSignIns.delete(server);
              if (!succeeded) {
                return yield* fail(`${server} didn't accept the sign-in. Start again.`);
              }
            }),
          },
          readThreadSnapshot: Effect.fn("CodexAdapter.readThreadSnapshot")(
            function* (threadInput) {
              const threadId = yield* getNativeThreadId(threadInput.providerThread);
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(client.request("thread/read", { threadId, includeTurns: true })),
              );
              return {
                providerThread: {
                  ...threadInput.providerThread,
                  nativeThreadRef: {
                    driver: CODEX_PROVIDER,
                    nativeId: response.thread.id,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
                  updatedAt: codexTimestamp(response.thread.updatedAt),
                },
                messages: [],
                runtimeRequests: [],
                providerPayload: response.thread,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("CodexAdapter.rollbackThread")(
            function* (threadInput) {
              const threadId = yield* getNativeThreadId(threadInput.providerThread);
              const rollbackTurns = yield* resolveCodexRollbackTurns(threadInput);
              const numTurns = rollbackTurns.length;
              const nativeConversationHeadRef =
                threadInput.target.type === "provider_turn"
                  ? threadInput.target.providerTurn.nativeTurnRef
                  : null;
              if (numTurns === 0) {
                return {
                  providerThread: {
                    ...threadInput.providerThread,
                    nativeConversationHeadRef,
                    status: "idle" as const,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }
              const keptNativeTurnId = nativeConversationHeadRef?.nativeId ?? null;
              const nativeTurnIds = rollbackTurns.flatMap(
                (turn) => turn.nativeTurnRef?.nativeId ?? [],
              );
              if (keptNativeTurnId === null && nativeTurnIds.length === 0) {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: threadInput.providerThread.id,
                  cause: `Cannot roll back Codex thread ${threadId}: no recorded native turn IDs are available for the turns being removed.`,
                });
              }
              // Subagents can outlive the parent turn that spawned them; reverting only the
              // parent would leave them running commands against the restored workspace.
              // Loop so subagents that register while interrupts are in flight are stopped too.
              const stoppedSubagentTurns = new Set<ActiveCodexTurnContext>();
              const markedInterruptingNativeTurns = new Set<string>();
              yield* Effect.gen(function* () {
                while (true) {
                  const runningSubagentTurns = Array.from(
                    (yield* Ref.get(activeTurns)).values(),
                  ).filter(
                    (context) =>
                      !stoppedSubagentTurns.has(context) &&
                      isSubagentOfProviderThread(context, threadInput.providerThread.id),
                  );
                  if (runningSubagentTurns.length === 0) return;
                  // A child that completes before its interrupt lands must not wake the parent.
                  yield* Ref.update(interruptingNativeTurns, (current) => {
                    const updated = new Set(current);
                    for (const context of runningSubagentTurns) {
                      if (updated.has(context.nativeTurnId)) continue;
                      updated.add(context.nativeTurnId);
                      markedInterruptingNativeTurns.add(context.nativeTurnId);
                    }
                    return updated;
                  });
                  const interrupted = yield* Effect.forEach(
                    runningSubagentTurns,
                    (context) =>
                      Effect.flatMap(
                        getNativeThreadId(context.providerThread),
                        (subagentThreadId) =>
                          requestTurnInterrupt({
                            threadId: subagentThreadId,
                            turnId: context.nativeTurnId,
                          }),
                      ).pipe(
                        // Codex rejects the interrupt when the turn ended on its own meanwhile.
                        Effect.catch((cause) =>
                          Ref.get(activeTurns).pipe(
                            Effect.flatMap((turns) =>
                              turns.get(context.nativeTurnId) === context
                                ? Effect.fail(cause)
                                : Effect.void,
                            ),
                          ),
                        ),
                      ),
                    { concurrency: "unbounded", discard: true },
                  ).pipe(Effect.timeoutOption("10 seconds"));
                  if (Option.isNone(interrupted)) {
                    return yield* toProtocolError(
                      "Codex did not confirm stopping the thread's running subagents within 10 seconds; rollback was not applied.",
                    );
                  }
                  // Codex leaves a turn's unified exec commands running after turn/interrupt.
                  const runningItems = yield* Ref.get(runningCommandItemsByTurn);
                  for (const context of runningSubagentTurns) {
                    const subagentThreadId = yield* getNativeThreadId(context.providerThread);
                    for (const item of runningItems.get(context.nativeTurnId)?.values() ?? []) {
                      if (item.processId === undefined) continue;
                      yield* terminateBackgroundTerminal(subagentThreadId, item.processId);
                    }
                  }
                  const completedAt = yield* DateTime.now;
                  for (const context of runningSubagentTurns) {
                    stoppedSubagentTurns.add(context);
                    yield* finalizeCodexTurn({
                      context,
                      nativeTurnId: context.nativeTurnId,
                      status: "interrupted",
                      completedAt,
                    });
                  }
                }
              }).pipe(
                Effect.ensuring(
                  Effect.all([
                    Ref.update(interruptingNativeTurns, (current) => {
                      const updated = new Set(current);
                      for (const nativeTurnId of markedInterruptingNativeTurns) {
                        updated.delete(nativeTurnId);
                      }
                      return updated;
                    }),
                    // finalizeCodexTurn keeps these while the turn is marked interrupting.
                    Ref.update(runningCommandItemsByTurn, (current) => {
                      const updated = new Map(current);
                      for (const context of stoppedSubagentTurns) {
                        if (markedInterruptingNativeTurns.has(context.nativeTurnId)) {
                          updated.delete(context.nativeTurnId);
                        }
                      }
                      return updated;
                    }),
                  ]),
                ),
              );
              const { historyMode, loaded, cwd } = yield* ensureInitialized.pipe(
                Effect.andThen(readCodexThreadHistoryMetadata(client.raw, threadId)),
              );
              if (historyMode !== "paginated") {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: threadInput.providerThread.id,
                  cause: `Cannot roll back Codex thread ${threadId}: the thread uses legacy history, which Codex 0.156 cannot revert.`,
                });
              }
              const issuer = currentProducer;
              const existingBinding = issuer.bindings.get(threadId);
              if (
                existingBinding !== undefined &&
                (existingBinding.id !== threadInput.providerThread.id ||
                  existingBinding.appThreadId !== threadInput.providerThread.appThreadId)
              )
                return yield* toProtocolError(
                  "The rollback target belongs to another native binding.",
                );
              if (existingBinding === undefined) {
                if (threadInput.providerThread.appThreadId === null)
                  return yield* toProtocolError(
                    "Codex rollback needs an owning application thread.",
                  );
                yield* admitThread(issuer, threadInput.providerThread.appThreadId);
              }
              let observed = unobservedRuntimeIdentity();
              // thread/revert requires the thread loaded in this app-server; resume after restart or idle release.
              // Like withLoadedThread, resume with the thread's saved model and cwd, not the session's.
              if (!loaded) {
                if (existingBinding !== undefined)
                  yield* admitThread(
                    currentProducer,
                    threadInput.providerThread.appThreadId ?? input.threadId,
                  );
                const mcpServerNames = yield* readMcpServerNames(cwd);
                const asyncCompaction = yield* backgroundCompactionEnabled;
                const mcpSession = yield* readThreadMcpSession(
                  threadInput.providerThread.appThreadId,
                  cwd,
                  mcpServerNames,
                );
                const resumed = yield* resumeNativeThread(threadId, mcpServerNames, mcpSession, {
                  excludeTurns: true,
                  ...codexThreadRuntimeParams({
                    backgroundCompaction: asyncCompaction,
                    lateBackgroundCompaction: supportsCompactionThreshold,
                    mcpToolRefresh: supportsMcpToolRefresh,
                    threadId: threadInput.providerThread.appThreadId,
                    mcpSession,
                    mcpServerNames,
                  }),
                });
                if (resumed.thread.id !== threadId) {
                  return yield* new ProviderRuntimeBindingError({
                    driver: CODEX_PROVIDER,
                    detail:
                      "Codex rollback resumed another native conversation; its effect is unconfirmed.",
                  });
                }
                observed = codexObservedRuntimeIdentity("thread/resume", resumed);
              }
              if (existingBinding === undefined || !loaded) {
                yield* bindRuntimeThread(
                  issuer,
                  threadInput.providerThread,
                  input.modelSelection,
                  observed,
                );
              }
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(
                  keptNativeTurnId === null
                    ? revertCodexThreadFromKnownTurns(client, threadId, nativeTurnIds)
                    : revertCodexThreadAfterTurn(client, threadId, keptNativeTurnId, numTurns),
                ),
              );
              turnTokenUsageByThread.delete(threadId);
              return {
                providerThread: {
                  ...(currentProducer.bindings.get(threadId) ?? threadInput.providerThread),
                  nativeThreadRef: {
                    driver: CODEX_PROVIDER,
                    nativeId: response.thread.id,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef,
                  status: "idle" as const,
                  updatedAt: codexTimestamp(response.thread.updatedAt),
                },
                messages: [],
                runtimeRequests: [],
                providerPayload: response.thread,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: Effect.fn("CodexAdapter.forkThread")(
            function* (threadInput) {
              const threadId = yield* getNativeThreadId(threadInput.sourceProviderThread);
              if (hasUnknownNativeStart() || capacityScopeClosed)
                return yield* toProtocolError("Cannot fork an unconfirmed Codex runtime.");
              const issuer = (yield* CodexProducerContext) ?? currentProducer;
              const source = threadInput.sourceProviderThread;
              const sourceBinding = issuer.bindings.get(threadId);
              const target = threadInput.targetProviderThread;
              const selection = threadInput.modelSelection ?? input.modelSelection;
              if (
                target !== undefined &&
                (target.id === source.id ||
                  target.appThreadId !== threadInput.targetThreadId ||
                  target.driver !== CODEX_PROVIDER ||
                  target.providerInstanceId !== adapterOptions.instanceId ||
                  target.providerSessionId !== input.providerSessionId ||
                  target.nativeThreadRef !== null ||
                  (threadInput.ownerNodeId !== undefined &&
                    threadInput.ownerNodeId !== target.ownerNodeId) ||
                  pendingPublications.has(threadInput.targetThreadId) ||
                  [...pendingForkBindings.values()].some(
                    (pending) => pending.targetThreadId === threadInput.targetThreadId,
                  ) ||
                  [...issuer.bindings.values()].some((bound) => bound.id === target.id))
              )
                return yield* toProtocolError("Codex fork needs its original unbound destination.");
              if (
                source.driver !== CODEX_PROVIDER ||
                source.providerInstanceId !== adapterOptions.instanceId ||
                source.nativeThreadRef?.driver !== CODEX_PROVIDER ||
                source.nativeThreadRef.strength !== "strong" ||
                threadId.trim().length === 0 ||
                threadInput.targetThreadId.trim().length === 0 ||
                threadInput.targetThreadId === source.appThreadId ||
                selection.instanceId !== adapterOptions.instanceId ||
                (sourceBinding !== undefined && sourceBinding.id !== source.id)
              )
                return yield* toProtocolError("Codex fork source, target or selection changed.");
              yield* assertControlAdmission(providerThreadTarget(source));
              yield* assertControlAdmission(
                admissionTarget(threadInput.targetThreadId, null, issuer),
              );
              const boundary = yield* resolveCodexForkBoundary(threadInput);
              yield* admitThread(issuer, threadInput.targetThreadId);
              yield* ensureInitialized;
              const revalidate = (yield* CurrentRevalidation) ?? Effect.void;
              yield* revalidate;
              const mcpServerNames = yield* readMcpServerNames(threadInput.runtimePolicy?.cwd);
              const mcpSession = yield* readThreadMcpSession(
                threadInput.targetThreadId,
                threadInput.runtimePolicy?.cwd,
                mcpServerNames,
              );
              const loadId = String(++loadSequence);
              const forkBackgroundCompaction = yield* backgroundCompactionEnabled;
              yield* readRoutedCodexAccount(
                issuer.client,
                threadInput.runtimePolicy,
                codexProducerEnvironment(issuer),
                false,
                routingStore,
              );
              yield* requestAdmission("thread/fork", { threadId }, issuer);
              yield* assertControlAdmission(
                admissionTarget(threadInput.targetThreadId, null, issuer),
              );
              if (
                issuer !== currentProducer ||
                !issuer.active ||
                (sourceBinding !== undefined && issuer.bindings.get(threadId) !== sourceBinding)
              )
                return yield* toProtocolError("Codex fork issuer changed before dispatch.");
              yield* revalidate;
              const fork = startup.observe(
                issuer,
                issuer.client.request("thread/fork", {
                  threadId,
                  excludeTurns: true,
                  ...(boundary.lastTurnId === undefined ? {} : { lastTurnId: boundary.lastTurnId }),
                  ...withListenerOwner(
                    codexThreadRuntimeParams({
                      backgroundCompaction: forkBackgroundCompaction,
                      lateBackgroundCompaction: supportsCompactionThreshold,
                      mcpToolRefresh: supportsMcpToolRefresh,
                      threadId: threadInput.targetThreadId,
                      mcpSession,
                      mcpServerNames,
                      includeServiceTier: adapterOptions.resolveRuntime === undefined,
                      ...(threadInput.modelSelection === undefined
                        ? {}
                        : {
                            modelSelection: threadInput.modelSelection,
                            reasoningEffort: codexReasoningEffort(
                              adapterOptions.models === undefined
                                ? []
                                : yield* adapterOptions.models,
                              threadInput.modelSelection,
                            ),
                          }),
                      ...(threadInput.runtimePolicy === undefined
                        ? {}
                        : { runtimePolicy: threadInput.runtimePolicy }),
                    }),
                    loadId,
                  ),
                }),
                "binding",
                "thread/fork",
              );
              // Codex refuses to fork a session archived elsewhere until it is unarchived;
              // only a non-applying rejection is retried, like resumeNativeThread.
              const response = yield* fork.pipe(
                Effect.catchTags({
                  CodexAppServerRequestError: (cause) =>
                    isNonApplyingStartupRejection(cause, "thread/fork") &&
                    /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)
                      ? startup
                          .observe(
                            issuer,
                            issuer.client.raw.request("thread/unarchive", { threadId }),
                            "reply",
                            "thread/unarchive",
                          )
                          .pipe(
                            Effect.tap(() => Effect.sync(() => archivedThreads.delete(threadId))),
                            Effect.tap(() => threadRetirements.observeUnarchived(issuer, threadId)),
                            Effect.andThen(fork),
                          )
                      : Effect.fail(cause),
                }),
              );
              nativeStartUnknown = true;
              if (
                response.thread.id.trim().length === 0 ||
                response.thread.id === threadId ||
                issuer.bindings.has(response.thread.id) ||
                pendingForkBindings.has(response.thread.id) ||
                (response.thread.forkedFromId != null && response.thread.forkedFromId !== threadId)
              )
                return yield* toProtocolError("Codex fork returned an unconfirmed target.");
              pinMcpServers(
                issuer,
                response.thread.id,
                mcpServerNames,
                forkBackgroundCompaction,
                mcpSession,
                loadId,
              );
              let forkedThread = response.thread;
              if (boundary.rollbackTurnCount > 0) {
                // Only raw requests outlive this caller, on the captured issuer.
                // Their replies cannot finish the fork's pending-binding handoff.
                const forkClient: Pick<CodexRuntimeProducer["client"], "request" | "raw"> = {
                  request: (method, params) =>
                    requestAdmission(method, params).pipe(
                      Effect.andThen(
                        startup.retainRequest(issuer, issuer.client.request(method, params)),
                      ),
                    ),
                  raw: {
                    ...issuer.client.raw,
                    request: (method, params) =>
                      requestAdmission(method, params).pipe(
                        Effect.andThen(
                          startup.retainRequest(issuer, issuer.client.raw.request(method, params)),
                        ),
                      ),
                  },
                };
                const { historyMode } = yield* readCodexThreadHistoryMetadata(
                  forkClient.raw,
                  response.thread.id,
                );
                if (historyMode !== "paginated") {
                  return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: CODEX_PROVIDER,
                    providerThreadId: threadInput.sourceProviderThread.id,
                    cause: `Cannot fork Codex thread ${threadId} at provider turn ${threadInput.providerTurnId}: the source turn has no native Codex turn reference, and the forked thread uses legacy history which Codex 0.156 cannot revert.`,
                  });
                }
                forkedThread = (yield* revertCodexThread(
                  forkClient,
                  response.thread.id,
                  boundary.rollbackTurnCount,
                )).thread;
              }
              const currentRuntime =
                adapterOptions.resolveRuntime === undefined
                  ? undefined
                  : yield* adapterOptions.resolveRuntime.pipe(
                      Effect.scoped,
                      Effect.timeout("30 seconds"),
                    );
              if (
                issuer !== currentProducer ||
                !issuer.active ||
                (sourceBinding !== undefined && issuer.bindings.get(threadId) !== sourceBinding) ||
                currentRuntime?.revision !== issuer.resolvedRuntime?.revision ||
                forkedThread.id.trim().length === 0 ||
                forkedThread.id === threadId ||
                forkedThread.id !== response.thread.id ||
                issuer.bindings.has(forkedThread.id) ||
                pendingForkBindings.has(forkedThread.id) ||
                (response.thread.forkedFromId != null && response.thread.forkedFromId !== threadId)
              ) {
                nativeStartUnknown = true;
                return yield* toProtocolError(
                  "Codex fork has an unconfirmed issuer or native ID; the fork effect must not be replayed.",
                );
              }
              const forked = providerThreadFromCodexThread({
                appThreadId: threadInput.targetThreadId,
                idAllocator,
                ownerNodeId: threadInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                thread: forkedThread,
                forkedFrom: {
                  providerThreadId: threadInput.sourceProviderThread.id,
                  ...(threadInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: threadInput.providerTurnId }),
                },
              });
              const observed = codexObservedRuntimeIdentity("thread/fork", response);
              const retainFork = () => {
                pendingForkBindings.set(forkedThread.id, {
                  producer: issuer,
                  targetThreadId: threadInput.targetThreadId,
                  durableTargetId: target?.id,
                  selection,
                  observed,
                });
                nativeStartUnknown = false;
                return forked;
              };
              if (target === undefined) return yield* startup.completeWith(retainFork);
              // First-prompt admission reads the durable target. Publish while the
              // original fork still holds its startup permit and load authority.
              retainFork();
              return yield* bindRuntimeThread(
                issuer,
                {
                  ...target,
                  nativeThreadRef: forked.nativeThreadRef,
                  forkedFrom: forked.forkedFrom,
                  status: forked.status,
                  updatedAt: forked.updatedAt,
                },
                selection,
                observed,
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };
        const prepareProducer = Effect.fn("CodexAdapter.prepareProducer")(function* (
          turnInput: ProviderAdapterTurnInput,
        ) {
          if (hasUnknownNativeStart() || capacityScopeClosed)
            return yield* toProtocolError(
              "Codex has an unconfirmed native effect; another prompt is not safe.",
            );
          const nativeId = yield* getNativeThreadId(turnInput.providerThread);
          if (
            lateStarts.blocksStart({
              runtimeGeneration: currentProducer.generation,
              nativeThreadId: nativeId,
            })
          )
            return yield* toProtocolError(
              "Codex reported work after rejecting a start on this native thread.",
            );
          yield* recoverPublication(turnInput.threadId, nativeId);
          const pending = pendingForkBindings.get(nativeId);
          if (pending !== undefined) {
            if (
              pending.targetThreadId !== turnInput.threadId ||
              pending.targetThreadId !== turnInput.providerThread.appThreadId ||
              turnInput.providerThread.driver !== CODEX_PROVIDER ||
              turnInput.providerThread.nativeThreadRef?.driver !== CODEX_PROVIDER ||
              turnInput.providerThread.providerInstanceId !== adapterOptions.instanceId ||
              turnInput.providerThread.providerSessionId !== input.providerSessionId
            )
              return yield* toProtocolError(
                "This native fork belongs to another application thread.",
              );
            if (!modelSelectionsEqual(pending.selection, turnInput.modelSelection))
              return yield* toProtocolError(
                "The native fork's selection changed before its first turn.",
              );
            if (pending.producer !== currentProducer || !pending.producer.active) {
              pendingForkBindings.delete(nativeId);
              return yield* toProtocolError(
                "The native fork's issuer was replaced before its first turn.",
              );
            }
            const currentRuntime =
              adapterOptions.resolveRuntime === undefined
                ? undefined
                : yield* adapterOptions.resolveRuntime.pipe(
                    Effect.scoped,
                    Effect.timeout("30 seconds"),
                  );
            if (currentRuntime?.revision !== pending.producer.resolvedRuntime?.revision) {
              pendingForkBindings.delete(nativeId);
              return yield* toProtocolError(
                "The native fork's runtime revision changed before its first turn.",
              );
            }
            if (pending.durableTargetId === undefined) {
              yield* bindRuntimeThread(
                pending.producer,
                turnInput.providerThread,
                pending.selection,
                pending.observed,
              );
            } else if (
              turnInput.providerThread.id !== pending.durableTargetId ||
              pending.producer.bindings.get(nativeId)?.id !== pending.durableTargetId ||
              pending.producer.unloadedThreads.has(nativeId)
            ) {
              return yield* toProtocolError("The published Codex fork lost its original binding.");
            }
            pendingForkBindings.delete(nativeId);
          }
          if (adapterOptions.resolveRuntime !== undefined) {
            const revision = yield* adapterOptions.resolveRuntime.pipe(
              Effect.scoped,
              Effect.timeout("30 seconds"),
            );
            if (revision.revision !== currentProducer.resolvedRuntime?.revision) {
              if (startup.isUncertain(currentProducer))
                return yield* new ProviderRuntimeBindingError({
                  driver: CODEX_PROVIDER,
                  detail:
                    "Codex startup is unconfirmed; replacing its runtime producer is not safe.",
                });
              if (pending !== undefined)
                return yield* toProtocolError(
                  "The native fork's runtime revision changed before its first prompt.",
                );
              if (
                lateStarts.blocksStart({
                  runtimeGeneration: currentProducer.generation,
                  nativeThreadId: nativeId,
                }) ||
                (pendingRootPublications.get(currentProducer)?.size ?? 0) > 0 ||
                (yield* Ref.get(activeTurns)).size > 0 ||
                (yield* Ref.get(pendingRootTurns)).size > 0 ||
                capacityByThread.size > 0 ||
                (yield* runtime.hasPendingBackgroundWork!)
              )
                return yield* toProtocolError(
                  "Codex runtime rotation is blocked by active or background work in the shared process.",
                );
              const previous = currentProducer;
              previous.active = false;
              previous.eventProducer.retire();
              yield* previous.retirement.close;
              yield* input.runtimeLifecycle?.abandon(previous.generation) ?? Effect.void;
              const opened = yield* openProducer(turnInput.threadId, turnInput.runtimePolicy).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    nativeStartUnknown = true;
                  }),
                ),
                Effect.exit,
              );
              if (opened._tag === "Failure") {
                nativeStartUnknown = true;
                return yield* Effect.failCause(opened.cause);
              }
              currentProducer = opened.value;
              appThreadByNativeThread.clear();
              startingMcpServers.clear();
              resumingThreads.clear();
              pendingMcpStartup.clear();
              mcpSignIns.clear();
              yield* Ref.set(initialized, false);
              for (const install of registrations) yield* install(currentProducer);
              yield* reportStartupPhase();
            }
          }
          const bound = currentProducer.bindings.get(nativeId);
          if (
            bound === undefined ||
            bound.id !== turnInput.providerThread.id ||
            currentProducer.unloadedThreads.has(nativeId)
          ) {
            const resumed = yield* runtime
              .resumeThread({
                providerThread: turnInput.providerThread,
                threadId: turnInput.threadId,
                modelSelection: turnInput.modelSelection,
                runtimePolicy: turnInput.runtimePolicy,
              })
              .pipe(Effect.exit);
            if (resumed._tag === "Failure") return yield* Effect.failCause(resumed.cause);
          } else {
            const next = identityForRequest(
              requestedRuntimeIdentity(turnInput.modelSelection, CODEX_PROVIDER),
              bound.runtimeIdentity,
            );
            if (
              next.requested.model !== bound.runtimeIdentity?.requested.model ||
              next.requested.serviceTier !== bound.runtimeIdentity.requested.serviceTier
            ) {
              // Selection publication has the same retained local receipt as native open.
              // A failed publication cannot be repaired by repeating the native effect.
              yield* bindRuntimeThread(
                currentProducer,
                { ...bound, runtimeIdentity: next },
                turnInput.modelSelection,
                unobservedRuntimeIdentity(),
              );
            }
          }
        });
        const watchTermination = Effect.fn("CodexAdapter.watchTermination")(function* (
          producer: CodexRuntimeProducer,
        ) {
          // One captured producer owns terminal publication. A transport failure
          // must not end subscribers before that producer's final root evidence.
          yield* producer.client.awaitTermination.pipe(
            Effect.catch((cause) =>
              producer !== currentProducer
                ? Effect.void
                : Deferred.succeed(producer.termination, cause).pipe(
                    Effect.andThen(Deferred.await(producer.terminalDrain)),
                  ),
            ),
            Effect.forkIn(scope),
          );
          yield* Deferred.await(producer.termination).pipe(
            Effect.flatMap((error) =>
              Effect.gen(function* () {
                if (!producer.active || producer !== currentProducer) return;
                producer.active = false;
                yield* Effect.gen(function* () {
                  const completedAt = yield* DateTime.now;
                  const failureMessage =
                    error._tag === "CodexAppServerProcessExitedError" ||
                    error._tag === "CodexAppServerUnresponsiveError"
                      ? error.message
                      : `Codex App Server transport terminated (${error._tag}).`;
                  const failure = {
                    status: "failed" as const,
                    completedAt,
                    failureMessage,
                    failureCode:
                      error._tag === "CodexAppServerUnresponsiveError"
                        ? "codexAppServerUnresponsive"
                        : "codexProcessExited",
                    evidenceKind: "local_failure" as const,
                  };
                  const requests = [...capacityByThread.values()].filter(
                    (request) => request.state.binding.runtimeGeneration === producer.generation,
                  );
                  for (const request of requests) {
                    // A dead producer ends its scheduled capacity retries and never replays a start.
                    withdrawSleepingCapacityRetry(request);
                    if (request.continuationOf !== undefined)
                      reduceCapacity(request, { type: "cancel", reason: "closed" });
                    if (request.pendingStartCancelled !== undefined)
                      yield* Deferred.succeed(request.pendingStartCancelled, undefined);
                  }
                  // Keep terminal evidence on the dead producer until its descendants settle.
                  // Ordinary notifications and new starts are already fenced by active=false.
                  for (const context of (yield* Ref.get(activeTurns)).values()) {
                    yield* finalizeCodexTurn({
                      context,
                      nativeTurnId: context.nativeTurnId,
                      ...failure,
                    });
                  }
                  for (const subagent of (yield* Ref.get(subagentThreads)).values()) {
                    if (isOrchestrationV2WorkActive(subagent.task.status))
                      yield* emitSubagentTaskUpdate({ subagent, status: "failed", completedAt });
                  }
                  yield* turnTerminalizationPermit.withPermits(1)(
                    Effect.gen(function* () {
                      for (const request of requests) {
                        // A continuation that never started still owes its failed turn a terminal.
                        const continued = request.continuationOf;
                        if (continued !== undefined && !request.terminalEmitted) {
                          request.terminalEmitted = true;
                          const nativeThreadId = request.state.binding.nativeThreadId;
                          if (capacityContinuations.get(nativeThreadId)?.context === continued)
                            capacityContinuations.delete(nativeThreadId);
                          if (continued.capacityRetryPending !== undefined)
                            yield* Deferred.succeed(continued.capacityRetryPending, undefined);
                          yield* emitOrDeferRootTerminal({
                            context: continued,
                            nativeTurnId: continued.nativeTurnId,
                            ...failure,
                          });
                        }
                        releaseCapacityRequest(request);
                      }
                      for (const [nativeThreadId, hold] of goalHolds) {
                        goalHolds.delete(nativeThreadId);
                        yield* emitProviderEvent({
                          type: "provider_turn.updated",
                          driver: CODEX_PROVIDER,
                          threadId: hold.context.projectionThreadId,
                          providerTurn: { ...hold.completedTurn, status: "failed", completedAt },
                          evidenceKind: "local_failure",
                        });
                        yield* emitOrDeferRootTerminal({
                          context: hold.context,
                          nativeTurnId: hold.context.nativeTurnId,
                          ...failure,
                        });
                        yield* Deferred.succeed(hold.next, undefined);
                      }
                      yield* flushReadyRootTerminals();
                    }),
                  );
                  yield* drainRootPublications(producer);
                  yield* Deferred.succeed(producer.terminalDrain, undefined);
                  producer.eventProducer.drain();
                  yield* producer.retirement.close.pipe(
                    Effect.catch((retirementError) =>
                      Effect.logWarning(
                        "orchestration-v2.codex-terminated-producer-retirement-unconfirmed",
                        { generation: producer.generation, retirementError },
                      ),
                    ),
                  );
                }).pipe(
                  // Even failed local terminal publication must release the original subscriber
                  // handshake and preserve the original transport failure.
                  Effect.ensuring(Deferred.succeed(producer.terminalDrain, undefined)),
                  Effect.ensuring(Effect.sync(() => producer.eventProducer.drain())),
                  Effect.ensuring(
                    Queue.fail(
                      events,
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: CODEX_PROVIDER,
                        providerSessionId: input.providerSessionId,
                        cause: error,
                      }),
                    ),
                  ),
                );
              }).pipe(
                Effect.provideService(CodexProducerContext, producer),
                Effect.provideService(CodexTerminatingProducer, producer),
              ),
            ),
            Effect.forkIn(scope),
            Effect.asVoid,
          );
        });
        registrations.push(watchTermination);
        yield* watchTermination(currentProducer);
        const withProducer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.suspend(() =>
            effect.pipe(Effect.provideService(CodexProducerContext, currentProducer)),
          );
        const withControlAdmission = <A, E, R>(
          target: ControlAdmission.ControlAdmissionTarget,
          effect: Effect.Effect<A, E, R>,
        ) => assertControlAdmission(target).pipe(Effect.andThen(effect));
        const withMutationPermit = <A, E, R>(
          target: ControlAdmission.ControlAdmissionTarget,
          effect: Effect.Effect<A, E, R>,
        ) =>
          withControlAdmission(
            target,
            lifecyclePermit.withPermits(1)(withControlAdmission(target, effect)),
          );
        const withStartupPermit = <A, E, R>(
          operation: "ensure" | "resume" | "start" | "fork",
          target: ControlAdmission.ControlAdmissionTarget,
          effect: Effect.Effect<A, E, R>,
        ) =>
          startup
            .run(operation, lifecyclePermit.withPermits(1)(startup.withinPermit(effect)), target)
            .pipe(Effect.provideService(CodexAdmissionTargetContext, target));
        const assertThreadNotRetiring = (providerThread: OrchestrationV2ProviderThread) =>
          Effect.suspend(() =>
            threadRetirements.owns(currentProducer, providerThread.nativeThreadRef?.nativeId ?? "")
              ? toProtocolError(
                  "This Codex conversation is committed to writer transfer; this producer cannot rejoin it.",
                )
              : Effect.void,
          );
        const fenceExclusiveStop = (producer: CodexRuntimeProducer) => {
          producer.active = false;
          producer.eventProducer.drain();
          // Only the captured physical exit may close the session queue. Buffered events
          // retain their origin through the final stopped update and the pump's drain.
          exclusiveStop = {
            generation: producer.generation,
            publish: Effect.gen(function* () {
              if (currentProducer !== producer) return;
              const stopped: ProviderAdapterEvent = {
                type: "provider_session.updated",
                driver: CODEX_PROVIDER,
                providerSession: { ...session, status: "stopped", updatedAt: yield* DateTime.now },
              };
              ProviderEventOrigin.stampProviderEvent(stopped, {
                producer: producer.eventProducer.origin,
              });
              yield* Queue.offer(events, stopped);
              yield* Queue.end(events);
              yield* Deferred.succeed(producer.terminalDrain, undefined);
            }),
          };
        };
        const canRetireExclusiveProducer = Effect.fn("CodexAdapter.canRetireExclusiveProducer")(
          function* (
            producer: CodexRuntimeProducer,
            providerThread: OrchestrationV2ProviderThread,
          ) {
            const nativeId = providerThread.nativeThreadRef?.nativeId ?? "";
            if (
              !producer.active ||
              producer !== currentProducer ||
              producer.processExit === undefined ||
              producer.bindings.size !== 1 ||
              producer.bindings.get(nativeId)?.id !== providerThread.id ||
              hasUnknownNativeStart() ||
              startup.isUncertain(producer) ||
              (pendingRootPublications.get(producer)?.size ?? 0) > 0 ||
              capacityScopeClosed ||
              (yield* Ref.get(activeTurns)).size > 0 ||
              (yield* Ref.get(pendingRootTurns)).size > 0 ||
              (yield* Ref.get(pendingSubagentTurns)).size > 0 ||
              (yield* Ref.get(pendingRuntimeRequests)).size > 0 ||
              (yield* Ref.get(interruptingNativeTurns)).size > 0 ||
              pendingForkBindings.size > 0 ||
              capacityByThread.size > 0 ||
              goalHolds.size > 0 ||
              goalActivations.size > 0 ||
              goalStops.keys().some(hasGoalStop) ||
              providerThread.goal?.status === "active" ||
              [...goalsByNativeThread.values()].some((goal) => goal?.status === "active") ||
              [...continuityByThread.values()].some((entry) => entry.recovery.held) ||
              [...(yield* Ref.get(subagentThreads)).values()].some((agent) =>
                isOrchestrationV2WorkActive(agent.task.status),
              ) ||
              (yield* runtime.hasPendingBackgroundWork!)
            )
              return false;
            fenceExclusiveStop(producer);
            return true;
          },
        );
        const capturedRuntimeStops = new Map<
          string,
          Map<ProviderThreadId, ProviderAdapter.CapturedRuntimeStop>
        >();
        const guardedRuntime: ManagedHandoffRuntime & WriterRetirementRuntime = {
          ...runtime,
          get providerSession() {
            return runtime.providerSession;
          },
          [AuthorManagedHandoff]: sourceHandoffs.author,
          [RetainManagedHandoffSource]: sourceHandoffs.retains,
          [CanCaptureWriterRetirement]: (binding) => {
            const producer = currentProducer;
            const bound = producer.bindings.get(binding.nativeThreadId);
            const captured =
              bound === undefined ? undefined : runtimeBinding(bound, producer.generation);
            return (
              producer.active &&
              captured !== undefined &&
              providerRuntimeBindingsEqual(binding, captured) &&
              threadRetirements.canCaptureWriterRetirement(
                producer,
                binding,
                !producer.unloadedThreads.has(binding.nativeThreadId),
              )
            );
          },
          resumeTurn: (value) => guardedRuntime.startTurn(ProviderAdapter.resumeTurnInput(value)),
          supportsRestartSteerReceipts: () => supportsRestartSteerReceipts,
          reconcileBindingPublication: Effect.fn("CodexAdapter.reconcileBindingPublication")(
            function* (value) {
              return yield* lifecyclePermit.withPermits(1)(
                Effect.gen(function* () {
                  const pending = pendingPublications.get(value.threadId);
                  if (pending === undefined) return null;
                  const assertCandidate = Effect.suspend(() =>
                    pending.providerThreadId !== value.providerThreadId ||
                    (value.nativeThreadId !== null &&
                      pending.nativeThreadId !== value.nativeThreadId) ||
                    pending.producer !== currentProducer ||
                    !pending.producer.active ||
                    pending.runtimeGeneration !== pending.producer.generation ||
                    pending.providerSessionId !== input.providerSessionId
                      ? toProtocolError(
                          "The retained Codex publication belongs to another captured target or generation.",
                        )
                      : Effect.void,
                  );
                  yield* assertCandidate;
                  yield* value.revalidate;
                  yield* assertCandidate;
                  if (pendingPublications.get(value.threadId) !== pending)
                    return yield* toProtocolError(
                      "The retained Codex publication changed before local reconciliation.",
                    );
                  const bound = yield* pending.complete;
                  yield* value.revalidate;
                  yield* assertCandidate;
                  return bound;
                }),
              );
            },
          ),
          retireThreadForTransfer: Effect.fn("CodexAdapter.retireThreadForTransfer")(
            function* (value) {
              const request = yield* lifecyclePermit.withPermits(1)(
                Effect.gen(function* () {
                  const generation = value.providerThread.runtimeIdentity?.runtimeGeneration;
                  const producer = generation === undefined ? undefined : producers.get(generation);
                  const capturedNativeThreadId = value.providerThread.nativeThreadRef?.nativeId;
                  const bound =
                    typeof capturedNativeThreadId !== "string"
                      ? undefined
                      : producer?.bindings.get(capturedNativeThreadId);
                  const binding =
                    bound === undefined || producer === undefined
                      ? undefined
                      : runtimeBinding(bound, producer.generation);
                  if (
                    producer === undefined ||
                    bound === undefined ||
                    binding === undefined ||
                    bound.id !== value.providerThread.id ||
                    bound.appThreadId !== value.providerThread.appThreadId ||
                    value.providerThread.driver !== CODEX_PROVIDER ||
                    value.providerThread.nativeThreadRef?.driver !== CODEX_PROVIDER ||
                    value.providerThread.providerSessionId !== input.providerSessionId ||
                    value.providerThread.providerInstanceId !== adapterOptions.instanceId
                  )
                    return yield* toProtocolError(
                      "Cannot retire an unconfirmed captured Codex conversation binding.",
                    );
                  const pending = yield* threadRetirements.begin({
                    producer,
                    binding,
                    processExit: producer.processExit,
                    dispatch: Effect.gen(function* () {
                      const exclusive =
                        value.allowProducerRetirement &&
                        producer.processExit !== undefined &&
                        (yield* codexProducerOwnershipIsExclusive({
                          nativeThreadId: binding.nativeThreadId,
                          request: (method, params) => producer.client.raw.request(method, params),
                        }));
                      if (
                        exclusive &&
                        (yield* lifecyclePermit.withPermits(1)(
                          canRetireExclusiveProducer(producer, bound),
                        ))
                      ) {
                        yield* producer.retirement.close.pipe(
                          Effect.ignore,
                          Effect.forkDetach({ startImmediately: true }),
                        );
                        return "producer" as const;
                      } else if (producer.active) {
                        sessionApprovals.delete(binding.nativeThreadId);
                        yield* producer.client
                          .request("thread/unsubscribe", { threadId: binding.nativeThreadId })
                          .pipe(Effect.ignore, Effect.forkDetach({ startImmediately: true }));
                      }
                      return "thread" as const;
                    }),
                  });
                  if (pending === undefined)
                    return yield* toProtocolError("The captured Codex transfer binding changed.");
                  return pending;
                }),
              );
              return yield* request.wait;
            },
          ),
          captureRuntimeStop: Effect.fn("CodexAdapter.captureRuntimeStop")(
            // oxlint-disable-next-line eslint/require-yield -- legacy Jones generator keeps the Effect.gen shape
            function* (providerThread) {
              const generation = providerThread.runtimeIdentity?.runtimeGeneration;
              const producer = generation === undefined ? undefined : producers.get(generation);
              const nativeId = providerThread.nativeThreadRef?.nativeId;
              const binding =
                producer === undefined
                  ? undefined
                  : runtimeBinding(providerThread, producer.generation);
              const revision = providerThread.runtimeIdentity?.evidenceRevision;
              if (producer === undefined || binding === undefined || revision === undefined)
                return null;
              const generationStops = capturedRuntimeStops.get(binding.runtimeGeneration);
              const retained = generationStops?.get(binding.providerThreadId);
              if (retained !== undefined)
                return retained.evidenceRevision === revision &&
                  (Object.keys(binding) as Array<keyof typeof binding>).every(
                    (part) => retained.binding[part] === binding[part],
                  )
                  ? retained
                  : null;
              const bound =
                typeof nativeId !== "string" ? undefined : producer.bindings.get(nativeId);
              // Shared physical processes cannot be closed on behalf of only one native thread.
              if (
                !producer.active ||
                producer !== currentProducer ||
                startup.isUncertain(producer) ||
                producer.processExit === undefined ||
                producer.bindings.size !== 1 ||
                bound?.id !== providerThread.id ||
                bound.appThreadId !== binding.threadId ||
                bound.providerInstanceId !== binding.providerInstanceId ||
                bound.providerSessionId !== binding.providerSessionId ||
                bound.driver !== binding.driver ||
                bound.runtimeIdentity?.evidenceRevision !== revision
              )
                return null;
              let started = false;
              const isCurrent = Effect.sync(
                () =>
                  currentProducer === producer &&
                  producer.active &&
                  !startup.isUncertain(producer) &&
                  producer.bindings.size === 1 &&
                  producer.bindings.get(binding.nativeThreadId)?.id === providerThread.id,
              );
              const awaitRetired = Effect.gen(function* () {
                if (!started)
                  return yield* toProtocolError("The captured Codex stop has not started.");
                yield* producer.retirement.close;
                yield* producer.processExit!;
                yield* handoffCompaction.retire({
                  runtimeGeneration: producer.generation,
                  nativeThreadId: binding.nativeThreadId,
                });
                return { binding, evidence: "producer_exited" as const };
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeBindingError({
                      driver: CODEX_PROVIDER,
                      detail: "The captured Codex process exit could not be verified.",
                      cause,
                    }),
                ),
              );
              const captured: ProviderAdapter.CapturedRuntimeStop = {
                binding,
                evidenceRevision: revision,
                isCurrent,
                retirement: { binding, started: Effect.sync(() => started), awaitRetired },
                stop: lifecyclePermit
                  .withPermits(1)(
                    Effect.uninterruptible(
                      Effect.gen(function* () {
                        if (started) return;
                        if (!(yield* isCurrent))
                          return yield* toProtocolError(
                            "Captured Codex runtime was replaced before stop.",
                          );
                        yield* turnTerminalizationPermit
                          .withPermits(1)(releaseGoalHold(binding.nativeThreadId))
                          .pipe(Effect.provideService(CodexProducerContext, producer));
                        yield* handoffCompaction.cancel("cancelled");
                        started = true;
                        yield* drainRootPublications(producer);
                        fenceExclusiveStop(producer);
                        yield* producer.retirement.close.pipe(
                          Effect.ignore,
                          Effect.forkDetach({ startImmediately: true }),
                        );
                      }),
                    ),
                  )
                  .pipe(
                    Effect.andThen(awaitRetired),
                    Effect.asVoid,
                    Effect.timeout("3 seconds"),
                    Effect.mapError(
                      (cause) =>
                        new ProviderRuntimeBindingError({
                          driver: CODEX_PROVIDER,
                          detail: "The captured Codex stop is awaiting verified physical exit.",
                          cause,
                        }),
                    ),
                  ),
              };
              const stops =
                generationStops ?? new Map<ProviderThreadId, ProviderAdapter.CapturedRuntimeStop>();
              stops.set(binding.providerThreadId, captured);
              capturedRuntimeStops.set(binding.runtimeGeneration, stops);
              return captured;
            },
          ),
          ensureThread: (value) =>
            withStartupPermit(
              "ensure",
              admissionTarget(value.threadId, null),
              Effect.gen(function* () {
                const recovered = yield* recoverPublication(value.threadId);
                if (recovered !== null) return recovered;
                yield* assertControlAdmission(admissionTarget(value.threadId, null));
                if (hasUnknownNativeStart())
                  return yield* new ProviderRuntimeBindingError({
                    driver: CODEX_PROVIDER,
                    detail:
                      "Codex has an unconfirmed native effect; starting a new conversation is not safe.",
                  });
                return yield* withProducer(runtime.ensureThread(value));
              }),
            ),
          refusesNewConversations: Effect.sync(
            () => hasUnknownNativeStart() || startup.isUncertain(currentProducer),
          ),
          resumeThread: (value) =>
            withStartupPermit(
              "resume",
              providerThreadTarget(
                value.providerThread,
                value.threadId ?? value.providerThread.appThreadId ?? input.threadId,
              ),
              Effect.gen(function* () {
                const threadId =
                  value.threadId ?? value.providerThread.appThreadId ?? input.threadId;
                const appThreadId = value.threadId ?? value.providerThread.appThreadId;
                if (appThreadId === null && input.runtimeLifecycle !== undefined)
                  return yield* toProtocolError(
                    "A managed Codex resume needs an owning application thread.",
                  );
                const recovered =
                  appThreadId === null
                    ? null
                    : yield* recoverPublication(
                        threadId,
                        value.providerThread.nativeThreadRef?.nativeId ?? undefined,
                      );
                if (recovered !== null) return recovered;
                yield* assertControlAdmission(providerThreadTarget(value.providerThread, threadId));
                if (hasUnknownNativeStart())
                  return yield* new ProviderRuntimeBindingError({
                    driver: CODEX_PROVIDER,
                    detail: "Codex has an unconfirmed native effect; another resume is not safe.",
                  });
                yield* assertThreadNotRetiring(value.providerThread);
                return yield* withProducer(runtime.resumeThread(value));
              }),
            ),
          forkThread: (value) =>
            withStartupPermit(
              "fork",
              admissionTarget(value.targetThreadId, null),
              Effect.gen(function* () {
                yield* assertControlAdmission(providerThreadTarget(value.sourceProviderThread));
                yield* assertControlAdmission(admissionTarget(value.targetThreadId, null));
                if (hasUnknownNativeStart())
                  return yield* new ProviderRuntimeBindingError({
                    driver: CODEX_PROVIDER,
                    detail: "Codex has an unconfirmed native effect; reforking is not safe.",
                  });
                yield* assertThreadNotRetiring(value.sourceProviderThread);
                return yield* withProducer(runtime.forkThread(value));
              }),
            ),
          startTurn: (value) =>
            Effect.suspend(() =>
              hasUnknownNativeStart() || capacityScopeClosed
                ? toProtocolError(
                    "Codex has an unconfirmed native effect; another prompt is not safe.",
                  )
                : withStartupPermit(
                    "start",
                    providerThreadTarget(value.providerThread, value.threadId),
                    Effect.gen(function* () {
                      if (
                        input.runtimeLifecycle !== undefined &&
                        value.revalidateStartAdmission === undefined
                      )
                        return yield* toProtocolError(
                          "Managed Codex start requires its captured admission guard.",
                        );
                      // Codex has no implementation of the Claude SDK init-before-output proof.
                      // Preserve the captured requirement across Resume and refuse visibly.
                      if ((yield* RequiredNativeSession) !== undefined)
                        return yield* toProtocolError(
                          "Codex cannot prove a required native-session continuation.",
                        );
                      yield* recoverPublication(
                        value.threadId,
                        value.providerThread.nativeThreadRef?.nativeId ?? undefined,
                      );
                      yield* assertControlAdmission(
                        providerThreadTarget(value.providerThread, value.threadId),
                      );
                      if (hasUnknownNativeStart() || capacityScopeClosed)
                        return yield* toProtocolError(
                          "Codex has an unconfirmed native effect; another prompt is not safe.",
                        );
                      yield* assertThreadNotRetiring(value.providerThread);
                      yield* startup.stage("producer preparation");
                      let dispatchInput = value;
                      if (
                        value.modelSelection.instanceId === adapterOptions.instanceId &&
                        !value.modelSelection.options?.some(
                          (option) => option.id === "reasoningEffort",
                        ) &&
                        value.configuredReasoningEffort === undefined &&
                        adapterOptions.models !== undefined
                      ) {
                        const models = yield* adapterOptions.models;
                        const canonical = normalizeModelSlug(
                          codexModelFamily(value.modelSelection.model),
                          CODEX_PROVIDER,
                        );
                        const model =
                          models.find(
                            (candidate) => candidate.slug === value.modelSelection.model,
                          ) ??
                          models.find((candidate) =>
                            [candidate.slug, ...(candidate.aliases ?? [])].some(
                              (slug) =>
                                normalizeModelSlug(codexModelFamily(slug), CODEX_PROVIDER) ===
                                canonical,
                            ),
                          );
                        const descriptor = model?.capabilities?.optionDescriptors?.find(
                          (option) => option.id === "reasoningEffort" && option.type === "select",
                        );
                        if (descriptor?.type === "select") {
                          const effort =
                            descriptor.currentValue ??
                            descriptor.options.find((option) => option.isDefault)?.id;
                          if (
                            typeof effort === "string" &&
                            descriptor.options.some((option) => option.id === effort)
                          ) {
                            dispatchInput = { ...value, configuredReasoningEffort: effort };
                          }
                        }
                      }
                      // Settings/catalog reads precede producer validation. Capacity retries
                      // retain the already-built native parameters and never re-read defaults.
                      yield* dispatchInput.revalidateStartAdmission ?? Effect.void;
                      yield* prepareProducer(dispatchInput);
                      const nativeId = yield* getNativeThreadId(dispatchInput.providerThread);
                      const bound = currentProducer.bindings.get(nativeId);
                      if (
                        bound === undefined ||
                        bound.id !== dispatchInput.providerThread.id ||
                        bound.runtimeIdentity?.runtimeGeneration !== currentProducer.generation
                      )
                        return yield* toProtocolError(
                          "Codex start has no confirmed current producer binding.",
                        );
                      // The persisted wake marker is a hint to verify native goal state.
                      // The current producer still owns the binding used for the turn.
                      const projectedGoal = dispatchInput.providerThread.goal;
                      dispatchInput = {
                        ...dispatchInput,
                        providerThread:
                          projectedGoal === undefined ? bound : { ...bound, goal: projectedGoal },
                      };
                      yield* startup.stage("context preparation");
                      yield* withProducer(runtime.startTurn(dispatchInput));
                    }),
                  ),
            ).pipe(
              (effect) =>
                assertRuntimeUseActive.pipe(
                  Effect.andThen(
                    withControlAdmission(providerThreadTarget(value.providerThread), effect),
                  ),
                ),
              Effect.mapError((cause) => codexTurnStartError(value, cause)),
            ),
          compactForContextHandoff: Effect.fn("CodexAdapter.compactForContextHandoff")(
            function* (value: ProviderAdapterTurnInput) {
              const prepared = yield* withMutationPermit(
                providerThreadTarget(value.providerThread, value.threadId),
                Effect.gen(function* () {
                  yield* value.revalidateStartAdmission ?? Effect.void;
                  yield* assertControlAdmission(
                    providerThreadTarget(value.providerThread, value.threadId),
                  );
                  const nativeThreadId = yield* getNativeThreadId(value.providerThread);
                  const producer = currentProducer;
                  const binding = { runtimeGeneration: producer.generation, nativeThreadId };
                  const canMaintain = () =>
                    ownsNativeBinding(producer, nativeThreadId, value.providerThread.id) &&
                    !nativeStartUnknown &&
                    !lateStarts.blocked &&
                    !lateStarts.blocksStart(binding) &&
                    Ref.getUnsafe(activeTurns).size === 0 &&
                    Ref.getUnsafe(pendingRootTurns).size === 0 &&
                    !goalHolds.has(nativeThreadId) &&
                    !goalActivations.has(nativeThreadId) &&
                    !hasGoalStop(nativeThreadId) &&
                    goalsByNativeThread.get(nativeThreadId)?.status !== "active" &&
                    value.providerThread.goal?.status !== "active" &&
                    !capacityByThread.has(nativeThreadId) &&
                    Ref.getUnsafe(runningCommandItemsByTurn).size === 0 &&
                    Ref.getUnsafe(runningDynamicToolsByTurn).size === 0;
                  if (
                    handoffCompaction.blocked ||
                    value.providerThread.runtimeIdentity?.runtimeGeneration !==
                      producer.generation ||
                    !canMaintain()
                  )
                    return yield* new HandoffCompactionError({ reason: "ineligible" });
                  const continuity = yield* bindContinuity(value, producer);
                  if (continuity !== undefined) yield* continuity.turnStartContext;
                  const request = yield* handoffCompaction.begin({
                    ...binding,
                    runId: value.runId,
                    attemptId: value.attemptId,
                  });
                  return { producer, binding, request, continuity, canMaintain };
                }),
              );
              // Stop must acquire lifecyclePermit even while compact/start has not acknowledged.
              return yield* Effect.gen(function* () {
                yield* value.revalidateStartAdmission ?? Effect.void;
                yield* requireRoutedCodexUsage(
                  prepared.producer.client,
                  value.runtimePolicy,
                  codexProducerEnvironment(prepared.producer),
                );
                if (value.runtimePolicy.autoAccountDigest !== undefined)
                  yield* value.revalidateStartAdmission ?? Effect.void;
                if (!prepared.producer.active || currentProducer !== prepared.producer)
                  return yield* new HandoffCompactionError({ reason: "cancelled" });
                yield* prepared.request.assertActive;
                // Keep the acknowledgement observer alive after caller cancellation so
                // late terminal evidence can reconcile the fence without replaying input.
                const acknowledgement = yield* requestAdmission(
                  "thread/compact/start",
                  { threadId: prepared.binding.nativeThreadId },
                  prepared.producer,
                ).pipe(
                  Effect.andThen(
                    withRequestAdmission(
                      prepared.producer.client.request("thread/compact/start", {
                        threadId: prepared.binding.nativeThreadId,
                      }),
                      {
                        canEnqueue: () => prepared.request.canDispatch() && prepared.canMaintain(),
                        onEnqueued: prepared.request.markDispatched,
                      },
                    ),
                  ),
                  Effect.andThen(prepared.request.acknowledge),
                  Effect.onError(() => prepared.request.cancel),
                  Effect.forkIn(prepared.producer.scope, { startImmediately: true }),
                );
                yield* Fiber.join(acknowledgement);
                const usage = yield* prepared.request.wait;
                yield* requireRoutedCodexUsage(
                  prepared.producer.client,
                  value.runtimePolicy,
                  codexProducerEnvironment(prepared.producer),
                );
                yield* value.revalidateStartAdmission ?? Effect.void;
                if (!prepared.canMaintain())
                  return yield* new HandoffCompactionError({ reason: "cancelled" });
                // Observe restoration on this producer even after the caller times out
                // or cancels. Only its acknowledgement settles this separate effect.
                const restoration = yield* Effect.uninterruptibleMask((restore) =>
                  prepared.request.beginRestoration.pipe(
                    Effect.andThen(
                      restore(
                        injectAdditionalContext(
                          prepared.binding.nativeThreadId,
                          prepared.producer.client,
                          () => prepared.request.canRestore() && prepared.canMaintain(),
                        ).pipe(
                          Effect.provideService(CodexProducerContext, prepared.producer),
                          Effect.andThen(prepared.continuity?.recoverCompleted ?? Effect.void),
                        ),
                      ).pipe(
                        Effect.andThen(prepared.request.acknowledgeRestoration),
                        Effect.onError(() => prepared.request.cancel),
                        Effect.forkIn(prepared.producer.scope, { startImmediately: true }),
                      ),
                    ),
                  ),
                );
                yield* Fiber.join(restoration).pipe(Effect.timeout("10 seconds"));
                if (!prepared.canMaintain())
                  return yield* new HandoffCompactionError({ reason: "cancelled" });
                yield* prepared.request.assertActive;
                yield* value.revalidateStartAdmission ?? Effect.void;
                const released = yield* prepared.request.release(prepared.canMaintain);
                if (!released) return yield* new HandoffCompactionError({ reason: "cancelled" });
                return usage;
              }).pipe(
                Effect.raceFirst(prepared.request.wait.pipe(Effect.andThen(Effect.never))),
                Effect.raceFirst(
                  Deferred.await(prepared.producer.termination).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(new HandoffCompactionError({ reason: "failed" })),
                    ),
                  ),
                ),
                Effect.timeoutOrElse({
                  duration: "2 minutes",
                  orElse: () => Effect.fail(new HandoffCompactionError({ reason: "timeout" })),
                }),
                Effect.onError(() => prepared.request.cancelIfUndispatched),
              );
            },
            (effect, value) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: value.threadId,
                      providerThreadId: value.providerThread.id,
                      runId: value.runId,
                      cause,
                    }),
                ),
              ),
          ),
          interruptTurn: Effect.fn("CodexAdapter.interruptTurn")(function* (
            value: ProviderAdapterInterruptInput,
          ) {
            const binding = {
              runtimeGeneration: currentProducer.generation,
              nativeThreadId: value.providerThread.nativeThreadRef?.nativeId ?? "",
            };
            // A retained Stop is for an acknowledged prompt. Handoff maintenance
            // precedes prompt submission and is owned by the ordinary Stop path.
            const target = value.providerThread;
            if (
              target.providerSessionId === input.providerSessionId &&
              target.providerInstanceId === adapterOptions.instanceId &&
              (target.runtimeIdentity === undefined ||
                target.runtimeIdentity.runtimeGeneration === binding.runtimeGeneration) &&
              value.retainStopAfterCallerTimeout !== true &&
              handoffCompaction.owns(binding)
            ) {
              const turnId = handoffCompaction.nativeTurnId(binding);
              yield* handoffCompaction.cancel("cancelled");
              if (turnId !== undefined)
                yield* client
                  .request("turn/interrupt", { threadId: binding.nativeThreadId, turnId })
                  .pipe(Effect.ignore);
            }
            yield* withProducer(runtime.interruptTurn(value));
          }),
          rollbackThread: (value) =>
            withStartupPermit(
              "resume",
              providerThreadTarget(value.providerThread),
              Effect.suspend(() =>
                hasUnknownNativeStart()
                  ? toProtocolError("Codex has an unconfirmed native effect; rollback is not safe.")
                  : assertControlAdmission(providerThreadTarget(value.providerThread)).pipe(
                      Effect.andThen(assertThreadNotRetiring(value.providerThread)),
                      Effect.andThen(() => {
                        const nativeId = value.providerThread.nativeThreadRef?.nativeId;
                        if (nativeId != null) sourceHandoffs.forget(nativeId);
                        return withProducer(runtime.rollbackThread(value));
                      }),
                    ),
              ),
            ),
        };
        return guardedRuntime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
