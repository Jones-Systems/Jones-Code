import * as Threads from "../../../../orchestration-v2/ThreadManagementService.ts";
import { canonicalJson } from "../../operations/encoding.ts";
import * as BindingStore from "../store/bindingStore.ts";
import * as Wire from "@t3tools/contracts";
import * as Native from "@t3tools/contracts/jones/workstreamsNative";
import type { WorkstreamOperationOrigin } from "@t3tools/contracts/jones/workstreamOperations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Mcp from "../../../../mcp/McpInvocationContext.ts";
import {
  readCaller,
  assertLiveCaller,
  assertTargetWithinLimits,
} from "../../../../mcp/threadAccess.ts";
import { assertSameLink } from "../../../../mcp/linkOrigin.ts";
import * as Boundary from "../runtime/admission.ts";
import * as Recorded from "../runtime/recordedCaller.ts";
import * as Source from "../providers/localAttestation.ts";
import * as Session from "../registry/session.ts";
import { NativeHome } from "../mode/authorityMode.ts";
import { PeerLinkAuthContext } from "./guard.ts";
import { currentBinding, bindingTarget } from "./bindingState.ts";
import type { PeerCallLimits } from "../../../../peer/PeerMcpClient.ts";
export interface RelayAdmission {
  readonly relay: Native.WorkstreamsNativeRelay;
  readonly limits: PeerCallLimits;
  readonly recorded_caller: Recorded.RecordedCallerV1;
  readonly evidence?: typeof Native.WorkstreamsNativeSuppliedAttestation.Type;
}
export class Relay extends Context.Service<
  Relay,
  {
    readonly admit: (
      origin: WorkstreamOperationOrigin,
      thread: { readonly environment_id: string; readonly thread_id: string } | null,
    ) => Effect.Effect<RelayAdmission, Session.RegistryError>;
  }
>()("t3/jones/workstreams/native/forwarding/relay") {}
export const layer = Layer.effect(
  Relay,
  Effect.gen(function* () {
    const threads = yield* Effect.serviceOption(Threads.ThreadManagementService);
    const bindings = yield* BindingStore.BindingStore;
    const readBinding = currentBinding.pipe(
      Effect.provideService(BindingStore.BindingStore, bindings),
    );
    const home = yield* NativeHome,
      boundary = yield* Boundary.CallerBoundary,
      callers = yield* Recorded.RecordedCallers,
      source = yield* Source.SourceAttestation;
    return Relay.of({
      admit: Effect.fn("WorkstreamsRelay.admit")(function* (origin, thread) {
        const binding = yield* readBinding;
        if (home.served_by_environment_id === binding.home_environment_id)
          return yield* new Session.RegistryError({ code: "home_route_required" });
        if (thread && thread.environment_id !== home.served_by_environment_id)
          return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
        const scope = yield* Effect.serviceOption(Mcp.McpInvocationContext);
        const linked = Option.isSome(scope) && scope.value.client?.linked === true;
        if (linked && !thread)
          return yield* new Session.RegistryError({ code: "home_route_required" });
        let limits: PeerCallLimits = {
          runtimeMode: "approval-required",
          interactionMode: "default",
        };
        let linkedOrigin: string | null = null;
        if (Option.isSome(scope)) {
          const invocation = scope.value;
          if (Option.isNone(threads))
            return yield* new Session.RegistryError({ code: "unavailable" });
          const caller = yield* readCaller().pipe(
            Effect.provideService(Threads.ThreadManagementService, threads.value),
            Effect.provideService(Mcp.McpInvocationContext, invocation),
            Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })),
          );
          if (caller.caller)
            yield* Effect.gen(function* () {
              yield* assertLiveCaller(caller);
            }).pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
          if (caller.limits.interactionMode === "plan" || invocation.client?.access === "read-only")
            return yield* new Session.RegistryError({ code: "not_granted" });
          limits = caller.limits;
          if (thread) {
            const target = yield* caller.threads
              .getThreadShell(Wire.ThreadId.make(thread.thread_id))
              .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
            if (!target || target.deletedAt !== null)
              return yield* new Session.RegistryError({ code: "thread_not_found" });
            yield* Effect.gen(function* () {
              yield* assertSameLink(caller, target);
            }).pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
            yield* assertTargetWithinLimits(caller.limits, target).pipe(
              Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })),
            );
          }
          // Attribution only. The source's original authenticated session remains in recorded_caller.
          if (linked) {
            const link = yield* Effect.serviceOption(PeerLinkAuthContext);
            if (Option.isNone(link) || link.value.session_id !== invocation.client?.sessionId)
              return yield* new Session.RegistryError({ code: "not_granted" });
            linkedOrigin = link.value.environment_id;
          }
        }
        const evidence = yield* boundary
          .current()
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
        if (canonicalJson(evidence.origin) !== canonicalJson(origin))
          return yield* new Session.RegistryError({ code: "not_granted" });
        yield* evidence
          .check("workstreams:write", thread?.thread_id ?? null)
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
        const record = yield* callers
          .captureCaller()
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
        const recovered = yield* callers
          .readmitRecorded(record)
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
        yield* recovered
          .check("workstreams:write", thread?.thread_id ?? null)
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
        let attested: typeof Native.WorkstreamsNativeSuppliedAttestation.Type | undefined;
        if (thread) {
          const target = bindingTarget(binding);
          const context = yield* source
            .context({ expected_home: target })
            .pipe(Effect.mapError(() => new Session.RegistryError({ code: "unavailable" })));
          if (
            context.state !== "ready" ||
            context.enrollment.source_instance_id !== home.served_by_environment_id ||
            context.enrollment.principal_id !== binding.principal_id
          )
            return yield* new Session.RegistryError({ code: "not_granted" });
          const result = yield* source
            .attest({
              expected_home: target,
              request: {
                owner_id: binding.owner_id,
                principal_id: binding.principal_id,
                identity: {
                  provider: "t3",
                  source_instance_id: home.served_by_environment_id,
                  resource_kind: "thread",
                  id_kind: "internal",
                  native_id: thread.thread_id,
                  account_provenance: { kind: "not_account_scoped" },
                },
                expected_authority_namespace: context.enrollment.authority_namespace,
                expected_store_generation: context.enrollment.store_generation,
              },
            })
            .pipe(Effect.mapError(() => new Session.RegistryError({ code: "unavailable" })));
          if (result.state !== "attested")
            return yield* new Session.RegistryError({ code: "thread_not_found" });
          attested = result;
        }
        return {
          relay: {
            source_environment_id: home.served_by_environment_id,
            origin,
            linked_origin_environment_id: linkedOrigin,
            hop: 1,
          },
          limits,
          recorded_caller: record,
          ...(attested ? { evidence: attested } : {}),
        };
      }),
    });
  }),
);
