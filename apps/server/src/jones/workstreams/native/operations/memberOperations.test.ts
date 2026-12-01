// @effect-diagnostics nodeBuiltinImport:off -- Regression binds the unchanged canonical public request digest.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import * as OperationsWire from "@t3tools/contracts/jones/workstreamOperations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Forwarder from "../forwarding/forwarder.ts";
import * as Operations from "./memberOperations.ts";
import { canonicalJson } from "../../operations/encoding.ts";

const decodeRequest = Schema.decodeUnknownSync(OperationsWire.WorkstreamOperationRequest);
const isResult = Schema.is(OperationsWire.WorkstreamOperationResult);
it.effect(
  "public operations preserve canonical digests and expose a pollable state for an ambiguous home reply",
  () => {
    const request = decodeRequest({
      contract: "workstream-operations/1.0.0",
      operation_id: "operation:adapter-001",
      kind: "create_workstream",
      origin: { kind: "agent" },
      registry: { registry_id: "11111111-1111-4111-8111-111111111111", owner_id: "owner:test" },
      workstream: {
        name: "Test",
        lifecycle: "active",
        progress: { state: "unknown" },
        sort_order: 0,
      },
    });
    const inputs: Forwarder.ForwardSubmission[] = [];
    const owner = Layer.succeed(Forwarder.MemberForwarder, {
      read: () => Effect.succeed(null),
      open: () => Effect.succeed([]),
      recover: () => Effect.succeed(null),
      recoverOpen: () => Effect.succeed([]),
      submit: (input) => {
        inputs.push(input);
        return Effect.succeed({
          operation_id: request.operation_id,
          state: "reconciling",
          next_poll_at: null,
          accepted_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          result: null,
        });
      },
    });
    return Effect.gen(function* () {
      const operations = yield* Operations.MemberOperations;
      const result = yield* operations.submit({ request, wait_ms: 0 });
      expect(isResult(result)).toBe(true);
      expect(result.request_sha256).toBe(
        NodeCrypto.createHash("sha256").update(canonicalJson(request)).digest("hex"),
      );
      expect(result.state).toBe("reconciling");
      expect(inputs).toEqual([{ kind: "operation", body: canonicalJson(request) }]);
      expect((yield* Effect.exit(operations.submit({ request, wait_ms: 4000 })))._tag).toBe(
        "Failure",
      );
      const body = JSON.stringify(request, null, 2);
      yield* operations.submitBody(body);
      expect(inputs[1]?.body).toBe(body);
      const missingProvider = decodeRequest({
        contract: "workstream-operations/1.0.0",
        operation_id: "operation:evidence-001",
        kind: "set_primary",
        origin: { kind: "agent" },
        thread: { environment_id: "member:test", thread_id: "thread:test" },
        target: {
          kind: "unassigned",
          registry_id: "11111111-1111-4111-8111-111111111111",
          owner_id: "owner:test",
        },
        expected: { kind: "any" },
      });
      expect(
        (yield* Effect.exit(operations.submit({ request: missingProvider, wait_ms: 0 })))._tag,
      ).toBe("Failure");
      expect(inputs).toHaveLength(2);
    }).pipe(Effect.provide(Operations.layer.pipe(Layer.provide(owner))));
  },
);
