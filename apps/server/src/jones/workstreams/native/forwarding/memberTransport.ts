import { canonicalJson } from "../../operations/encoding.ts";
import { WorkstreamsNativePlacementPage } from "@t3tools/contracts/jones/workstreamsNativePlacement";
import * as BindingStore from "../store/bindingStore.ts";
import * as Wire from "@t3tools/contracts";
import { WorkstreamsNativeHomeRead } from "@t3tools/contracts/jones/workstreamsNativeRead";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Gateway from "../../../../workstreams/WorkstreamGateway.ts";
import * as Boundary from "../runtime/admission.ts";
import { NativeHome } from "../mode/authorityMode.ts";
import { WorkstreamsHomeClient, HomeClientError } from "./homeClient.ts";
import { currentBinding, bindingTarget } from "./bindingState.ts";
import { Forwarder } from "./forwarder.ts";
export class MemberTransport extends Context.Service<
  MemberTransport,
  {
    readonly transport: Gateway.WorkstreamTransport;
    readonly readMetadata: (input?: {
      readonly limit?: number;
      readonly cursor?: string;
    }) => Effect.Effect<Wire.T3WorkstreamListResult, Gateway.WorkstreamTransportError>;
    readonly purge: () => void;
    readonly nativePlacements: (
      input: Wire.T3PlacementRequest,
    ) => Effect.Effect<WorkstreamsNativePlacementPage, Gateway.WorkstreamTransportError>;
  }
