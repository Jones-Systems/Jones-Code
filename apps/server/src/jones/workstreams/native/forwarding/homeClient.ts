import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Links from "../../../../peer/PeerLinks.ts";
import { EnvironmentId, WorkstreamReceipt } from "@t3tools/contracts";
import {
  WorkstreamsNativeHomeContext,
  WorkstreamsNativeHomeBindRequest,
  WorkstreamsNativeHomeBindResult,
  WorkstreamsNativeHomeCommand,
  WorkstreamsNativeHomeOperation,
  WorkstreamsNativeHomeReceiptRequest,
  WorkstreamsNativeReceiptLookup,
  WorkstreamsNativeRefusal,
  type WorkstreamsNativeHomeTarget,
} from "@t3tools/contracts/jones/workstreamsNative";
import { WorkstreamsNativeHomeRead } from "@t3tools/contracts/jones/workstreamsNativeRead";
import { WorkstreamOperationResult } from "@t3tools/contracts/jones/workstreamOperations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Peer from "../../../../peer/PeerMcpClient.ts";
import * as Session from "../registry/session.ts";
import { assertTarget } from "./guard.ts";
export class HomeClientError extends Schema.TaggedError<HomeClientError>()(
  "WorkstreamsHomeClientError",
  { code: Schema.String, dispatched: Schema.Boolean },
) {}
export class WorkstreamsHomeClient extends Context.Service<
  WorkstreamsHomeClient,
  {
    readonly linkStatus: (
      target: WorkstreamsNativeHomeTarget,
    ) => Effect.Effect<"ok" | "missing" | "expired" | "unknown">;
    readonly context: (
      target: WorkstreamsNativeHomeTarget,
      limits: Peer.PeerCallLimits,
    ) => Effect.Effect<typeof WorkstreamsNativeHomeContext.Type, HomeClientError>;
    readonly bind: (
      target: WorkstreamsNativeHomeTarget,
      limits: Peer.PeerCallLimits,
      input: typeof WorkstreamsNativeHomeBindRequest.Type,
    ) => Effect.Effect<typeof WorkstreamsNativeHomeBindResult.Type, HomeClientError>;
    readonly command: (
      input: WorkstreamsNativeHomeCommand,
      limits: Peer.PeerCallLimits,
    ) => Effect.Effect<WorkstreamReceipt, HomeClientError>;
    readonly operation: (
      input: WorkstreamsNativeHomeOperation,
      limits: Peer.PeerCallLimits,
    ) => Effect.Effect<WorkstreamOperationResult, HomeClientError>;
    readonly receipts: (
      target: WorkstreamsNativeHomeTarget,
      limits: Peer.PeerCallLimits,
      input: typeof WorkstreamsNativeHomeReceiptRequest.Type,
    ) => Effect.Effect<readonly WorkstreamsNativeReceiptLookup[], HomeClientError>;
    readonly read: (
      target: WorkstreamsNativeHomeTarget,
      limits: Peer.PeerCallLimits,
      input: WorkstreamsNativeHomeRead,
    ) => Effect.Effect<unknown, HomeClientError>;
  }
