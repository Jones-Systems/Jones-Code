import * as Placements from "../registry/placements.ts";
import * as Crypto from "effect/Crypto";
import * as Option from "effect/Option";
// @effect-diagnostics nodeBuiltinImport:off -- Exact accepted request-byte digests; no external I/O in the home transaction.
import * as NodeCrypto from "node:crypto";
import * as Wire from "@t3tools/contracts";
import * as Native from "@t3tools/contracts/jones/workstreamsNative";
import { WorkstreamsNativeHomeRead } from "@t3tools/contracts/jones/workstreamsNativeRead";
import {
  WorkstreamOperationResult,
  WorkstreamOperationChild,
} from "@t3tools/contracts/jones/workstreamOperations";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { NativeHome } from "../mode/authorityMode.ts";
import * as Registry from "../registry/service.ts";
import * as Local from "../registry/localTransport.ts";
import * as Store from "../store/registryStore.ts";
import * as Database from "../store/sql.ts";
import * as Operations from "../store/operationStore.ts";
import * as Bindings from "../store/bindingStore.ts";
import * as Session from "../registry/session.ts";
import { validateAttestation } from "../providers/localAttestation.ts";
import { workstreamChildId } from "../../operations/childIds.ts";
import { canonicalJson } from "../../operations/encoding.ts";
import { Guard, assertTarget, targetOf } from "./guard.ts";
export const digest = (body: string) => NodeCrypto.createHash("sha256").update(body).digest("hex");
export class HomeTools extends Context.Service<
  HomeTools,
  {
    readonly context: () => Effect.Effect<
      typeof Native.WorkstreamsNativeHomeContext.Type,
      Session.RegistryError
    >;
    readonly bind: (
      input: typeof Native.WorkstreamsNativeHomeBindRequest.Type,
    ) => Effect.Effect<typeof Native.WorkstreamsNativeHomeBindResult.Type, Session.RegistryError>;
    readonly command: (
      input: Native.WorkstreamsNativeHomeCommand,
    ) => Effect.Effect<Wire.WorkstreamReceipt, Session.RegistryError>;
    readonly operation: (
      input: Native.WorkstreamsNativeHomeOperation,
    ) => Effect.Effect<WorkstreamOperationResult, Session.RegistryError>;
    readonly receipts: (
      input: typeof Native.WorkstreamsNativeHomeReceiptRequest.Type,
    ) => Effect.Effect<readonly Native.WorkstreamsNativeReceiptLookup[], Session.RegistryError>;
    readonly read: (
      input: WorkstreamsNativeHomeRead,
    ) => Effect.Effect<unknown, Session.RegistryError>;
  }
>()("t3/jones/workstreams/native/forwarding/homeTools") {}
const failure = (cause: unknown) =>
  isRegistryError(cause) ? cause : new Session.RegistryError({ code: "unavailable", cause });
