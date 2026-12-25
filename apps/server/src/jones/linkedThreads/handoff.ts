import type {
  ThreadHandoffToolInput,
  ThreadHandoffToolResult,
  LinkedThreadHandoff,
  LinkedThreadLink,
  ThreadEndpointRef,
} from "@t3tools/contracts/jones/linkedThreads";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { renderThreadHandoff } from "@t3tools/shared/jones/linkedThreads/handoffText";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tool from "effect/ai/Tool";
import * as Environment from "../../environment/ServerEnvironment.ts";
import type { ThreadStartGate } from "../../mcp/McpToolAccess.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import { assertSameLink } from "../../mcp/linkOrigin.ts";
import { handoffRequestKey } from "./identity.ts";
import { assertTargetWithinLimits, readCaller } from "../../mcp/threadAccess.ts";
import * as Launch from "./launchTransport.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as Orchestrator from "../../mcp/OrchestratorMcpService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as Links from "./LinkedThreads.ts";
import { actorFromCaller } from "./authorization.ts";
import { mirrorLink, mirrorFailureState } from "./mirror.ts";
import { isOriginLaunchReplay } from "../remoteAdmissionOrigin/OriginDelivery.ts";
import { isDefiniteLaunchRefusal } from "../remoteAdmissionOrigin/OriginStore.ts";
import { callerKeyNamespace } from "../mcp/callerKeyNamespace.ts";
import { canonicalJson } from "../remoteDelegation/shared.ts";

const SendTool = Tool.make("t3_thread_send", {
  parameters: OrchestratorMcpThreadSendInput,
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
});
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    readonly execute: (
      input: ThreadHandoffToolInput,
      gate: ThreadStartGate,
    ) => Effect.Effect<
      ThreadHandoffToolResult,
      OrchestratorMcpFailure,
      Invocation.McpInvocationContext | Orchestrator.OrchestratorMcpService
    >;
  }