>()("t3/jones/workstreams/native/forwarding/homeClient/WorkstreamsHomeClient") {}
export const layer = Layer.effect(
  WorkstreamsHomeClient,
  Effect.gen(function* () {
    const peer = yield* Peer.PeerMcpClient,
      links = yield* Links.PeerLinks;
    const linkStatus = Effect.fn("WorkstreamsHomeClient.linkStatus")(function* (
      target: WorkstreamsNativeHomeTarget,
    ) {
      const read = yield* links
        .get(EnvironmentId.make(target.home_environment_id))
        .pipe(Effect.result);
      if (read._tag === "Failure") return "unknown" as const;
      if (Option.isNone(read.success)) return "missing" as const;
      return DateTime.toEpochMillis(read.success.value.expiresAt) <=
        DateTime.toEpochMillis(yield* DateTime.now)
        ? ("expired" as const)
        : ("ok" as const);
    });
    const call = <S extends Schema.Decoder<unknown>>(
      target: WorkstreamsNativeHomeTarget,
      limits: Peer.PeerCallLimits,
      tool: string,
      args: Record<string, unknown>,
      success: S,
      dispatched = false,
    ) =>
      peer
        .call({
          environmentId: EnvironmentId.make(target.home_environment_id),
          tool: `jones_workstreams_home_${tool}`,
          arguments: args,
          limits,
          success,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new HomeClientError({
                code: [
                  "capability_denied",
                  "remote_admission_denied",
                  "interaction_mode_escalation_denied",
                  "runtime_mode_escalation_denied",
                ].includes(error.code)
                  ? "not_granted"
                  : error.code === "invalid_request"
                    ? "invalid_request"
                    : "home_unreachable",
                dispatched,
              }),
          ),
        );
    const context = Effect.fn("WorkstreamsHomeClient.context")(function* (
      target: WorkstreamsNativeHomeTarget,
      limits: Peer.PeerCallLimits,
    ) {
      const status = yield* linkStatus(target);
      if (status !== "ok")
        return yield* new HomeClientError({ code: `home_link_${status}`, dispatched: false });
      const value = yield* call(target, limits, "context", {}, WorkstreamsNativeHomeContext);
      if (
        value.home_environment_id !== target.home_environment_id ||
        value.capabilities.context.owner_id !== target.owner_id
      )
        return yield* new HomeClientError({ code: "registry_mismatch", dispatched: false });
      yield* assertTarget(
        { ...target, server_generation: value.capabilities.context.server_generation },
        target,
      ).pipe(
        Effect.mapError(
          (e: Session.RegistryError) => new HomeClientError({ code: e.code, dispatched: false }),
        ),
      );
      return value;
    });
    const result = <A>(value: A | WorkstreamsNativeRefusal): Effect.Effect<A, HomeClientError> =>
      typeof value === "object" && value !== null && "code" in value
        ? Effect.fail(new HomeClientError({ code: String(value.code), dispatched: true }))
        : Effect.succeed(value as A);
    return WorkstreamsHomeClient.of({
      context,
      linkStatus,
      bind: (target, limits, input) =>
        call(target, limits, "bind", { ...input }, WorkstreamsNativeHomeBindResult),
      command: (input, limits) =>
        decodeWorkstreamsNativeHomeCommand(input).pipe(
          Effect.mapError(
            () => new HomeClientError({ code: "invalid_request", dispatched: false }),
          ),
          Effect.flatMap((valid) =>
            call(
              valid.expected_home,
              limits,
              "command",
              { ...valid },
              Schema.Union([WorkstreamReceipt, WorkstreamsNativeRefusal]),
              true,
            ),
          ),
          Effect.flatMap(result<WorkstreamReceipt>),
        ),
      operation: (input, limits) =>
        decodeWorkstreamsNativeHomeOperation(input).pipe(
          Effect.mapError(
            () => new HomeClientError({ code: "invalid_request", dispatched: false }),
          ),
          Effect.flatMap((valid) =>
            call(
              valid.expected_home,
              limits,
              "operation",
              { ...valid },
              Schema.Union([WorkstreamOperationResult, WorkstreamsNativeRefusal]),
              true,
            ),
          ),
          Effect.flatMap(result<WorkstreamOperationResult>),
        ),
      receipts: (target, limits, input) =>
        call(
          target,
          limits,
          "receipts",
          { ...input },
          Schema.Array(WorkstreamsNativeReceiptLookup),
        ),
      read: (target, limits, input) => call(target, limits, "read", { ...input }, Schema.Unknown),
    });
  }),
);

const decodeWorkstreamsNativeHomeCommand = Schema.decodeUnknownEffect(WorkstreamsNativeHomeCommand);
const decodeWorkstreamsNativeHomeOperation = Schema.decodeUnknownEffect(
  WorkstreamsNativeHomeOperation,
);