export const layer = Layer.effect(
  HomeTools,
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const home = yield* NativeHome,
      guard = yield* Guard,
      registry = yield* Registry.Registry,
      local = yield* Effect.serviceOption(Local.LocalTransport),
      placements = yield* Effect.serviceOption(Placements.Placements),
      store = yield* Store.RegistryStore,
      db = yield* Database.NativeSql,
      operations = yield* Operations.OperationStore,
      bindings = yield* Bindings.BindingStore;
    const atomic = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      db.transaction(home, effect).pipe(Effect.mapError(failure));
    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const capabilities = (
      context: Wire.WorkstreamReadContext,
      permissions: (typeof Wire.WorkstreamOwnerGrant.Type)["permissions"],
    ): Wire.WorkstreamCapabilities => ({
      contract_family: Wire.WORKSTREAM_CONTRACT_FAMILY,
      contract_version: Wire.WORKSTREAM_CONTRACT_VERSION,
      manifest_sha256: Wire.WORKSTREAM_CONTRACT_MANIFEST_SHA256,
      context,
      permissions,
      max_request_bytes: 32768,
      max_response_bytes: 1048576,
      max_json_depth: 10,
      max_page_items: 100,
      max_pr_response_bytes: 262144,
      max_pr_request_seconds: 15,
      cursor_ttl_seconds: 900,
    });
    const command = Effect.fn("NativeHomeTools.command")(
      (input: Native.WorkstreamsNativeHomeCommand) =>
        atomic(
          Effect.gen(function* () {
            const valid = yield* decodeWorkstreamsNativeHomeCommand(input).pipe(
              Effect.mapError(failure),
            );
            const admitted = yield* guard.authorize("workstreams:write", valid.relay);
            yield* assertTarget(valid.expected_home, targetOf(home));
            if (digest(valid.body) !== valid.body_sha256)
              return yield* new Session.RegistryError({ code: "idempotency_conflict" });
            const cmd = yield* decodeJsonWorkstreamCommand(valid.body).pipe(
              Effect.mapError(failure),
            );
            const snapshot = yield* registry.snapshot(admitted.caller, "workstreams:write");
            const action = cmd.action;
            let identity: typeof Wire.WorkstreamNativeIdentity.Type | undefined;
            if (action.operation === "register_reference") identity = action.identity;
            else if ("native_reference_id" in action)
              identity = snapshot.state.references.get(action.native_reference_id)?.identity;
            else if ("membership_id" in action || "source_membership_id" in action) {
              const membership = snapshot.state.memberships.get(
                "membership_id" in action ? action.membership_id : action.source_membership_id,
              );
              identity = membership
                ? snapshot.state.references.get(membership.native_reference_id)?.identity
                : undefined;
            }
            if (
              identity?.provider === "t3" &&
              identity.source_instance_id !== admitted.caller.source_environment_id
            )
              return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
            // A linked origin can use Route S only through the supplied-evidence operation, never raw metadata.
            if (valid.relay.linked_origin_environment_id !== null)
              return yield* new Session.RegistryError({ code: "home_route_required" });
            const accepted = yield* registry.submit(admitted.caller, valid.body);
            // Raw external commands remain pending; the existing durable effect runner owns their I/O.
            return accepted.receipt;
          }),
        ),
    );
    const operation = Effect.fn("NativeHomeTools.operation")(
      (input: Native.WorkstreamsNativeHomeOperation) =>
        atomic(
          Effect.gen(function* () {
            const valid = yield* decodeWorkstreamsNativeHomeOperation(input).pipe(
              Effect.mapError(failure),
            );
            const admitted = yield* guard.authorize("workstreams:write", valid.relay);
            yield* assertTarget(valid.expected_home, targetOf(home));
            const request = valid.request,
              body = canonicalJson(request);
            if (
              digest(body) !== valid.request_sha256 ||
              canonicalJson(request.origin) !== canonicalJson(valid.relay.origin)
            )
              return yield* new Session.RegistryError({ code: "idempotency_conflict" });
            const target = request.kind === "set_primary" ? request.target : request.registry;
            if (
              target.registry_id !== home.registry_instance_id ||
              target.owner_id !== home.owner_id
            )
              return yield* new Session.RegistryError({ code: "registry_mismatch" });
            if (
              request.kind === "set_primary" &&
              request.thread.environment_id !== admitted.caller.source_environment_id
            )
              return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
            if (request.kind !== "set_primary" && valid.relay.linked_origin_environment_id !== null)
              return yield* new Session.RegistryError({ code: "home_route_required" });
            // The home's receipt record is owned by its own singleton; the encrypted request also pins the admitted peer principal.
            const retained = canonicalJson({
              input: valid,
              principal_id: admitted.caller.principal_id,
            });
            const old = yield* operations.read(request.operation_id);
            if (old) {
              if (old.request_body !== retained)
                return yield* new Session.RegistryError({ code: "idempotency_conflict" });
              if (!old.result_body)
                return yield* new Session.RegistryError({ code: "unknown_effect" });
              return yield* decodeJsonWorkstreamOperationResult(old.result_body).pipe(
                Effect.mapError(failure),
              );
            }
            const homeBinding = yield* bindings.read();
            if (!homeBinding || homeBinding.state !== "active")
              return yield* new Session.RegistryError({ code: "not_granted" });
            const ids = {
              reg: yield* workstreamChildId({
                environment_id: valid.relay.source_environment_id,
                operation_id: request.operation_id,
                request_sha256: valid.request_sha256,
                kind: "reg",
                attempt: 1,
              }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
              ver: yield* workstreamChildId({
                environment_id: valid.relay.source_environment_id,
                operation_id: request.operation_id,
                request_sha256: valid.request_sha256,
                kind: "ver",
                attempt: 1,
              }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
              mem: yield* workstreamChildId({
                environment_id: valid.relay.source_environment_id,
                operation_id: request.operation_id,
                request_sha256: valid.request_sha256,
                kind: "mem",
                attempt: 1,
              }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
              cre: yield* workstreamChildId({
                environment_id: valid.relay.source_environment_id,
                operation_id: request.operation_id,
                request_sha256: valid.request_sha256,
                kind: "cre",
                attempt: 1,
              }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
            };
            const at = yield* now;
            yield* operations.accept({
              operation_id: request.operation_id,
              kind: request.kind,
              thread_environment_id:
                request.kind === "set_primary" ? request.thread.environment_id : null,
              thread_id: request.kind === "set_primary" ? request.thread.thread_id : null,
              origin: request.origin,
              destination: homeBinding,
              child_command_ids: Object.values(ids),
              request_body: retained,
              accepted_at: at,
            });
            const children: (typeof WorkstreamOperationChild.Type)[] = [];
            let snapshot = yield* registry.snapshot(admitted.caller, "workstreams:write");
            const submit = Effect.fn("NativeHomeTools.child")(function* (
              id: string,
              action: typeof Wire.WorkstreamAction.Type,
            ) {
              const bytes = canonicalJson({
                command_id: id,
                expected_server_generation: home.server_generation,
                expected_registry_version: snapshot.context.registry_version,
                action,
              });
              const result = yield* registry.submit(admitted.caller, bytes);
              let receipt = result.receipt;
              if (result.intent) {
                if (action.operation !== "verify_reference" || !valid.evidence)
                  return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
                const evidence = yield* validateAttestation(
                  valid.evidence.request,
                  valid.evidence,
                ).pipe(Effect.mapError(failure));
                const reference = result.intent.reference;
                if (
                  evidence.state !== "attested" ||
                  evidence.request.owner_id !== home.owner_id ||
                  evidence.request.principal_id !== admitted.caller.principal_id ||
                  canonicalJson(evidence.request.identity) !== canonicalJson(reference.identity) ||
                  evidence.request.identity.source_instance_id !==
                    admitted.caller.source_environment_id ||
                  result.intent.source_binding.authority_namespace !==
                    evidence.request.expected_authority_namespace ||
                  result.intent.source_binding.store_generation !==
                    evidence.request.expected_store_generation
                )
                  return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
                receipt = yield* registry.complete(result.intent, {
                  registration: {
                    state: "attested",
                    attestation_version: reference.registration.attestation_version + 1,
                    attested_at: evidence.attested_at,
                    expires_at: evidence.expires_at,
                    evidence: evidence.attestation,
                  },
                });
              }
              children.push({
                command_id: id,
                operation: action.operation,
                outcome:
                  receipt.state === "committed"
                    ? "committed"
                    : receipt.state === "rejected"
                      ? "rejected"
                      : "pending",
              });
              if (receipt.state !== "committed")
                return yield* new Session.RegistryError({ code: "registry_rejected" });
              snapshot = yield* registry.snapshot(admitted.caller, "workstreams:write");
              return receipt;
            });
            let observed: WorkstreamOperationResult["observed"] = null;
            let state: "committed" | "already_satisfied" | "conflict" = "committed";
            let workstreamId: string | null = null,
              membershipId: string | null = null;
            if (request.kind === "create_workstream") {
              const receipt = yield* submit(ids.cre, {
                operation: "create_workstream",
                ...request.workstream,
              });
              workstreamId = receipt.effects.workstream_versions[0]?.workstream_id ?? null;
            } else {
              const identity = valid.evidence?.request.identity;
              if (
                !identity ||
                identity.native_id !== request.thread.thread_id ||
                identity.source_instance_id !== request.thread.environment_id
              )
                return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
              // Validate fresh source evidence even for no-op/precondition results; there is no callback.
              const evidence = yield* validateAttestation(
                valid.evidence!.request,
                valid.evidence,
              ).pipe(Effect.mapError(failure));
              const sourceBinding = (yield* store.listPlain(home, "source_bindings"))
                .filter(
                  (b) =>
                    b.provider === "t3" && b.source_instance_id === request.thread.environment_id,
                )
                .toSorted((a, b) => Number(b.binding_version) - Number(a.binding_version))[0];
              if (
                evidence.state !== "attested" ||
                evidence.request.owner_id !== home.owner_id ||
                evidence.request.principal_id !== admitted.caller.principal_id ||
                !sourceBinding ||
                sourceBinding.state !== "active" ||
                Number(sourceBinding.binding_version) !== admitted.caller.binding_version ||
                sourceBinding.authority_namespace !==
                  evidence.request.expected_authority_namespace ||
                Number(sourceBinding.store_generation) !==
                  evidence.request.expected_store_generation
              )
                return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
              let reference = [...snapshot.state.references.values()].find(
                (r) => canonicalJson(r.identity) === canonicalJson(identity),
              );
              const primary = reference
                ? [...snapshot.state.memberships.values()].find(
                    (m) =>
                      m.native_reference_id === reference!.native_reference_id &&
                      m.kind === "primary" &&
                      m.closed === null,
                  )
                : undefined;
              observed = primary
                ? {
                    kind: "primary",
                    workstream_id: primary.workstream_id,
                    name: snapshot.state.workstreams.get(primary.workstream_id)!.name,
                  }
                : { kind: "unassigned" };
              const matches =
                request.expected.kind === "primary"
                  ? primary?.workstream_id === request.expected.workstream_id
                  : request.expected.kind === "any" || !primary;
              const satisfied =
                request.target.kind === "unassigned"
                  ? !primary
                  : primary?.workstream_id === request.target.workstream_id;
              if (!matches) state = "conflict";
              else if (satisfied) state = "already_satisfied";
              else {
                if (!reference) {
                  const registered = yield* submit(ids.reg, {
                    operation: "register_reference",
                    identity,
                    pr_locator: null,
                  });
                  reference = snapshot.state.references.get(
                    registered.effects.native_reference_id!,
                  );
                }
                if (!reference)
                  return yield* new Session.RegistryError({ code: "identity_conflict" });
                yield* submit(ids.ver, {
                  operation: "verify_reference",
                  native_reference_id: reference.native_reference_id,
                  expected_attestation_version: reference.registration.attestation_version,
                });
                let action: typeof Wire.WorkstreamAction.Type;
                if (request.target.kind === "unassigned") {
                  if (!primary)
                    return yield* new Session.RegistryError({ code: "membership_conflict" });
                  action = {
                    operation: "remove_membership",
                    workstream_id: primary.workstream_id,
                    expected_version: snapshot.state.workstreams.get(primary.workstream_id)!
                      .version,
                    membership_id: primary.membership_id,
                  };
                } else {
                  const destination = snapshot.state.workstreams.get(request.target.workstream_id);
                  if (!destination)
                    return yield* new Session.RegistryError({ code: "workstream_not_found" });
                  action = primary
                    ? {
                        operation: "move_primary",
                        source_workstream_id: primary.workstream_id,
                        expected_source_version: snapshot.state.workstreams.get(
                          primary.workstream_id,
                        )!.version,
                        source_membership_id: primary.membership_id,
                        destination_workstream_id: destination.workstream_id,
                        expected_destination_version: destination.version,
                      }
                    : {
                        operation: [...snapshot.state.memberships.values()].some(
                          (m) =>
                            m.native_reference_id === reference!.native_reference_id &&
                            m.kind === "primary",
                        )
                          ? "reattach_primary"
                          : "attach_primary",
                        workstream_id: destination.workstream_id,
                        expected_version: destination.version,
                        native_reference_id: reference.native_reference_id,
                      };
                }
                const receipt = yield* submit(ids.mem, action);
                membershipId = receipt.effects.membership_ids[0] ?? null;
                workstreamId =
                  request.target.kind === "workstream" ? request.target.workstream_id : null;
              }
            }
            const result = yield* decodeWorkstreamOperationResult({
              contract: request.contract,
              operation_id: request.operation_id,
              origin: request.origin,
              kind: request.kind,
              request_sha256: valid.request_sha256,
              accepted_at: at,
              updated_at: at,
              observed,
              children,
              state,
              reason: state === "conflict" ? "precondition_failed" : null,
              poll_after_ms: null,
              detail: null,
              result:
                state === "committed"
                  ? {
                      workstream_id: workstreamId,
                      membership_id: membershipId,
                      registry_version: snapshot.context.registry_version,
                    }
                  : null,
            }).pipe(Effect.mapError(failure));
            yield* operations.advance(request.operation_id, "accepted", "dispatching", at, null);
            yield* operations.advance(
              request.operation_id,
              "dispatching",
              state,
              at,
              null,
              canonicalJson(result),
            );
            return result;
          }),
        ),
    );
    return HomeTools.of({
      command,
      operation,
      context: () =>
        atomic(
          Effect.gen(function* () {
            const value = yield* guard.authorize("workstreams:read", undefined, true);
            return {
              capabilities: capabilities(
                {
                  owner_id: home.owner_id,
                  server_generation: value.context.server_generation,
                  registry_version: value.context.registry_version,
                },
                value.grant.permissions,
              ),
              principal_id: value.caller.principal_id,
              grant_version: value.grant.grant_version,
              home_environment_id: home.home_environment_id,
            };
          }),
        ),
      bind: (input) =>
        atomic(
          Effect.gen(function* () {
            const value = yield* guard.authorize("workstreams:write", undefined, true);
            if (input.source.environment_id !== value.caller.source_environment_id)
              return yield* new Session.RegistryError({ code: "foreign_thread_claim" });
            const old = (yield* store.listPlain(home, "source_bindings"))
              .filter(
                (b) => b.provider === "t3" && b.source_instance_id === input.source.environment_id,
              )
              .toSorted((a, b) => Number(b.binding_version) - Number(a.binding_version))[0];
            if (
              old &&
              old.state === "active" &&
              old.authority_namespace === input.source.authority_namespace &&
              Number(old.store_generation) === input.source.store_generation
            )
              return {
                principal_id: value.caller.principal_id,
                binding_version: Number(old.binding_version),
              };
            if (old) return yield* new Session.RegistryError({ code: "generation_mismatch" });
            yield* store.appendPlain(
              { registry_instance_id: home.registry_instance_id, owner_id: home.owner_id },
              "source_bindings",
              {
                provider: "t3",
                source_instance_id: input.source.environment_id,
                authority_namespace: input.source.authority_namespace,
                store_generation: input.source.store_generation,
                binding_version: 1,
                state: "active",
              },
            );
            return { principal_id: value.caller.principal_id, binding_version: 1 };
          }),
        ),
      receipts: (input) =>
        atomic(
          Effect.gen(function* () {
            const valid = yield* decodeWorkstreamsNativeHomeReceiptRequest(input).pipe(
              Effect.mapError(failure),
            );
            const value = yield* guard.authorize("workstreams:read");
            return yield* Effect.forEach(valid.command_ids, (id) =>
              registry.lookup(value.caller, id, home.server_generation),
            );
          }),
        ),
      read: (input) =>
        atomic(
          Effect.gen(function* () {
            const valid = yield* decodeWorkstreamsNativeHomeRead(input).pipe(
              Effect.mapError(failure),
            );
            const value = yield* guard.authorize("workstreams:read");
            if (Option.isNone(local))
              return yield* new Session.RegistryError({ code: "unavailable" });
            const adapter = yield* local.value.forCaller(value.caller),
              transport = adapter.transport;
            const contract = {
              contractVersion: Wire.WORKSTREAM_CONTRACT_HEADER_VERSION,
              contractManifest: Wire.WORKSTREAM_CONTRACT_MANIFEST_SHA256,
            };
            const params = { limit: 100, ...valid.params, ...contract };
            switch (valid.route) {
              case "workstreams":
                return yield* transport.listWorkstreams(params);
              case "workstream":
                return yield* transport.getWorkstream({
                  ...contract,
                  workstreamId: valid.params.workstream_id,
                });
              case "references":
                return yield* transport.listReferences(params);
              case "reference":
                return yield* transport.getReference({
                  ...contract,
                  nativeReferenceId: valid.params.native_reference_id,
                });
              case "memberships":
                return yield* transport.listMemberships({
                  ...params,
                  workstreamId: valid.params.workstream_id,
                });
              case "declarations":
                return yield* transport.listDeclarations({
                  ...params,
                  workstreamId: valid.params.workstream_id,
                });
              case "edges":
                return yield* transport.listEdges({
                  ...params,
                  workstreamId: valid.params.workstream_id,
                });
              case "history":
                return yield* transport.listHistory({
                  ...params,
                  ...(valid.params.workstream_id
                    ? { workstreamId: valid.params.workstream_id }
                    : {}),
                });
              case "counts":
                return yield* adapter.gateway
                  .readRegistryCounts()
                  .pipe(Effect.map((value) => value.counts));
              case "appearance":
                return yield* transport.readAppearance!({
                  workstream_ids: valid.params.workstream_ids,
                });
              case "placements": {
                if (Option.isNone(placements))
                  return yield* new Session.RegistryError({ code: "unavailable" });
                return yield* placements.value.page(value.caller, {
                  identities: valid.params.identities,
                  limit: valid.params.limit ?? 100,
                  ...(valid.params.cursor ? { cursor: valid.params.cursor } : {}),
                });
              }
              default:
                return yield* new Session.RegistryError({ code: "unavailable" });
            }
          }),
        ),
    });
  }),
);

const isRegistryError = Schema.is(Session.RegistryError);
const decodeWorkstreamsNativeHomeCommand = Schema.decodeUnknownEffect(
  Native.WorkstreamsNativeHomeCommand,
);
const decodeJsonWorkstreamCommand = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Wire.WorkstreamCommand),
);
const decodeWorkstreamsNativeHomeOperation = Schema.decodeUnknownEffect(
  Native.WorkstreamsNativeHomeOperation,
);
const decodeJsonWorkstreamOperationResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WorkstreamOperationResult),
);
const decodeWorkstreamOperationResult = Schema.decodeUnknownEffect(WorkstreamOperationResult);
const decodeWorkstreamsNativeHomeReceiptRequest = Schema.decodeUnknownEffect(
  Native.WorkstreamsNativeHomeReceiptRequest,
);
const decodeWorkstreamsNativeHomeRead = Schema.decodeUnknownEffect(WorkstreamsNativeHomeRead);
