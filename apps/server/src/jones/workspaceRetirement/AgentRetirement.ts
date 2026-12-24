import {
  CommandId,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import { makeClassifyManagedWorktreePath } from "../../worktreesDirectory.ts";
import * as Agent from "./AgentProposal.ts";
import { threadOwesCheckout } from "./CheckoutOwed.ts";
import { canonical, dependsOnCheckout, inside, sha256 } from "./Filesystem.ts";
import { binding } from "./OutputAttestation.ts";
import * as OwnerAction from "./OwnerAction.ts";
import type { QualificationResult } from "./Qualification.ts";
import * as Receipts from "./Receipts.ts";

interface Origin {
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly messageId: string;
  readonly source: "web" | "mobile";
}

function userMessage(message: OrchestrationV2ConversationMessage | undefined, caller: ThreadId) {
  return (
    message?.threadId === caller &&
    message.role === "user" &&
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    !message.id.startsWith("scheduled-task-message:") &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    !message.notification &&
    !message.idleCompaction &&
    !message.delegatedCompletion &&
    !message.workflowScript
  );
}

interface Pending {
  readonly origin: Origin;
  readonly caller: ThreadId;
  readonly target: string;
  readonly proposal: Agent.Proposal;
  status: "pending" | "approved" | "denied" | "consumed";
  result?: Agent.Output;
}

// The durable card and native receipt survive a restart. Permission deliberately does not.
export const make = Effect.gen(function* () {
  const ownerAction = yield* OwnerAction.make;
  const store = yield* Receipts.Receipts.pipe(Effect.provide(Receipts.layer));
  const projections = yield* Projections.ProjectionStoreV2;
  const sessions = yield* Sessions.ProviderSessionManagerV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* Projects.ProjectStoreV2;
  const classify = yield* makeClassifyManagedWorktreePath;
  const fs = yield* FileSystem.FileSystem;
  const pending = new Map<RuntimeRequestId, Pending>();

  const originMatches = Effect.fn("AgentRetirement.originMatches")(function* (
    caller: ThreadId,
    origin: Origin,
  ) {
    const message = yield* projections.getRunMessage(caller, origin.runId);
    return (
      message !== undefined &&
      userMessage(message, caller) &&
      message.id === origin.messageId &&
      message.runId === origin.runId &&
      message.nodeId === origin.rootNodeId &&
      message.creationSource === origin.source
    );
  });

  const inspect = Effect.fn("AgentRetirement.inspect")(function* (
    scope: McpThreadInvocationScope,
    input: Agent.Input,
    live?: Pending,
  ) {
    const callerId = scope.thread.threadId;
    const hold = (reason: string) =>
      new Receipts.RetirementError({ reason, target: input.worktreePath });
    if (input.threadId === callerId) return yield* hold("caller_checkout");
    const caller = yield* projections.getThreadRecords(callerId, ["runs", "providerThreads"], {
      runStatuses: ["starting", "running", "waiting"],
    });
    const run = caller.runs.length === 1 ? caller.runs[0] : undefined;
    const provider = caller.providerThreads.find((p) => p.id === run?.providerThreadId);
    if (
      caller.thread.id !== callerId ||
      caller.thread.deletedAt !== null ||
      caller.thread.archivedAt !== null ||
      caller.thread.linkOrigin ||
      caller.thread.workflowRun ||
      caller.thread.handoff ||
      caller.thread.delegatedFrom ||
      !run?.rootNodeId ||
      run.threadId !== callerId ||
      !["starting", "running", "waiting"].includes(run.status) ||
      !provider?.providerSessionId ||
      run.providerInstanceId !== scope.thread.providerInstanceId ||
      provider.providerInstanceId !== scope.thread.providerInstanceId ||
      !(yield* sessions.isMcpCallerAttached({
        threadId: callerId,
        providerSessionId: provider.providerSessionId,
        providerInstanceId: provider.providerInstanceId,
        mcpCredentialId: scope.thread.providerSessionId,
      }))
    )
      return yield* hold("caller_unavailable");
    const prompt = yield* projections.getRunMessage(callerId, run.id);
    if (
      !prompt ||
      !userMessage(prompt, callerId) ||
      prompt.id !== run.userMessageId ||
      prompt.runId !== run.id ||
      prompt.nodeId !== run.rootNodeId
    )
      return yield* hold("caller_unavailable");
    let origin: Origin;
    if (live) {
      origin = live.origin;
      // A message-mode response either steers the proposing run or starts one turn named for this
      // exact answered request, from the owner's client or, as older answers were saved, the server.
      if (
        !(yield* originMatches(callerId, origin)) ||
        (run.id === origin.runId
          ? prompt.id !== origin.messageId ||
            run.rootNodeId !== origin.rootNodeId ||
            prompt.creationSource !== origin.source
          : !["server", "web", "mobile"].includes(prompt.creationSource) ||
            prompt.id !== "async-answer:" + Agent.identify(scope, input).requestId)
      )
        return yield* hold("caller_unavailable");
    } else {
      if (prompt.creationSource !== "web" && prompt.creationSource !== "mobile")
        return yield* hold("caller_unavailable");
      origin = {
        runId: run.id,
        rootNodeId: run.rootNodeId,
        messageId: prompt.id,
        source: prompt.creationSource,
      };
    }
    const thread = yield* projections.getThreadShell(input.threadId);
    if (
      !thread ||
      thread.id !== input.threadId ||
      thread.projectId !== caller.thread.projectId ||
      thread.linkOrigin ||
      thread.handoff ||
      thread.workflowRun ||
      thread.deletedAt !== null ||
      !thread.branch ||
      thread.worktreePath !== input.worktreePath
    )
      return yield* hold("binding_changed");
    if (
      thread.activeRunId !== null ||
      thread.activityRunStatus ||
      thread.pendingRuntimeRequest !== null ||
      thread.pendingBackgroundTasks?.length ||
      thread.runningSubagentCount ||
      thread.blockedOnThreadWait ||
      // An owner answer, pull request watch wake or pin still needs this checkout.
      threadOwesCheckout(thread) ||
      !["idle", "completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
        thread.status,
      ) ||
      (thread.latestRunId !== null && !thread.latestRunCompletedAt)
    )
      return yield* hold("active_consumer");
    const project = yield* projects.get(thread.projectId);
    if (Option.isNone(project) || (yield* classify(input.worktreePath)) !== "ordinary")
      return yield* hold("unmanaged_checkout");
    const root = project.value.workspaceRoot;
    const callerBinding = caller.thread.worktreePath ?? root;
    const callerPath = yield* fs.realPath(callerBinding);
    const targetPath = yield* fs.realPath(input.worktreePath);
    if (
      targetPath !== input.worktreePath ||
      inside(callerPath, targetPath) ||
      inside(targetPath, callerPath) ||
      inside(yield* fs.realPath(root), targetPath)
    )
      return yield* hold("protected_checkout");
    const bound = yield* Effect.tryPromise({
      try: () => binding(targetPath),
      catch: () => hold("binding_changed"),
    });
    if (bound.path !== targetPath) return yield* hold("binding_changed");
    const roots = [targetPath, bound.git_dir];
    const sharesRoot = (path: string) =>
      Effect.tryPromise({
        try: () => dependsOnCheckout(path, roots),
        catch: () => hold("binding_changed"),
      });
    if ((yield* sharesRoot(callerBinding)) || (callerBinding !== root && (yield* sharesRoot(root))))
      return yield* hold("protected_checkout");
    const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    for (const other of bindings) {
      if (other.threadId === thread.id) continue;
      if (yield* sharesRoot(other.worktreePath)) return yield* hold("shared_checkout");
    }
    return {
      origin,
      runId: run.id,
      rootNodeId: run.rootNodeId,
      branch: thread.branch,
      revision: sha256(
        canonical([
          scope.thread.providerInstanceId,
          origin,
          callerPath,
          bound,
          thread.projectId,
          root,
          thread.branch,
          DateTime.toEpochMillis(thread.createdAt),
          DateTime.toEpochMillis(thread.updatedAt),
          thread.latestRunId,
          thread.status,
          thread.archivedAt,
          thread.settledAt,
        ]),
      ),
    };
  });

  // Called only by the authenticated WebSocket after a fresh, committed response. Neither
  // a pending-request tool nor a replay of that command passes through this acceptance gate.
  const answered = Effect.fn("AgentRetirement.answered")(function* (
    session: AuthenticatedSession,
    command: Agent.Response,
    replayed: boolean,
  ) {
    const entry = pending.get(command.requestId);
    if (!entry || entry.caller !== command.threadId || replayed || entry.status !== "pending")
      return;
    const validOrigin = yield* originMatches(entry.caller, entry.origin).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (entry.status !== "pending") return;
    const now = yield* Clock.currentTimeMillis;
    entry.status =
      validOrigin &&
      Agent.current(entry.proposal, now) &&
      Agent.approves(session, command, entry.proposal.question.id, now)
        ? "approved"
        : "denied";
  });

  const request = Effect.fn("AgentRetirement.request")(function* (
    scope: McpThreadInvocationScope,
    input: Agent.Input,
  ): Effect.fn.Return<Agent.Output> {
    const identity = Agent.identify(scope, input);
    const { requestId, receiptId, target } = identity;
    const caller = scope.thread.threadId;
    const refuse = (...reasons: string[]): Agent.Output => ({
      requestId,
      state: "refused",
      reasons,
    });
    const unknown = (...reasons: string[]): Agent.Output => ({
      requestId,
      state: "unknown",
      reasons,
    });
    if (
      !scope.registryIssued ||
      scope.thread.subagent ||
      scope.client ||
      !scope.capabilities.has("worktree") ||
      !scope.capabilities.has("orchestration") ||
      !input.clientRequestId.trim()
    )
      return refuse("caller_unavailable");

    if (
      input.action !== "retire" &&
      (input.expectedFingerprint !== undefined || input.proposalId !== undefined)
    )
      return refuse("request_mismatch");
    const readReceipt = store.read(receiptId).pipe(
      Effect.map((receipt) => (receipt ? Agent.recorded(identity, input, receipt) : null)),
      Effect.orElseSucceed(() => unknown("receipt_unavailable")),
    );
    const clock = yield* Clock.currentTimeMillis;
    for (const [key, entry] of pending)
      if (!Agent.current(entry.proposal, clock)) pending.delete(key);

    const evaluate = Effect.fn("AgentRetirement.evaluate")(function* (entry?: Pending) {
      const approved = entry?.proposal;
      const interrupted = yield* store
        .interrupted(input.worktreePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (interrupted !== null) return unknown("earlier_retirement_unresolved");
      const observed = yield* inspect(scope, input, entry);
      if (approved && approved.revision !== observed.revision) return refuse("binding_changed");
      const revalidate = Effect.gen(function* () {
        const current = yield* inspect(scope, input, entry);
        const now = yield* Clock.currentTimeMillis;
        if (
          observed.revision !== current.revision ||
          observed.runId !== current.runId ||
          observed.rootNodeId !== current.rootNodeId ||
          (approved && !Agent.current(approved, now))
        )
          return yield* new Receipts.RetirementError({
            reason: "binding_changed",
            target: input.worktreePath,
          });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new Receipts.RetirementError({
              reason: "binding_changed",
              target: input.worktreePath,
              cause,
            }),
        ),
      );
      const observations: QualificationResult[] = [];
      const report = yield* ownerAction(
        {
          threadId: input.threadId,
          worktreePath: input.worktreePath,
          ...(approved
            ? ({ action: "retire", expectedFingerprint: approved.fingerprint } as const)
            : ({ action: "propose" } as const)),
        },
        {
          exact: {
            receiptId,
            branch: observed.branch,
            approvalCurrent: Clock.currentTimeMillis.pipe(
              Effect.map((now) => !!approved && Agent.current(approved, now)),
            ),
            revalidate,
            proposed: (q) => observations.push(q),
          },
        },
      );
      if (approved) {
        const persisted = yield* readReceipt;
        if (persisted) return persisted;
      }
      const row = report.entries[0];
      const result = row?.retirement;
      if (
        report.entries.length !== 1 ||
        report.omittedCount ||
        !result ||
        row?.threadId !== input.threadId ||
        row.path !== input.worktreePath ||
        result.receiptId ||
        result.state === "unknown" ||
        result.state === "partial" ||
        result.state === "retired" ||
        result.reasonCodes.includes("retiring")
      )
        return unknown("native_outcome_unavailable");
      const q = observations[0];
      if (
        approved ||
        result.state !== "proposed" ||
        !q ||
        !q.level ||
        q.fingerprint !== result.fingerprint ||
        result.reasonCodes.length
      )
        return refuse(...(result.reasonCodes.length ? result.reasonCodes : ["not_qualified"]));
      yield* revalidate;
      const proposal = Agent.proposal(
        scope,
        identity,
        input,
        observed.revision,
        q,
        yield* Clock.currentTimeMillis,
      );
      if (!proposal) return refuse("proposal_unrepresentable");
      if (pending.size >= 128) return refuse("too_many_proposals");
      const dispatch = yield* engine.dispatch({
        type: "user_input_request.record",
        commandId: CommandId.make(requestId),
        threadId: caller,
        runId: observed.runId,
        rootNodeId: observed.rootNodeId,
        providerInstanceId: scope.thread.providerInstanceId,
        requestId,
        requestNodeId: NodeId.make(requestId),
        turnItemId: TurnItemId.make(requestId),
        question: proposal.question,
      });
      if (dispatch.replayed) return unknown("request_already_recorded");
      const accepted = yield* projections.getRuntimeResponseContext(caller, requestId);
      if (
        accepted.request?.status !== "pending" ||
        accepted.item?.type !== "user_input_request" ||
        accepted.item.id !== TurnItemId.make(requestId) ||
        accepted.item.runId !== observed.runId ||
        accepted.item.threadId !== caller ||
        accepted.item.responseMode !== "message" ||
        accepted.request.nodeId !== NodeId.make(requestId) ||
        canonical(accepted.item.questions) !== canonical([proposal.question])
      )
        return unknown("proposal_unverified");
      pending.set(requestId, {
        caller,
        target,
        proposal,
        origin: observed.origin,
        status: "pending",
      });
      return describe(proposal, "proposed");
    });
    const describe = (p: Agent.Proposal, state: "proposed" | "approved"): Agent.Output => ({
      requestId,
      state,
      proposalId: p.proposalId,
      fingerprint: p.fingerprint,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(p.createdAt + Agent.lifetimeMs)),
      risk: p.risk,
      reasons: [],
    });

    const operation = Effect.gen(function* () {
      const prior = yield* readReceipt;
      if (prior)
        return input.action === "receipt" || prior.state === "unknown"
          ? prior
          : refuse("request_already_used");
      const { item, request: card } = yield* projections.getRuntimeResponseContext(
        caller,
        requestId,
      );
      const entry = pending.get(requestId);
      if (entry && entry.target !== target) return refuse("request_mismatch");
      if (
        card &&
        (item?.type !== "user_input_request" ||
          item.requestId !== requestId ||
          item.questions.length !== 1 ||
          !item.questions[0]?.id.startsWith(target + ":"))
      )
        return refuse("request_mismatch");

      if (!entry) {
        if (card || input.action === "receipt") return unknown("no_live_proposal_or_receipt");
        if (input.action !== "propose") return refuse("exact_proposal_required");
        return yield* evaluate();
      }
      // Pending questions and unspent approvals are scoped to their interactive
      // origin too. A durable outcome above remains readable after the run ends.
      if (
        input.action !== "retire" &&
        (entry.status === "pending" || entry.status === "approved")
      ) {
        const current = yield* inspect(scope, input, entry);
        if (
          current.revision !== entry.proposal.revision ||
          !Agent.current(entry.proposal, yield* Clock.currentTimeMillis)
        )
          return refuse("binding_changed");
      }
      if (entry.result)
        return input.action === "receipt" || entry.result.state === "unknown"
          ? entry.result
          : refuse("request_already_used");
      if (entry.status === "consumed") return unknown("execution_unresolved");
      const p = entry.proposal;
      if (entry.status === "denied") return refuse("owner_denied");
      if (
        item?.type !== "user_input_request" ||
        item.id !== TurnItemId.make(requestId) ||
        item.runId !== entry.origin.runId ||
        item.threadId !== caller ||
        item.responseMode !== "message" ||
        card?.nodeId !== NodeId.make(requestId) ||
        canonical(item.questions) !== canonical([p.question]) ||
        card?.kind !== "user_input" ||
        card.responseCapability.type !== "message"
      )
        return refuse("proposal_changed");
      if (entry.status === "pending") {
        if (card.status !== "pending" || input.action === "retire")
          return refuse("owner_confirmation_required");
        return describe(p, "proposed");
      }
      if (card.status !== "resolved" || !Agent.isApproval(card.answers, p.question.id))
        return refuse("owner_confirmation_required");
      if (input.action !== "retire") return describe(p, "approved");
      if (input.proposalId !== p.proposalId || input.expectedFingerprint !== p.fingerprint)
        return refuse("proposal_changed");
      // No yield between checking approval and burning it, including on failed revalidation.
      entry.status = "consumed";
      entry.result = yield* evaluate(entry).pipe(
        Effect.catchTags({ RetirementError: (error) => Effect.succeed(refuse(error.reason)) }),
        Effect.catchCause(() => Effect.succeed(unknown("execution_unresolved"))),
      );
      return entry.result;
    });
    return yield* operation.pipe(
      Effect.catchTags({ RetirementError: (error) => Effect.succeed(refuse(error.reason)) }),
      Effect.catchCause(() => Effect.succeed(unknown("observation_unavailable"))),
    );
  });
  return { request, answered };
});
