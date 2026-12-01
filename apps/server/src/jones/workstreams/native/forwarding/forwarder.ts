import * as Crypto from "effect/Crypto";
import { workstreamChildId } from "../../operations/childIds.ts";
import * as BindingStore from "../store/bindingStore.ts";
import * as Native from "@t3tools/contracts/jones/workstreamsNative";
import {
  WorkstreamCommand,
  WorkstreamReceipt,
  WorkstreamReferenceDetail,
  WorkstreamMembershipPage,
} from "@t3tools/contracts";
import {
  WorkstreamOperationResult,
  type WorkstreamOperationRequest,
} from "@t3tools/contracts/jones/workstreamOperations";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Store from "../store/operationStore.ts";
import * as Recorded from "../runtime/recordedCaller.ts";
import * as Session from "../registry/session.ts";
import { currentBinding, bindingTarget, assertBinding } from "./bindingState.ts";
import { WorkstreamsHomeClient, HomeClientError } from "./homeClient.ts";
import { Relay, type RelayAdmission } from "./relay.ts";
import { digest } from "./homeTools.ts";
import { canonicalJson } from "../../operations/encoding.ts";
export class ForwardPending extends Schema.TaggedError<ForwardPending>()(
  "WorkstreamsForwardPending",
  { operation_id: Schema.String, code: Schema.String },
) {}
export class Forwarder extends Context.Service<
  Forwarder,
  {
    readonly operation: (
      request: WorkstreamOperationRequest,
    ) => Effect.Effect<
      WorkstreamOperationResult,
      Session.RegistryError | HomeClientError | ForwardPending
    >;
    readonly command: (input: {
      readonly body: string;
      readonly origin: Native.WorkstreamsNativeRelay["origin"];
    }) => Effect.Effect<
      WorkstreamReceipt,
      Session.RegistryError | HomeClientError | ForwardPending
    >;
    readonly reconcile: (
      id: string,
    ) => Effect.Effect<
      WorkstreamOperationResult | WorkstreamReceipt,
      Session.RegistryError | HomeClientError | ForwardPending
    >;
  }