>()("t3/jones/workstreams/native/forwarding/memberTransport") {}
export const layer = Layer.effect(
  MemberTransport,
  Effect.gen(function* () {
    const bindings = yield* BindingStore.BindingStore;
    const readBinding = currentBinding.pipe(
      Effect.provideService(BindingStore.BindingStore, bindings),
    );
    const client = yield* WorkstreamsHomeClient,
      boundary = yield* Boundary.CallerBoundary,
      forwarder = yield* Forwarder,
      home = yield* NativeHome;
    const limits = {
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
    };
    const failure =
      (operation: string, effect: "no-effect" | "unknown-effect" = "no-effect") =>
      (cause: unknown) =>
        new Gateway.WorkstreamTransportError({
          operation,
          effect,
          detail: "Native home is unavailable.",
          cause,
        });
    const authorize = Effect.gen(function* () {
      const evidence = yield* boundary.current();
      yield* evidence.check("workstreams:read", null);
      const binding = yield* readBinding;
      if (binding.home_environment_id === home.served_by_environment_id)
        return yield* Effect.fail(
          new Gateway.WorkstreamTransportError({
            operation: "member",
            effect: "no-effect",
            detail: "Home cannot relay.",
          }),
        );
      return bindingTarget(binding);
    });
    const read = Effect.fn("memberTransport.read")(
      <S extends Schema.Decoder<unknown>>(input: WorkstreamsNativeHomeRead, schema: S) =>
        Effect.gen(function* () {
          const target = yield* authorize;
          yield* client.context(target, limits);
          return yield* Schema.decodeUnknownEffect(schema)(
            yield* client.read(target, limits, input),
          );
        }).pipe(Effect.mapError(failure(input.route))),
    );
    const page = (i: { limit: number; cursor?: string }) => ({
      limit: i.limit,
      ...(i.cursor ? { cursor: i.cursor } : {}),
    });
    const receipt = Effect.fn("memberTransport.receipt")((id: string) =>
      Effect.gen(function* () {
        const target = yield* authorize;
        yield* client.context(target, limits);
        const found = (yield* client.receipts(target, limits, { command_ids: [id] }))[0];
        if (!found || found.kind === "unknown")
          return yield* Effect.fail(
            new Gateway.WorkstreamTransportError({
              operation: "receipt",
              effect: "no-effect",
              detail: "Receipt outcome is unknown.",
            }),
          );
        return found;
      }).pipe(Effect.mapError(failure("receipt"))),
    );
    const submit = Effect.fn("memberTransport.submit")(
      (input: { body: string; command: Wire.WorkstreamCommand; idempotencyKey: string }) =>
        Effect.gen(function* () {
          const evidence = yield* boundary.current();
          if (input.command.command_id !== input.idempotencyKey)
            return yield* Effect.fail(
              new Gateway.WorkstreamTransportError({
                operation: "submit",
                effect: "no-effect",
                detail: "Command ID mismatch.",
              }),
            );
          return yield* forwarder.command({ body: input.body, origin: evidence.origin });
        }).pipe(Effect.mapError(failure("submit", "unknown-effect"))),
    );
    // Only complete live home pages enter this bounded, process-local cache.
    const cached = new Map<string, Wire.T3WorkstreamListResult>();
    let authorizationKey: string | null = null;
    const purge = () => {
      cached.clear();
      authorizationKey = null;
    };
    const readMetadata = Effect.fn("MemberTransport.readMetadata")(function* (
      input: { readonly limit?: number; readonly cursor?: string } = {},
    ) {
      const target = yield* authorize.pipe(
        Effect.tapError(() => Effect.sync(purge)),
        Effect.mapError(failure("list")),
      );
      const binding = yield* readBinding.pipe(
        Effect.tapError(() => Effect.sync(purge)),
        Effect.mapError(failure("list")),
      );
      const query = {
        limit: input.limit ?? 100,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      };
      const key = canonicalJson({ binding, query });
      const live = yield* Effect.gen(function* () {
        const context = yield* client.context(target, limits);
        if (
          context.principal_id !== binding.principal_id ||
          !context.capabilities.permissions.includes("workstreams:read")
        )
          return yield* new HomeClientError({ code: "not_granted", dispatched: false });
        const nextAuthorization = canonicalJson({
          target,
          principal: context.principal_id,
          grant: context.grant_version,
          permissions: context.capabilities.permissions,
        });
        if (authorizationKey !== null && authorizationKey !== nextAuthorization) cached.clear();
        authorizationKey = nextAuthorization;
        const page = yield* decodeWorkstreamPage(
          yield* client.read(target, limits, { route: "workstreams", params: query }),
        ).pipe(
          Effect.mapError(
            () => new HomeClientError({ code: "invalid_response", dispatched: false }),
          ),
        );
        if (
          page.context.owner_id !== binding.owner_id ||
          page.context.server_generation !== binding.home_generation ||
          page.items.length > query.limit ||
          page.items.some((w) => w.owner_id !== binding.owner_id)
        )
          return yield* new HomeClientError({ code: "invalid_response", dispatched: false });
        return yield* decodeT3WorkstreamListResult({
          binding: {
            registryId: home.canonical_origin,
            ownerId: binding.owner_id,
            principalId: binding.principal_id,
            authorizationRevision: context.grant_version,
            serverGeneration: binding.home_generation,
            registryVersion: context.capabilities.context.registry_version,
            permissions: context.capabilities.permissions,
            contractVersion: Wire.WORKSTREAM_CONTRACT_HEADER_VERSION,
            contractManifest: Wire.WORKSTREAM_CONTRACT_MANIFEST_SHA256,
          },
          items: page.items.map((w) => ({
            workstreamId: w.workstream_id,
            name: w.name,
            lifecycle: w.lifecycle,
            progress: w.progress,
            delivery: w.delivery,
            freshness: w.freshness,
            sortOrder: w.sort_order,
            version: w.version,
            updatedAt: w.updated_at,
          })),
          nextCursor: page.next_cursor,
          source: "live",
          stale: false,
        }).pipe(
          Effect.mapError(
            () => new HomeClientError({ code: "invalid_response", dispatched: false }),
          ),
        );
      }).pipe(Effect.result);
      if (live._tag === "Success") {
        cached.delete(key);
        cached.set(key, live.success);
        while (cached.size > 100) cached.delete(cached.keys().next().value!);
        return live.success;
      }
      if (
        ![
          "home_unreachable",
          "home_link_expired",
          "home_link_missing",
          "home_link_unknown",
        ].includes(live.failure.code)
      ) {
        purge();
        return yield* failure("list")(live.failure);
      }
      const prior = cached.get(key);
      if (!prior) return yield* failure("list")(live.failure);
      // Admission is still current locally; this stale observation grants no write authority.
      yield* authorize.pipe(Effect.mapError(failure("list")));
      return { ...prior, source: "cache" as const, stale: true };
    });
    const nativePlacements = (input: Wire.T3PlacementRequest) =>
      read(
        {
          route: "placements",
          params: {
            identities: input.identities,
            limit: input.limit,
            ...(input.cursor ? { cursor: input.cursor } : {}),
          },
        },
        WorkstreamsNativePlacementPage,
      ).pipe(
        Effect.map((page) => ({
          ...page,
          provenance: {
            ...page.provenance,
            served_by_environment_id: home.served_by_environment_id,
          },
        })),
      );
    return MemberTransport.of({
      nativePlacements,
      readMetadata,
      purge,
      transport: {
        getCapabilities: Effect.fn("memberTransport.getCapabilities")(() =>
          Effect.gen(function* () {
            const target = yield* authorize;
            return (yield* client.context(target, limits)).capabilities;
          }).pipe(Effect.mapError(failure("capabilities"))),
        ),
        listWorkstreams: (i) =>
          read({ route: "workstreams", params: page(i) }, Wire.WorkstreamPage),
        getWorkstream: (i) =>
          read(
            { route: "workstream", params: { workstream_id: i.workstreamId } },
            Wire.WorkstreamDetail,
          ),
        listReferences: (i) =>
          read({ route: "references", params: page(i) }, Wire.WorkstreamReferencePage),
        getReference: (i) =>
          read(
            { route: "reference", params: { native_reference_id: i.nativeReferenceId } },
            Wire.WorkstreamReferenceDetail,
          ),
        listMemberships: (i) =>
          read(
            { route: "memberships", params: { ...page(i), workstream_id: i.workstreamId } },
            Wire.WorkstreamMembershipPage,
          ),
        listDeclarations: (i) =>
          read(
            { route: "declarations", params: { ...page(i), workstream_id: i.workstreamId } },
            Wire.WorkstreamDeclarationPage,
          ),
        listEdges: (i) =>
          read(
            { route: "edges", params: { ...page(i), workstream_id: i.workstreamId } },
            Wire.WorkstreamEdgePage,
          ),
        listHistory: (i) =>
          read(
            {
              route: "history",
              params: { ...page(i), ...(i.workstreamId ? { workstream_id: i.workstreamId } : {}) },
            },
            Wire.WorkstreamHistoryPage,
          ),
        readAppearance: (i) =>
          read(
            { route: "appearance", params: { workstream_ids: i.workstream_ids } },
            Wire.WorkstreamAppearanceResult,
          ),
        listThreadPlacements: (input) =>
          nativePlacements(input).pipe(
            Effect.flatMap((value) =>
              decodeT3PlacementPage({
                inventory_sha256: value.inventory_sha256,
                context: value.context,
                items: value.items.map(
                  ({ attestation_source: _source, evidence_contract: _contract, ...item }) => item,
                ),
                next_cursor: value.next_cursor,
              }),
            ),
            Effect.mapError(failure("placements")),
          ),
        getRegistryCounts: () =>
          read({ route: "counts", params: {} }, Wire.WorkstreamRegistryCounts),
        readCommandReceipt: (i) =>
          receipt(i.commandId).pipe(
            Effect.map((x) =>
              x.kind === "present"
                ? { kind: "receipt" as const, receipt: x.receipt }
                : { kind: "absent" as const },
            ),
          ),
        getCommand: (i) =>
          receipt(i.commandId).pipe(
            Effect.flatMap((x) =>
              x.kind === "present"
                ? Effect.succeed(x.receipt)
                : Effect.fail(
                    new Gateway.WorkstreamTransportError({
                      operation: "receipt",
                      effect: "no-effect",
                      detail: "not_found",
                    }),
                  ),
            ),
          ),
        submitCommand: submit,
        resubmitCommand: (i) =>
          submit(i).pipe(Effect.map((value) => ({ kind: "receipt" as const, receipt: value }))),
      },
    });
  }),
);

const decodeWorkstreamPage = Schema.decodeUnknownEffect(Wire.WorkstreamPage);
const decodeT3WorkstreamListResult = Schema.decodeUnknownEffect(Wire.T3WorkstreamListResult);
const decodeT3PlacementPage = Schema.decodeUnknownEffect(Wire.T3PlacementPage);
