import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DISPATCHER_SLOT_VERSION } from "@t3tools/contracts/jones/dispatcher";
import { INSTALL_STATUS_TOOL } from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import type {
  LinkedSendReceiptInput,
  LinkedSendReceiptResult,
} from "@t3tools/contracts/jones/linkedSendReceipt";
import {
  REMOTE_TASK_NAMED_SETTLEMENT_VERSION,
  REMOTE_TASK_SEND_SETTLEMENT_VERSION,
} from "@t3tools/contracts/jones/remoteTaskObservation";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as JonesForwarding from "../jones/peerTransport/Forwarding.ts";
import * as OwnerSelectedSettle from "../jones/settlementOrigins/ownerSelectedSettle.ts";
import { changesGateScript, requireLinkedGateScripts } from "../jones/scheduledTasks/gateScript.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  MAX_WAIT_TIMEOUT_MS as THREAD_WAIT_LIMIT_MS,
  readCaller,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";

// Match local waits: return before MCP client timeouts and T3 Connect's ~100 s idle drop.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 60 * 60 * 1_000;
/** The longest wait sent in one call. A caller that polls should ask for this much per round. */
export const FORWARDED_WAIT_CHUNK_MS = THREAD_WAIT_LIMIT_MS;

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
      options?: {
        readonly expectedGeneration?: string;
        readonly existingTask?: true;
        readonly recordLinkMetadata?: false;
        /** Canonical handoff input for replay at the origin. The peer receives only params. */
        readonly handoffFingerprintInput?: string;
      },
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    readonly lookupSendReceipt: (
      scope: Scope,
      input: LinkedSendReceiptInput,
    ) => Effect.Effect<LinkedSendReceiptResult, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
      expectedGeneration?: string,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. Followers can require named settlement. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      options?: {
        readonly namedSettlementOnly?: true;
        readonly expectedGeneration?: string;
        /** Upstream: the peer wakes the wait when its pending-question set no longer matches. */
        readonly questionCursor?: string;
      },
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

/**
 * The next step for an agent whose machine is not in the list: without it, an
 * empty list reads as a dead end and agents go looking elsewhere, and an agent
 * looking for the machine it is on takes that one for unlinked.
 */
