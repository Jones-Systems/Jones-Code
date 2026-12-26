/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { describe, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import { WorkstreamsPersonalError } from "@t3tools/contracts/jones/workstreamsPersonalRpc";
import type { ThreadRegistryThread } from "@t3tools/contracts/threadRegistry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as PersonalWorkstreams from "../jones/workstreams/personal/service.ts";
import { voiceReviewConfigFromEnv } from "./config.ts";
import { makeVoiceReviewComposition, makeVoiceReviewCompositionFactory } from "./composition.ts";

const principal: EnvironmentSessionPrincipalShape = {
  sessionId: AuthSessionId.make("reader"),
  subject: "reader",
  method: "bearer-access-token",
  scopes: new Set(["orchestration:read"]),
};
const binding = {
  registry_host: "native-host",
  registry_environment: "registered-environment",
  native_environment_id: "native-environment",
};
const reviewConfig = voiceReviewConfigFromEnv({
  T3CODE_VOICE_REVIEW_BROKER_URL: "http://127.0.0.1:7000",
  T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: "/not-read",
  T3CODE_VOICE_REVIEW_SOURCE_ID: "source",
  T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS: '["reader"]',
})!;
const registryThread: ThreadRegistryThread = {
  thread_key: '["native-host","registered-environment","thread"]',
  registration: null,
  summary: null,
  activity: null,
  freshness: {},
  associations: [],
};
const workstream = {
  id: "legacy-group:kept",
  name: "Synthetic group",
  lifecycle: "active" as const,
  color: null,
  orderKey: "n",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  rev: 1,
  origin: "env:native-environment",
};
const input = { binding, reviewConfig, principal };
const seam = (options?: { storageFails?: boolean }) => {
  let environmentId = "native-environment";
  let exists = true;
  let assigned = true;
  const readBatch = vi.fn((ids: readonly ThreadId[]) => {
    if (options?.storageFails) {
      return Effect.fail(new WorkstreamsPersonalError({ code: "storage_unavailable" }));
    }
    const result = new Map<
      ThreadId,
      PersonalWorkstreams.PersonalWorkstreamThreadMembership | null
    >();
    for (const id of ids) {
      if (!exists) continue;
      result.set(
        id,
        assigned ? { workstreamId: workstream.id, name: workstream.name, revision: 7 } : null,
      );
    }
    return Effect.succeed(result);
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.suspend(() => Effect.succeed(EnvironmentId.make(environmentId))),
    }),
    Layer.mock(PersonalWorkstreams.PersonalWorkstreams)({ readThreadMemberships: readBatch }),
  );
  return {
    dependencies,
    run: (value = input) => makeVoiceReviewComposition(value).pipe(Effect.provide(dependencies)),
    readBatch,
    removeThread: () => {
      exists = false;
    },
    unassign: () => {
      assigned = false;
    },
    changeEnvironment: () => {
      environmentId = "replacement";
    },
  };
};

describe("voice personal service composition", () => {
  it.effect("reads local membership in one batch without a full-DB scan or placement gateway", () =>
    Effect.gen(function* () {
      const h = seam();
      const port = yield* h.run();
      expect(port).toBeDefined();
      expect(h.readBatch).not.toHaveBeenCalled();
      if (!port || !("resolvePage" in port)) throw new Error("expected scoped port");
      const result = yield* Effect.promise(() => port.resolvePage(principal, [registryThread], 50));
      expect(Array.from(result.identities.entries())).toEqual([
        [
          registryThread.thread_key,
          { source_instance_id: binding.native_environment_id, native_thread_id: "thread" },
        ],
      ]);
      expect(result.memberships).toEqual([
        {
          workstream_ref: "native:legacy-group:kept",
          workstream_id: workstream.id,
          name: workstream.name,
          environment_id: binding.native_environment_id,
          thread_id: "thread",
          revision: 7,
        },
      ]);
      expect(h.readBatch).toHaveBeenCalledExactlyOnceWith([ThreadId.make("thread")]);
      h.unassign();
      const unassigned = yield* Effect.promise(() =>
        port.resolvePage(principal, [registryThread], 50),
      );
      expect(unassigned.identities.has(registryThread.thread_key)).toBe(true);
      expect(unassigned.memberships).toEqual([]);
    }),
  );
  it.effect("rechecks thread existence and environment ownership on each read", () =>
    Effect.gen(function* () {
      const h = seam();
      const port = yield* h.run();
      if (!port || !("resolvePage" in port)) throw new Error("expected scoped port");
      h.removeThread();
      const removed = yield* Effect.promise(() =>
        port.resolvePage(principal, [registryThread], 50),
      );
      expect(removed.identities.size).toBe(0);
      expect(removed.memberships).toEqual([]);
      h.changeEnvironment();
      yield* Effect.promise(() =>
        expect(port.resolvePage(principal, [registryThread], 50)).rejects.toThrow(),
      );
      expect(h.readBatch).toHaveBeenCalledTimes(1);
    }),
  );
  it.effect("requires read scope before accessing local thread metadata", () =>
    Effect.gen(function* () {
      const h = seam();
      const denied = yield* h
        .run({ ...input, principal: { ...principal, scopes: new Set() } })
        .pipe(Effect.flip);
      expect(denied).toMatchObject({ _tag: "VoiceReviewForbiddenError" });
      expect(h.readBatch).not.toHaveBeenCalled();
    }),
  );
  it.effect("keeps missing or mismatched deployment binding unavailable", () =>
    Effect.gen(function* () {
      const h = seam();
      expect(
        yield* makeVoiceReviewComposition({ ...input, binding: null }).pipe(
          Effect.provide(h.dependencies),
        ),
      ).toBeUndefined();
      h.changeEnvironment();
      expect(yield* h.run()).toBeUndefined();
      expect(h.readBatch).not.toHaveBeenCalled();
    }),
  );
  it.effect("keeps failed batch reads unavailable without an alternate thread source", () =>
    Effect.gen(function* () {
      const h = seam({ storageFails: true });
      const port = yield* h.run();
      if (!port || !("resolvePage" in port)) throw new Error("expected scoped port");
      yield* Effect.promise(() =>
        expect(port.resolvePage(principal, [registryThread], 50)).rejects.toThrow(),
      );
      expect(h.readBatch).toHaveBeenCalledTimes(1);
    }),
  );
  it.effect("captures the personal service in the production factory", () =>
    Effect.gen(function* () {
      const h = seam();
      const factory = yield* makeVoiceReviewCompositionFactory().pipe(
        Effect.provide(h.dependencies),
      );
      const port = yield* factory(input);
      if (!port || !("resolvePage" in port)) throw new Error("expected scoped port");
      const result = yield* Effect.promise(() => port.resolvePage(principal, [registryThread], 50));
      expect(result.memberships).toHaveLength(1);
    }),
  );
});
