import { NativeHome } from "../../workstreams/native/mode/authorityMode.ts";
import { WorkstreamsNativeHomeRead } from "@t3tools/contracts/jones/workstreamsNativeRead";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as NativeContracts from "@t3tools/contracts/jones/workstreamsNative";
import * as NativeHomeTools from "../../workstreams/native/forwarding/homeTools.ts";
import * as NativeSourceTools from "../../workstreams/native/forwarding/sourceTools.ts";
import type * as NativeSession from "../../workstreams/native/registry/session.ts";
import { NativeHomeToolkit, NativeSourceToolkit } from "./tools.ts";
import * as Layer from "effect/Layer";
import * as WorkstreamOperations from "../../workstreams/operations/service.ts";
import * as WorkstreamGateway from "../../../workstreams/WorkstreamGateway.ts";
import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { requireMcpCapability } from "../../../mcp/McpInvocationContext.ts";
import { WorkstreamToolkit, WorkstreamToolsBackend } from "./tools.ts";

export const handlers = McpToolAccess.toLayer(
  WorkstreamToolkit,
  Effect.gen(function* () {
    // Capture the application-owned adapter once; request scope stays per invocation.
    const backend = yield* WorkstreamToolsBackend;
    const available = Effect.gen(function* () {
      yield* requireMcpCapability("orchestration");
      return backend;
    });
    return {
      t3_workstreams_list: McpToolAccess.reads((input) =>
        Effect.flatMap(available, (service) => service.list(input)),
      ),
      t3_workstream_create: McpToolAccess.writes((input) =>
        Effect.flatMap(available, (service) => service.submit(input)),
      ),
      t3_thread_workstream_set: McpToolAccess.writesThreads(
        (input) => [ThreadId.make(input.request.thread.thread_id)],
        (input) => Effect.flatMap(available, (service) => service.submit(input)),
      ),
      t3_thread_workstream_read: McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const scope = yield* requireMcpCapability("orchestration");
          if (input.thread.environment_id !== scope.environmentId)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "foreign_thread: use the server that owns this thread.",
            });
          return yield* (yield* available).read(input);
        }),
      ),
      t3_workstream_operation_status: McpToolAccess.reads((input) =>
        Effect.flatMap(available, (service) =>
          service.read(
            input.operation_id === undefined
              ? { open: true }
              : { operation_id: input.operation_id },
          ),
        ),
      ),
      t3_workstreams_status: McpToolAccess.reads(() =>
        Effect.flatMap(available, (service) => service.setupStatus()),
      ),
    };
  }),
);

/** Capture the application-owned service shared with HTTP; never construct a second cache. */
export const backendLayer = Layer.effect(
  WorkstreamToolsBackend,
  Effect.gen(function* () {
    const operations = yield* WorkstreamOperations.WorkstreamOperations;
    const gateway = yield* WorkstreamGateway.WorkstreamGateway;
    const unavailable = () =>
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          "Workstreams are unavailable. Read t3_workstreams_status for setup and repair steps; retain the operation ID on retry.",
      });
    return WorkstreamToolsBackend.of({
      list: (input) => gateway.readMetadata(input).pipe(Effect.mapError(unavailable)),
      submit: (input) =>
        operations.submit(input).pipe(
          Effect.catchTags({
            OperationConflict: (error) =>
              Effect.fail({
                code: error.code,
                ...(error.open_operation_id === undefined
                  ? {}
                  : { open_operation_id: error.open_operation_id }),
              }),
            OperationInternalError: () => Effect.fail(unavailable()),
          }),
        ),
      read: (input) => operations.read(input),
      setupStatus: () => operations.setupStatus(),
    });
  }),
);

const nativeFailure = (cause: unknown) =>
  new OrchestratorMcpFailure({
    code:
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      ["not_granted", "forbidden", "fenced"].includes(String(cause.code))
        ? "capability_denied"
        : "orchestration_error",
    message: `Native Workstreams peer request refused${typeof cause === "object" && cause !== null && "code" in cause ? ` (${String(cause.code)})` : ""}.`,
  });
/** The domain guard checks the authenticated session binding on every call, including reads. */
export const nativeHomeHandlers = McpToolAccess.toLayer(
  NativeHomeToolkit,
  Effect.gen(function* () {
    const service = yield* NativeHomeTools.HomeTools;
    const home = yield* NativeHome;
    const map = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError(nativeFailure));
    const refusal = <A>(effect: Effect.Effect<A, NativeSession.RegistryError>) =>
      effect.pipe(
        Effect.catch((error) => {
          const decoded = decodeOptionWorkstreamsNativeRefusal(
            error.code === "home_route_required"
              ? { code: error.code, home_environment_id: home.home_environment_id }
              : { code: error.code },
          );
          return Option.isSome(decoded)
            ? Effect.succeed(decoded.value)
            : Effect.fail(nativeFailure(error));
        }),
      );
    return {
      jones_workstreams_home_context: McpToolAccess.reads(() => map(service.context())),
      jones_workstreams_home_bind: McpToolAccess.writes((input) => map(service.bind(input)), {
        linkedCallers: "allowed",
      }),
      jones_workstreams_home_command: McpToolAccess.writes(
        (input) => refusal(service.command(input)),
        { linkedCallers: "allowed" },
      ),
      jones_workstreams_home_operation: McpToolAccess.writes(
        (input) => refusal(service.operation(input)),
        { linkedCallers: "allowed" },
      ),
      jones_workstreams_home_receipts: McpToolAccess.reads((input) => map(service.receipts(input))),
      jones_workstreams_home_read: McpToolAccess.reads((input) =>
        decodeWorkstreamsNativeHomeRead(input).pipe(
          Effect.flatMap((valid) => service.read(valid)),
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))),
          Effect.mapError(nativeFailure),
        ),
      ),
    };
  }),
);
export const nativeSourceHandlers = McpToolAccess.toLayer(
  NativeSourceToolkit,
  Effect.gen(function* () {
    const service = yield* NativeSourceTools.SourceTools;
    const map = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError(nativeFailure));
    return {
      jones_workstreams_source_context: McpToolAccess.reads(() => map(service.context())),
      jones_workstreams_source_attest: McpToolAccess.reads((input) => map(service.attest(input))),
      jones_workstreams_source_settle: McpToolAccess.writes((input) => map(service.settle(input)), {
        linkedCallers: "allowed",
      }),
      jones_workstreams_source_settle_lookup: McpToolAccess.reads((input) =>
        map(service.lookup(input)),
      ),
    };
  }),
);

const decodeOptionWorkstreamsNativeRefusal = Schema.decodeUnknownOption(
  NativeContracts.WorkstreamsNativeRefusal,
);
const decodeWorkstreamsNativeHomeRead = Schema.decodeUnknownEffect(WorkstreamsNativeHomeRead);