>()("t3/jones/workstreams/native/forwarding/forwarder") {}
const Stored = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("command"), input: Native.WorkstreamsNativeHomeCommand }),
  Schema.Struct({
    kind: Schema.Literal("operation"),
    input: Native.WorkstreamsNativeHomeOperation,
  }),
]);
const failed = () => new Session.RegistryError({ code: "unavailable" });
export const layer = Layer.effect(
  Forwarder,
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const bindings = yield* BindingStore.BindingStore;
    const readBinding = currentBinding.pipe(
      Effect.provideService(BindingStore.BindingStore, bindings),
    );
    const store = yield* Store.OperationStore,
      sql = yield* SqlClient.SqlClient,
      relay = yield* Relay,
      client = yield* WorkstreamsHomeClient,
      callers = yield* Recorded.RecordedCallers;
    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const decode = (row: Store.Operation) =>
      decodeStoredRequestJson(row.request_body).pipe(Effect.mapError(failed));
    const authorize = Effect.fn("Forwarder.authorize")(function* (row: Store.Operation) {
      if (!row.recorded_caller) return yield* new Session.RegistryError({ code: "not_granted" });
      const original = yield* callers
        .readmitRecorded(row.recorded_caller)
        .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
      yield* original
        .check("workstreams:write", row.thread_id)
        .pipe(Effect.mapError(() => new Session.RegistryError({ code: "not_granted" })));
      const current = yield* assertBinding(bindingTarget(row.destination)).pipe(
        Effect.provideService(BindingStore.BindingStore, bindings),
      );
      if (canonicalJson(row.destination) !== canonicalJson({ ...current, state: undefined }))
        return yield* new Session.RegistryError({ code: "generation_mismatch" });
      return (
        row.recorded_caller.ceiling.limits ?? {
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
        }
      );
    });
    const dispatch = Effect.fn("Forwarder.dispatch")(function* (
      row: Store.Operation,
      lookupFirst: boolean,
    ) {
      const limits = yield* authorize(row),
        saved = yield* decode(row);
      if (
        row.result_body &&
        !["accepted", "dispatching", "in_progress", "reconciling"].includes(row.state)
      )
        return yield* decodeOutcomeJson(row.result_body).pipe(Effect.mapError(failed));
      const target = saved.input.expected_home;
      // Rechecking the original target never changes it and never upgrades its generation.
      yield* client.context(target, limits);
      if (lookupFirst) {
        const lookups = yield* client.receipts(target, limits, {
          command_ids: row.child_command_ids,
        });
        if (
          lookups.length !== row.child_command_ids.length ||
          lookups.some(
            (x) =>
              x.kind === "unknown" ||
              (x.kind === "proven_absent" &&
                x.witness.server_generation !== row.destination.home_generation),
          )
        )
          return yield* new ForwardPending({
            operation_id: row.operation_id,
            code: "receipt_unknown",
          });
        if (
          lookups.some(
            (item, index) =>
              item.kind === "present" &&
              (item.receipt.command_id !== row.child_command_ids[index] ||
                item.receipt.owner_id !== row.destination.owner_id ||
                item.receipt.actor.principal_id !== row.destination.principal_id ||
                item.receipt.server_generation !== row.destination.home_generation),
          )
        )
          return yield* new ForwardPending({
            operation_id: row.operation_id,
            code: "receipt_mismatch",
          });
        if (saved.kind === "command" && lookups[0]?.kind === "present") {
          const receipt = lookups[0].receipt;
          if (
            receipt.command_id !== row.operation_id ||
            receipt.request_sha256 !== saved.input.body_sha256 ||
            receipt.owner_id !== row.destination.owner_id ||
            receipt.actor.principal_id !== row.destination.principal_id ||
            receipt.server_generation !== row.destination.home_generation
          )
            return yield* new ForwardPending({
              operation_id: row.operation_id,
              code: "receipt_mismatch",
            });
          yield* authorize(row);
          yield* store
            .advance(
              row.operation_id,
              row.state,
              receipt.state === "committed"
                ? "committed"
                : receipt.state === "rejected"
                  ? "rejected"
                  : "in_progress",
              yield* now,
              null,
              canonicalJson(receipt),
            )
            .pipe(Effect.mapError(failed));
          return receipt;
        }
      }
      yield* authorize(row);
      const value = yield* saved.kind === "command"
        ? client.command(saved.input, limits)
        : client.operation(saved.input, limits);
      yield* authorize(row);
      const state =
        value.state === "pending" || value.state === "unresolved" ? "in_progress" : value.state;
      yield* store
        .advance(
          row.operation_id,
          row.state,
          state,
          yield* now,
          state === "in_progress" || state === "reconciling"
            ? DateTime.formatIso(DateTime.addDuration(DateTime.makeUnsafe(yield* now), 1000))
            : null,
          canonicalJson(value),
        )
        .pipe(Effect.mapError(failed));
      return value;
    });
    const execute = (row: Store.Operation, lookupFirst: boolean) =>
      dispatch(row, lookupFirst).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const current = yield* store.read(row.operation_id).pipe(Effect.mapError(failed));
            if (
              current?.result_body &&
              !["accepted", "dispatching", "in_progress", "reconciling"].includes(current.state)
            ) {
              yield* authorize(current);
              return yield* decodeOutcomeJson(current.result_body).pipe(Effect.mapError(failed));
            }
            if (current && ["dispatching", "in_progress", "reconciling"].includes(current.state))
              yield* store
                .advance(row.operation_id, current.state, "reconciling", yield* now, null)
                .pipe(Effect.mapError(failed));
            return yield* new ForwardPending({
              operation_id: row.operation_id,
              code: "code" in error ? String(error.code) : "unknown_effect",
            });
          }),
        ),
      );
    const accept = Effect.fn("Forwarder.accept")(function* (
      saved: typeof Stored.Type,
      admission: RelayAdmission,
      id: string,
      request: WorkstreamOperationRequest | null,
      thread: { readonly environment_id: string; readonly thread_id: string } | null,
    ) {
      const old = yield* store.read(id).pipe(Effect.mapError(failed));
      if (old) {
        const previous = yield* decode(old);
        const same =
          previous.kind === "command"
            ? saved.kind === "command" && previous.input.body === saved.input.body
            : saved.kind === "operation" &&
              canonicalJson(previous.input.request) === canonicalJson(saved.input.request);
        if (!same || !Recorded.sameRecordedCaller(old.recorded_caller, admission.recorded_caller))
          return yield* new Session.RegistryError({ code: "idempotency_conflict" });
        yield* authorize(old);
        if (
          old.result_body &&
          !["accepted", "dispatching", "in_progress", "reconciling"].includes(old.state)
        )
          return yield* decodeOutcomeJson(old.result_body).pipe(Effect.mapError(failed));
        return yield* execute(old, true);
      }
      const binding = yield* readBinding;
      // Before this probe succeeds there is no durable row and no deferred reconnect replay.
      const context = yield* client.context(bindingTarget(binding), admission.limits);
      if (
        context.principal_id !== binding.principal_id ||
        !context.capabilities.permissions.includes("workstreams:write")
      )
        return yield* new Session.RegistryError({ code: "not_granted" });
      const childIds =
        saved.kind === "command"
          ? [id]
          : yield* Effect.forEach(["reg", "ver", "mem", "cre"] as const, (kind) =>
              workstreamChildId({
                environment_id: saved.input.relay.source_environment_id,
                operation_id: id,
                request_sha256: saved.input.request_sha256,
                kind,
                attempt: 1,
              }).pipe(Effect.provideService(Crypto.Crypto, crypto), Effect.mapError(failed)),
            );
      const row = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* callers
              .readmitRecorded(admission.recorded_caller)
              .pipe(Effect.mapError(failed));
            yield* current
              .check("workstreams:write", thread?.thread_id ?? null)
              .pipe(Effect.mapError(failed));
            const accepted = yield* store
              .accept({
                operation_id: id,
                kind: saved.kind === "command" ? "command" : request!.kind,
                thread_environment_id: thread?.environment_id ?? null,
                thread_id: thread?.thread_id ?? null,
                origin: admission.relay.origin,
                destination: binding,
                child_command_ids: childIds,
                request_body: canonicalJson(saved),
                accepted_at: yield* now,
                recorded_caller: admission.recorded_caller,
              })
              .pipe(Effect.mapError(failed));
            return yield* store
              .advance(id, accepted.state, "dispatching", yield* now, null)
              .pipe(Effect.mapError(failed));
          }),
        )
        .pipe(Effect.mapError(failed));
      return yield* execute(row, false);
    });
    return Forwarder.of({
      operation: Effect.fn("forwarder.operation")((request) =>
        Effect.gen(function* () {
          const admission = yield* relay.admit(
              request.origin,
              request.kind === "set_primary" ? request.thread : null,
            ),
            binding = yield* readBinding;
          const result = yield* accept(
            {
              kind: "operation",
              input: {
                expected_home: bindingTarget(binding),
                relay: admission.relay,
                request,
                request_sha256: digest(canonicalJson(request)),
                ...(admission.evidence ? { evidence: admission.evidence } : {}),
              },
            },
            admission,
            request.operation_id,
            request,
            request.kind === "set_primary" ? request.thread : null,
          );
          return yield* decodeWorkstreamOperationResult(result).pipe(Effect.mapError(failed));
        }),
      ),
      command: Effect.fn("forwarder.command")((input) =>
        Effect.gen(function* () {
          const command = yield* decodeJsonWorkstreamCommand(input.body).pipe(
            Effect.mapError(failed),
          );
          let admission = yield* relay.admit(input.origin, null);
          const binding = yield* readBinding,
            target = bindingTarget(binding),
            action = command.action;
          let identity = action.operation === "register_reference" ? action.identity : undefined;
          let referenceId = "native_reference_id" in action ? action.native_reference_id : null;
          if ("membership_id" in action || "source_membership_id" in action) {
            const workstreamId =
              "workstream_id" in action ? action.workstream_id : action.source_workstream_id;
            const membershipId =
              "membership_id" in action ? action.membership_id : action.source_membership_id;
            let cursor: string | null = null;
            do {
              const page: typeof WorkstreamMembershipPage.Type =
                yield* decodeWorkstreamMembershipPage(
                  yield* client.read(target, admission.limits, {
                    route: "memberships",
                    params: {
                      workstream_id: workstreamId,
                      limit: 100,
                      ...(cursor ? { cursor } : {}),
                    },
                  }),
                ).pipe(Effect.mapError(failed));
              const membership = page.items.find((m) => m.membership_id === membershipId);
              if (membership) {
                referenceId = membership.native_reference_id;
                break;
              }
              cursor = page.next_cursor;
            } while (cursor);
          }
          if (referenceId) {
            const detail = yield* decodeWorkstreamReferenceDetail(
              yield* client.read(target, admission.limits, {
                route: "reference",
                params: { native_reference_id: referenceId },
              }),
            ).pipe(Effect.mapError(failed));
            identity = detail.reference.identity;
          }
          const thread =
            identity?.provider === "t3"
              ? { environment_id: identity.source_instance_id, thread_id: identity.native_id }
              : null;
          if (thread) admission = yield* relay.admit(input.origin, thread);
          const id = command.command_id;
          const result = yield* accept(
            {
              kind: "command",
              input: {
                expected_home: target,
                relay: admission.relay,
                body: input.body,
                body_sha256: digest(input.body),
              },
            },
            admission,
            id,
            null,
            thread,
          );
          return yield* decodeWorkstreamReceipt(result).pipe(Effect.mapError(failed));
        }),
      ),
      reconcile: Effect.fn("forwarder.reconcile")((id) =>
        Effect.gen(function* () {
          const row = yield* store.read(id).pipe(Effect.mapError(failed));
          if (!row) return yield* new Session.RegistryError({ code: "not_found" });
          const current = yield* callers.captureCaller().pipe(Effect.mapError(failed));
          if (!Recorded.sameRecordedCaller(row.recorded_caller, current))
            return yield* new Session.RegistryError({ code: "not_granted" });
          yield* authorize(row);
          if (
            row.result_body &&
            !["accepted", "dispatching", "in_progress", "reconciling"].includes(row.state)
          )
            return yield* decodeOutcomeJson(row.result_body).pipe(Effect.mapError(failed));
          return yield* execute(row, true);
        }),
      ),
    });
  }),
);

const decodeStoredRequestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Stored));
const decodeOutcomeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([WorkstreamReceipt, WorkstreamOperationResult])),
);
const decodeWorkstreamOperationResult = Schema.decodeUnknownEffect(WorkstreamOperationResult);
const decodeJsonWorkstreamCommand = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WorkstreamCommand),
);
const decodeWorkstreamMembershipPage = Schema.decodeUnknownEffect(WorkstreamMembershipPage);
const decodeWorkstreamReferenceDetail = Schema.decodeUnknownEffect(WorkstreamReferenceDetail);
const decodeWorkstreamReceipt = Schema.decodeUnknownEffect(WorkstreamReceipt);