export const notListedHint = (hereLabel: string) =>
  `This machine, ${JSON.stringify(hereLabel)}, is left out: you are already running on it. Any other machine not listed is not linked yet: call t3_environment_link with a hint from the user's words.`;

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': (?:Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: |Expected no excess property\s+at \["beforePosition"\])/;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
export const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  const { forward, lookupSendReceipt } = yield* JonesForwarding.make;

  const readThread: PeerForwarding["Service"]["readThread"] = (
    scope,
    environmentId,
    input,
    expectedGeneration,
  ) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
      true,
      expectedGeneration,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
      false,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = Effect.fn(
    "PeerForwarding.waitForThread",
  )(function* (scope, environmentId, input, options) {
    let untilDelegatedWorkSettled = input.untilDelegatedWorkSettled;
    const generation = options?.expectedGeneration;
    if (options?.namedSettlementOnly && untilDelegatedWorkSettled === true) {
      // Existing followers keep polling even when new linked work is disabled.
      const { features } = yield* forward<OrchestratorMcpCapabilitiesResult>(
        scope,
        "orchestrator_capabilities",
        OrchestratorMcpCapabilitiesInput,
        OrchestratorMcpCapabilitiesResult,
        environmentId,
        {},
        true,
        generation,
        undefined,
        undefined,
        undefined,
        // Followers ask before every wait, and a peer's features change only when it restarts.
        true,
      );
      if (
        input.remoteTaskSend !== undefined &&
        features.remoteTaskSendSettlementVersion !== REMOTE_TASK_SEND_SETTLEMENT_VERSION
      )
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The linked peer cannot confirm an exact restart result.",
        });
      // Older peers apply this flag to the whole thread. Their explicit-run
      // wait still follows the original run's restart chain.
      if (features.remoteTaskNamedSettlementVersion !== REMOTE_TASK_NAMED_SETTLEMENT_VERSION)
        untilDelegatedWorkSettled = undefined;
    }
    let remaining = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    let runId = input.runId;
    while (true) {
      const chunk = Math.min(remaining, FORWARDED_WAIT_CHUNK_MS);
      const result = yield* forward<OrchestratorMcpThreadWaitResult>(
        scope,
        "t3_thread_wait",
        OrchestratorMcpThreadWaitInput,
        OrchestratorMcpThreadWaitResult,
        environmentId,
        {
          threadId: input.threadId,
          ...(runId === undefined ? {} : { runId }),
          timeoutMs: chunk,
          ...(input.remoteTaskSend === undefined ? {} : { remoteTaskSend: input.remoteTaskSend }),
          ...(untilDelegatedWorkSettled === undefined ? {} : { untilDelegatedWorkSettled }),
          ...(input.untilOutput === undefined ? {} : { untilOutput: input.untilOutput }),
          ...(input.observeBlockingQuestions === undefined
            ? {}
            : { observeBlockingQuestions: input.observeBlockingQuestions }),
          ...(input.questionResumeToken === undefined
            ? {}
            : { questionResumeToken: input.questionResumeToken }),
          ...(input.childProgressForRunId === undefined
            ? {}
            : { childProgressForRunId: input.childProgressForRunId }),
        },
        true,
        generation,
        undefined,
        undefined,
        options?.questionCursor,
      );
      remaining -= chunk;
      if (!result.timedOut || remaining <= 0) return result;
      // Later pieces wait for the run the first one picked, not a newer one.
      runId = input.runId ?? result.runId ?? undefined;
    }
  });

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    // An item or evidence read names its own page; a cursor there would change what it reads.
    return input.afterPosition === undefined &&
      input.beforePosition === undefined &&
      input.itemId === undefined &&
      input.contentEvidence === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = Effect.fn("PeerForwarding.call")((
    scope,
    tool,
    environmentId,
    params,
    options,
  ) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(
        scope,
        tool.name,
        tool.parametersSchema,
        tool.successSchema,
        environmentId,
        args,
        Context.get(tool.annotations, Tool.Readonly),
        options?.expectedGeneration,
        options?.handoffFingerprintInput,
        tool.name === INSTALL_STATUS_TOOL ? false : options?.recordLinkMetadata,
      );
    const peerCapabilities = (reuseForSession?: true) =>
      forward<OrchestratorMcpCapabilitiesResult>(
        scope,
        "orchestrator_capabilities",
        OrchestratorMcpCapabilitiesInput,
        OrchestratorMcpCapabilitiesResult,
        environmentId,
        {},
        true,
        options?.expectedGeneration,
        undefined,
        undefined,
        undefined,
        reuseForSession,
      );
    // Treat session-cached capabilities as a positive fast-path only: if a required feature is
    // missing, re-probe live so a peer upgrade/restart on the same link generation cannot deadlock.
    const requirePeerCapability = (
      check: (
        capabilities: OrchestratorMcpCapabilitiesResult,
      ) => Effect.Effect<void, OrchestratorMcpFailure>,
    ) =>
      peerCapabilities(true).pipe(
        Effect.flatMap((capabilities) =>
          check(capabilities).pipe(
            Effect.catchIf(
              (failure) => failure.code === "capability_denied",
              () => peerCapabilities().pipe(Effect.flatMap(check)),
            ),
          ),
        ),
      );
    const requireGateScripts = changesGateScript(tool.name, params)
      ? requirePeerCapability(requireLinkedGateScripts)
      : Effect.void;
    const requireDispatcher =
      tool.name === "t3_dispatcher_get" || tool.name === "t3_dispatcher_rotate"
        ? requirePeerCapability(({ features }) =>
            features.dispatcherSlotVersion === DISPATCHER_SLOT_VERSION
              ? Effect.void
              : Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: "This linked environment does not support Dispatcher slots.",
                  }),
                ),
          )
        : Effect.void;
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (validateThreadWaitTimeoutMs((params as OrchestratorMcpThreadWaitInput).timeoutMs).pipe(
          Effect.flatMap((timeoutMs) =>
            waitForThread(scope, environmentId, {
              ...(params as OrchestratorMcpThreadWaitInput),
              timeoutMs,
            }),
          ),
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? OwnerSelectedSettle.forwardOwnerSelected(tool.name, params, forwardTool)
        : readNewestOrRetry(forwardTool, newest, params);
    const checked = requireDispatcher.pipe(
      Effect.andThen(requireGateScripts),
      Effect.andThen(forwarded),
    );
    return options?.existingTask === true ? checked : Effect.andThen(requireEnabled, checked);
  });

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      );
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: notListedHint((yield* environment.getDescriptor).label),
      };
    },
  );

  return PeerForwarding.of({
    call,
    lookupSendReceipt,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