>()("t3/jones/linkedThreads/handoff/ThreadHandoff") {}
const make = Effect.gen(function* () {
  const links = yield* Links.LinkedThreads;
  const environment = yield* Environment.ServerEnvironment;
  const registry = yield* PeerLinks.PeerLinks;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const launches = yield* Launch.HandoffLaunch;
  const threads = yield* Threads.ThreadManagementService;
  const execute = Effect.fn("ThreadHandoff.execute")(function* (
    input: ThreadHandoffToolInput,
    gate: ThreadStartGate,
  ): Effect.fn.Return<
    ThreadHandoffToolResult,
    OrchestratorMcpFailure,
    Invocation.McpInvocationContext | Orchestrator.OrchestratorMcpService
  > {
    const scope = yield* Invocation.McpInvocationContext;
    const orchestrator = yield* Orchestrator.OrchestratorMcpService;
    const caller = yield* readCaller().pipe(
      Effect.provideService(Threads.ThreadManagementService, threads),
    );
    if (caller.caller === undefined || scope.thread === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Thread handoff requires a calling thread.",
      });
    const actor = actorFromCaller(caller);
    const here = scope.environmentId;
    const from = { environmentId: here, threadId: caller.caller.id };
    const destinationEnvironmentId = input.to.environmentId ?? here;
    const remote = destinationEnvironmentId !== here;
    const descriptor = yield* environment.getDescriptor;
    const peer = remote
      ? yield* registry
          .get(destinationEnvironmentId)
          .pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();
    const label = remote
      ? Option.isSome(peer)
        ? peer.value.label
        : "unknown environment"
      : descriptor.label;
    if (input.to.type === "existing" && input.to.threadId === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "An existing destination requires threadId.",
      });
    let destination: ThreadEndpointRef | null =
      input.to.type === "existing" && input.to.threadId !== undefined
        ? { environmentId: destinationEnvironmentId, threadId: input.to.threadId }
        : null;
    if (destination?.environmentId === here && destination.threadId === caller.caller.id)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A thread cannot hand off to itself.",
      });
    let title = input.to.title ?? null;
    let destinationModes = caller.limits;
    if (destination !== null && !remote) {
      const shell = yield* caller.threads.getThreadShell(destination.threadId).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The receiving thread was not found.",
            }),
        ),
      );
      if (shell === null || shell.deletedAt !== null)
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The receiving thread was not found.",
        });
      yield* assertSameLink(caller, shell);
      yield* assertTargetWithinLimits(caller.limits, shell);
      title = shell.title;
      destinationModes = shell;
    }
    let handoff: LinkedThreadHandoff = {
      schemaVersion: "t3.thread-handoff/v1",
      origin: {
        environmentId: here,
        environmentLabel: descriptor.label.slice(0, 256),
        threadId: caller.caller.id,
        title: (caller.caller.title || "Untitled thread").slice(0, 512),
      },
      destination:
        input.to.type === "portable"
          ? null
          : {
              environmentId: destinationEnvironmentId,
              environmentLabel: label.slice(0, 256),
              threadId: destination?.threadId ?? null,
              title,
            },
      returnRoute: {
        kind: input.to.type === "portable" || remote ? "linked_environment" : "same_environment",
        environmentId: here,
        threadId: caller.caller.id,
      },
      goal: input.goal,
      scope: input.scope,
      status: input.status,
      sourceRefs: input.sourceRefs ?? [],
      offeredAt: DateTime.formatIso(yield* DateTime.now),
    };
    let initialText = renderThreadHandoff({ handoff, linkId: null, message: input.message });
    if (input.to.type === "portable")
      return {
        handoff,
        handoffText: initialText,
        destination: null,
        link: null,
        mirror: { state: "local", environmentId: null },
        delivery: "not_sent",
      };
    // A retry repeats what this key first sent, although a thread was renamed since.
    const offer = yield* links
      .offer({
        owner: callerKeyNamespace(scope),
        environmentId: destinationEnvironmentId,
        requestKey: handoffRequestKey(input.clientRequestId, input.to.type === "existing"),
        input: canonicalJson({
          ...input,
          to: { ...input.to, environmentId: destinationEnvironmentId },
          sourceRefs: handoff.sourceRefs,
        }),
        handoff,
        message: initialText,
      })
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The handoff could not be saved, so nothing was sent.",
            }),
        ),
      );
    if (offer === null)
      return {
        handoff,
        handoffText: initialText,
        destination,
        link: null,
        mirror: {
          state: remote ? "unavailable" : "local",
          environmentId: remote ? destinationEnvironmentId : null,
        },
        delivery: "rejected",
        detail: "This key belongs to a different request, so nothing was sent. Use a new key.",
      };
    handoff = offer.handoff;
    initialText = offer.message;
    let admission: ThreadHandoffToolResult["remoteAdmission"];
    let delivery: ThreadHandoffToolResult["delivery"] = "unknown";
    let launch: ThreadHandoffToolResult["launch"];
    let detail: string | undefined;
    if (input.to.type === "new") {
      const request = {
        title: input.to.title ?? `Continuation: ${handoff.origin.title}`.slice(0, 512),
        projectId: input.to.projectId,
        modelSelection: input.to.modelSelection,
        runtimeMode: input.to.modes?.runtimeMode,
        interactionMode: input.to.modes?.interactionMode,
        workspaceStrategy: input.to.workspaceStrategy,
        scratch: input.to.scratch,
        message: initialText,
        clientRequestId: handoffRequestKey(input.clientRequestId),
      };
      const result = yield* (
        remote
          ? forwarding.call(
              scope,
              ProjectToolkit.tools.t3_thread_launch,
              destinationEnvironmentId,
              request,
              {
                handoffFingerprintInput: canonicalJson({
                  ...input,
                  sourceRefs: handoff.sourceRefs,
                }),
              },
            )
          : launches.launch(request, gate)
      ).pipe(Effect.result);
      if (result._tag === "Failure") {
        const failure = result.failure;
        const rejected = isDefiniteLaunchRefusal(failure.code) || failure.code === "launch_fenced";
        return {
          handoff,
          handoffText: initialText,
          destination: null,
          link: null,
          mirror: {
            state: remote ? mirrorFailureState(failure) : "local",
            environmentId: remote ? destinationEnvironmentId : null,
          },
          delivery: rejected ? "rejected" : "unknown",
          detail:
            rejected || failure.code === "request_conflict"
              ? failure.message
              : `${failure.message} The launch destination is unconfirmed. Retry only with this same key and request.`,
          ...(failure.remoteAdmission === undefined
            ? {}
            : { remoteAdmission: failure.remoteAdmission }),
        };
      }
      destination = { environmentId: destinationEnvironmentId, threadId: result.success.threadId };
      const initial =
        "initialMessage" in result.success ? result.success.initialMessage : undefined;
      delivery =
        initial === "rejected"
          ? "rejected"
          : initial === "accepted"
            ? "accepted"
            : result.success.runId !== null
              ? result.success.status === "queued"
                ? "queued"
                : "accepted"
              : "unknown";
      launch = {
        runId: result.success.runId,
        status: result.success.status,
        ...("replayed" in result.success && result.success.replayed !== undefined
          ? { replayed: result.success.replayed }
          : {}),
      };
      handoff = {
        ...handoff,
        destination: {
          environmentId: destinationEnvironmentId,
          environmentLabel: label,
          threadId: destination.threadId,
          title: request.title,
        },
      };
      if (remote && isOriginLaunchReplay(result.success)) {
        const existing = yield* links
          .findContinuation(actor, from, destination)
          .pipe(Effect.result);
        const link = existing._tag === "Success" ? existing.success : null;
        const originalHandoff = link?.handoff ?? handoff;
        return {
          handoff: originalHandoff,
          handoffText: renderThreadHandoff({
            handoff: originalHandoff,
            linkId: link?.linkId ?? null,
            message: input.message,
          }),
          destination,
          link,
          mirror: { state: link?.reverse ?? "unknown", environmentId: destinationEnvironmentId },
          delivery,
          launch,
          ...(existing._tag === "Failure" ? { detail: existing.failure.message } : {}),
        };
      }
    } else if (destination !== null) {
      const request = {
        threadId: destination.threadId,
        message: initialText,
        clientRequestId: handoffRequestKey(input.clientRequestId, true),
      };
      const result = yield* (
        remote
          ? forwarding.call(scope, SendTool, destinationEnvironmentId, request)
          : gate.continueWithin(destinationModes, orchestrator.sendToThread(scope, request))
      ).pipe(Effect.result);
      if (result._tag === "Failure") {
        const { code, remoteAdmission, message } = result.failure;
        if (
          code === "request_conflict" ||
          (code === "remote_admission_denied" &&
            (remoteAdmission?.status === "denied" || remoteAdmission?.status === "cancelled"))
        ) {
          delivery = "rejected";
          detail = message;
        } else if (code === "remote_admission_pending" && remoteAdmission?.status === "held") {
          delivery = "not_sent";
          detail = "The receiving owner’s decision is pending.";
        } else if (
          code === "remote_admission_pending" &&
          remoteAdmission?.status === "evaluating"
        ) {
          delivery = "not_sent";
          detail = "The receiver is evaluating the request.";
        } else {
          delivery = [
            "capability_denied",
            "invalid_request",
            "thread_not_found",
            "target_required",
            "thread_not_sendable",
          ].includes(code)
            ? "rejected"
            : "unknown";
          detail = "The receiver did not confirm message acceptance.";
        }
        if (delivery === "rejected" || delivery === "not_sent")
          return {
            handoff,
            handoffText: initialText,
            destination,
            link: null,
            mirror: {
              state: remote ? "unavailable" : "local",
              environmentId: remote ? destinationEnvironmentId : null,
            },
            delivery,
            detail,
            ...(remoteAdmission === undefined ? {} : { remoteAdmission }),
          };
        admission = remoteAdmission;
      } else delivery = result.success.delivery === "queued" ? "queued" : "accepted";
    }
    if (destination === null)
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The handoff destination is unknown.",
      });
    const recorded = yield* links
      .link(actor, {
        kind: "continuation",
        from,
        to: destination,
        basis: "handoff",
        handoff,
        ...(remote
          ? { remote: { environmentLabel: label, ...(title === null ? {} : { title }) } }
          : {}),
      })
      .pipe(Effect.result);
    if (recorded._tag === "Failure")
      return {
        handoff,
        handoffText: initialText,
        destination,
        link: null,
        mirror: {
          state: remote ? "unknown" : "local",
          environmentId: remote ? destinationEnvironmentId : null,
        },
        delivery,
        ...(admission === undefined ? {} : { remoteAdmission: admission }),
        ...(launch === undefined ? {} : { launch }),
        detail: `Delivery was ${delivery}; the continuation was not recorded: ${recorded.failure.message}`,
      };
    let link: LinkedThreadLink | null = recorded.success.link;
    const mirror = yield* mirrorLink(
      scope,
      link,
      { action: "link", kind: "continuation", basis: "handoff", from: link.from, to: link.to },
      forwarding,
    );
    if (mirror.state !== "local") {
      const updated = yield* links
        .recordMirrorStatus({ mutation: recorded.success, reverse: mirror.state })
        .pipe(Effect.result);
      if (updated._tag === "Success") link = updated.success ?? null;
      else
        detail = `Delivery was ${delivery}; mirror status could not be recorded: ${updated.failure.message}`;
    }
    return {
      handoff,
      handoffText: renderThreadHandoff({
        handoff,
        linkId: link?.linkId ?? null,
        message: input.message,
      }),
      destination,
      link,
      mirror,
      delivery,
      ...(admission === undefined ? {} : { remoteAdmission: admission }),
      ...(launch === undefined ? {} : { launch }),
      ...(detail === undefined ? {} : { detail }),
    };
  });
  return { execute };
});
export const layer = Layer.effect(ThreadHandoff, make);
