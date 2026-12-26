import { unusedAuthorization } from "./jones/connection/unusedAuthorization.ts";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { VoiceReviewNotConfiguredError } from "@t3tools/contracts/voiceReview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RelayConnectionTarget, type PreparedConnection } from "./connection/model.ts";
import { RemoteEnvironmentAuthorization } from "./authorization/service.ts";
import { ManagedRelayDpopSigner, type ManagedRelayDpopProofInput } from "./relay/managedRelay.ts";
import { layerRemoteHttpClient } from "./rpc/http.ts";
import {
  fetchVoiceReviewDrafts,
  fetchVoiceReviewDraft,
  fetchVoiceReviewSendOptions,
  mutateVoiceReviewDraft,
  sendReviewedVoiceDraft,
  VoiceReviewNotDispatchedError,
  fetchVoiceReviewRecent,
  fetchThreadRegistrySnapshot,
  fetchThreadRegistrySnapshotPages,
  fetchThreadRegistryWorkstreams,
  fetchVoiceReviewDiagnostics,
  correctThreadRegistryAssociation,
  fetchVoiceReviewHoldSettings,
  updateVoiceReviewHoldSettings,
} from "./voice-review.ts";

const target = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("fixture-environment"),
  label: "Fixture",
});
const prepared: PreparedConnection = {
  environmentId: target.environmentId,
  label: "Fixture",
  target,
  httpBaseUrl: "https://fixture.test",
  socketUrl: "wss://fixture.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "fixture-session-token" },
};
const draft = {
  id: "capture",
  source_id: "microphone",
  state: "paused",
  revision: 2,
  text: "literal text",
  transcript_provider: "fixture",
  language: null,
  edited: false,
  created_at: "2026-10-02T00:00:00Z",
  updated_at: "2026-10-02T00:00:00Z",
  due_at: null,
  remaining_ms: 180000,
  expires_at: "2026-10-03T00:00:00Z",
  command_id: null,
  command_status: null,
  reason: null,
  server_now: "2026-10-02T00:00:00Z",
};
it.effect(
  "uses authenticated environment HTTP for list/detail and mutation with snake_case payloads",
  () =>
    Effect.gen(function* () {
      const calls: Array<{ url: string; init: RequestInit }> = [];
      const layer = layerRemoteHttpClient(async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        if (String(url).includes("?"))
          return Response.json({ server_now: draft.server_now, drafts: [draft] });
        return Response.json(init?.method === "POST" ? { draft, edit_handle: null } : draft);
      });
      const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
      const list = yield* fetchVoiceReviewDrafts({ ...input, scope: "recent", limit: 10 }).pipe(
        Effect.provide(layer),
      );
      expect(list.drafts).toEqual([draft]);
      const detail = yield* fetchVoiceReviewDraft({ ...input, id: "capture" }).pipe(
        Effect.provide(layer),
      );
      expect(detail).toEqual(draft);
      yield* mutateVoiceReviewDraft({
        ...input,
        id: "capture",
        action: "pause",
        payload: { expected_revision: 2 },
      }).pipe(Effect.provide(layer));
      expect(calls[0]?.url).toBe(
        "https://fixture.test/api/voice-review/drafts?scope=recent&limit=10",
      );
      expect(calls[2]?.url).toBe("https://fixture.test/api/voice-review/drafts/capture/pause");
      const body = yield* Effect.promise(() => new Response(calls[2]?.init.body).text());
      expect(body).toBe('{"expected_revision":2}');
      expect(
        calls.every(
          ({ init }) =>
            new Headers(init.headers).get("authorization") === "Bearer fixture-session-token",
        ),
      ).toBe(true);
    }),
);
it.effect(
  "exposes a closed not-configured error and leaves old servers as an explicit HTTP failure",
  () =>
    Effect.gen(function* () {
      const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
      const closed = layerRemoteHttpClient(async () =>
        Response.json({ _tag: "VoiceReviewNotConfiguredError" }, { status: 503 }),
      );
      const error = yield* fetchVoiceReviewDrafts(input).pipe(Effect.flip, Effect.provide(closed));
      expect(error).toBeInstanceOf(VoiceReviewNotConfiguredError);
      const old = layerRemoteHttpClient(async () => new Response("Missing", { status: 404 }));
      const oldError = yield* fetchVoiceReviewDrafts(input).pipe(Effect.flip, Effect.provide(old));
      expect(oldError).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        status: 404,
      });
    }),
);

it.effect("distinguishes unsupported reviewed send from draft errors and invalid options", () =>
  Effect.gen(function* () {
    const input = {
      prepared,
      signer: Option.none<ManagedRelayDpopSigner["Service"]>(),
      id: "capture",
    };
    const probe = (response: Response) =>
      fetchVoiceReviewSendOptions(input).pipe(
        Effect.provide(layerRemoteHttpClient(async () => response)),
      );
    expect(yield* probe(Response.json(null))).toBeNull();
    expect(yield* probe(new Response("Missing", { status: 404 }))).toBeNull();
    expect(
      yield* probe(
        new Response("<!doctype html><title>Jones Code</title>", {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        }),
      ),
    ).toBeNull();
    const options = {
      schema: "voice.reviewed-send/v1",
      workstream_ids: [],
      can_send_without_workstream: false,
    };
    expect(yield* probe(Response.json(options))).toEqual(options);
    expect(
      yield* probe(Response.json({ _tag: "VoiceReviewNotFoundError" }, { status: 404 })).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ _tag: "VoiceReviewNotFoundError" });
    expect(
      yield* probe(Response.json({ ...options, can_send_without_workstream: 0 })).pipe(Effect.flip),
    ).toMatchObject({ _tag: "RemoteEnvironmentAuthInvalidJsonError" });
  }),
);

it.effect("reads review time as unsupported on old servers and sends strict updates", () =>
  Effect.gen(function* () {
    const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
    const view = { source_id: "microphone", hold_seconds: 30, revision: 1 };
    const probe = (response: Response) =>
      fetchVoiceReviewHoldSettings(input).pipe(
        Effect.provide(layerRemoteHttpClient(async () => response)),
      );
    expect(yield* probe(Response.json(view))).toEqual(view);
    expect(yield* probe(Response.json(null))).toBeNull();
    expect(yield* probe(new Response("Missing", { status: 404 }))).toBeNull();
    expect(
      yield* probe(
        new Response("<!doctype html>", {
          headers: {
            "content-type": "text/html",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        }),
      ),
    ).toBeNull();
    expect(
      yield* probe(Response.json({ _tag: "VoiceReviewNotConfiguredError" }, { status: 503 })).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ _tag: "VoiceReviewNotConfiguredError" });

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const saved = yield* updateVoiceReviewHoldSettings({
      ...input,
      payload: { hold_seconds: 12, expected_revision: 1 },
    }).pipe(
      Effect.provide(
        layerRemoteHttpClient(async (url, init) => {
          calls.push({ url: String(url), init });
          return Response.json({ ...view, hold_seconds: 12, revision: 2 });
        }),
      ),
    );
    expect(saved).toEqual({ ...view, hold_seconds: 12, revision: 2 });
    expect(
      calls.map(({ url, init }) => [
        url,
        init?.method,
        JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)),
      ]),
    ).toEqual([
      [
        "https://fixture.test/api/voice-review/settings",
        "PUT",
        { hold_seconds: 12, expected_revision: 1 },
      ],
    ]);
    const conflict = yield* updateVoiceReviewHoldSettings({
      ...input,
      payload: { hold_seconds: 12, expected_revision: 1 },
    }).pipe(
      Effect.provide(
        layerRemoteHttpClient(async () =>
          Response.json({ _tag: "VoiceReviewConflictError" }, { status: 409 }),
        ),
      ),
      Effect.flip,
    );
    expect(conflict).toMatchObject({ _tag: "VoiceReviewConflictError" });
    const invalid = yield* updateVoiceReviewHoldSettings({
      ...input,
      payload: { hold_seconds: 45, expected_revision: 1 },
    }).pipe(
      Effect.provide(
        layerRemoteHttpClient(async () => {
          throw new Error("no request expected");
        }),
      ),
      Effect.flip,
    );
    expect(invalid).toMatchObject({ _tag: "VoiceReviewNotDispatchedError" });
  }),
);

it.effect(
  "binds relay DPoP to the selected environment request and never retries ambiguous mutations",
  () =>
    Effect.gen(function* () {
      const proofs: ManagedRelayDpopProofInput[] = [];
      let calls = 0;
      const signer = ManagedRelayDpopSigner.of({
        thumbprint: Effect.succeed("fixture-thumbprint"),
        createProof: (input) =>
          Effect.sync(() => {
            proofs.push(input);
            return "fixture-proof";
          }),
      });
      const remoteAuthorization = RemoteEnvironmentAuthorization.of({
        ...unusedAuthorization,
        renewDpopBeforeExpiry: () => Effect.die("Unexpected socket renewal in HTTP fixture"),
        rememberCheckedDescriptor: () => Effect.void,
        authorizeBearer: () => Effect.die("unexpected"),
        authorizeDpop: () => Effect.die("unexpected"),
        authorizeDpopHttp: () =>
          Effect.succeed({
            environmentId: target.environmentId,
            label: "Fixture",
            httpBaseUrl: "https://relay.test",
            httpAuthorization: {
              _tag: "Dpop",
              accessToken: "fresh-token",
              expiresAtEpochMs: 3600000,
            },
          }),
      });
      const layer = layerRemoteHttpClient(async (_url, init) => {
        calls++;
        expect(new Headers(init?.headers).get("authorization")).toBe("DPoP fresh-token");
        expect(new Headers(init?.headers).get("dpop")).toBe("fixture-proof");
        return Response.json({ _tag: "VoiceReviewUnavailableError" }, { status: 502 });
      });
      const input = {
        prepared: {
          ...prepared,
          httpAuthorization: { _tag: "Dpop" as const, accessToken: "old", expiresAtEpochMs: 0 },
        },
        signer: Option.some(signer),
        remoteAuthorization: Option.some(remoteAuthorization),
        id: "capture",
      };
      const error = yield* mutateVoiceReviewDraft({
        ...input,
        action: "send-now",
        payload: { expected_revision: 2 },
      }).pipe(Effect.flip, Effect.provide(layer));
      expect(error).toMatchObject({ _tag: "VoiceReviewUnavailableError" });
      expect(calls).toBe(1);
      const reviewedError = yield* sendReviewedVoiceDraft({
        ...input,
        payload: { expected_revision: 2, workstream_id: null },
      }).pipe(Effect.flip, Effect.provide(layer));
      expect(reviewedError).toMatchObject({ _tag: "VoiceReviewUnavailableError" });
      expect(calls).toBe(2);
      expect(proofs).toEqual([
        {
          method: "POST",
          url: "https://relay.test/api/voice-review/drafts/capture/send-now",
          accessToken: "fresh-token",
        },
        {
          method: "POST",
          url: "https://relay.test/api/voice-review/drafts/capture/send-reviewed",
          accessToken: "fresh-token",
        },
      ]);
    }),
);

it.effect(
  "fails a reviewed send with an invalid payload as not dispatched without an HTTP request",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = layerRemoteHttpClient(async () => {
        calls++;
        return Response.json({ draft, edit_handle: null });
      });
      const error = yield* sendReviewedVoiceDraft({
        prepared,
        signer: Option.none<ManagedRelayDpopSigner["Service"]>(),
        id: "capture",
        payload: { expected_revision: 2, workstream_id: null, edit_handle: "h".repeat(4097) },
      }).pipe(Effect.flip, Effect.provide(layer));
      expect(error).toBeInstanceOf(VoiceReviewNotDispatchedError);
      expect(error).toMatchObject({
        _tag: "VoiceReviewNotDispatchedError",
        reason: "invalid-payload",
      });
      expect(calls).toBe(0);
    }),
);

it.effect(
  "maps a locally invalid edit-save and edit-cancel payload to not dispatched without a request",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = layerRemoteHttpClient(async () => {
        calls++;
        return Response.json({ draft, edit_handle: null });
      });
      const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
      const oversized = "h".repeat(4097);
      for (const action of ["edit-save", "edit-cancel"] as const) {
        const error = yield* mutateVoiceReviewDraft({
          ...input,
          id: "capture",
          action,
          payload: { expected_revision: 2, text: "edited", edit_handle: oversized },
        }).pipe(Effect.flip, Effect.provide(layer));
        expect(error).toBeInstanceOf(VoiceReviewNotDispatchedError);
        expect(error).toMatchObject({ reason: "invalid-payload" });
      }
      const correction = yield* correctThreadRegistryAssociation({
        ...input,
        payload: {
          schema: "voice.association-mutation/v1",
          subject: "not-a-subject",
          workstream_ref: "inferred:fixture",
          state: "active",
          expected_revision: 0,
          request_id: "request:fixture",
        },
      }).pipe(Effect.flip, Effect.provide(layer));
      expect(correction).toBeInstanceOf(VoiceReviewNotDispatchedError);
      expect(correction).toMatchObject({ reason: "invalid-payload" });
      expect(calls).toBe(0);
    }),
);

const registryPage = (
  revision: number,
  keys: readonly string[],
  next_cursor: string | null,
  unavailable: readonly string[] = [],
) => ({
  schema: "voice.registry-read/v1",
  snapshot_revision: revision,
  next_cursor,
  partial: false,
  unavailable,
  threads: keys.map((thread_key) => ({
    thread_key,
    registration: null,
    summary: null,
    activity: null,
    associations: [],
    freshness: {},
    native_memberships: [],
  })),
});

const registryLayer = (pages: (cursor: string | null) => unknown) => {
  const cursors: Array<string | null> = [];
  const layer = layerRemoteHttpClient(async (url) => {
    const cursor = new URL(String(url)).searchParams.get("cursor");
    cursors.push(cursor);
    return Response.json(pages(cursor));
  });
  return { cursors, layer };
};

it.effect("follows the registry cursor up to five pages under one snapshot revision", () =>
  Effect.gen(function* () {
    const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
    const complete = registryLayer((cursor) =>
      cursor === null
        ? registryPage(7, ["a"], "c1")
        : cursor === "c1"
          ? registryPage(7, ["b"], "c2", ["summaries"])
          : registryPage(7, ["c"], null),
    );
    const read = yield* fetchThreadRegistrySnapshotPages({ ...input, limit: 200 }).pipe(
      Effect.provide(complete.layer),
    );
    expect(complete.cursors).toEqual([null, "c1", "c2"]);
    expect(read.threads.map(({ thread_key }) => thread_key)).toEqual(["a", "b", "c"]);
    expect(read).toMatchObject({
      snapshot_revision: 7,
      next_cursor: null,
      partial: false,
      unavailable: ["summaries"],
    });

    const endless = registryLayer((cursor) =>
      registryPage(7, [cursor ?? "first"], `${cursor ?? "c"}+`),
    );
    const capped = yield* fetchThreadRegistrySnapshotPages({ ...input, limit: 200 }).pipe(
      Effect.provide(endless.layer),
    );
    expect(endless.cursors).toHaveLength(5);
    expect(capped.threads).toHaveLength(5);
    expect(capped.partial).toBe(true);
    expect(capped.next_cursor).not.toBeNull();
  }),
);

it.effect("restarts once when the registry revision changes, then returns partial", () =>
  Effect.gen(function* () {
    const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
    let firstPages = 0;
    const once = registryLayer((cursor) => {
      if (cursor === null) return registryPage(++firstPages === 1 ? 7 : 8, ["a"], "c1");
      return registryPage(8, ["b"], null);
    });
    const restarted = yield* fetchThreadRegistrySnapshotPages({ ...input, limit: 200 }).pipe(
      Effect.provide(once.layer),
    );
    expect(once.cursors).toEqual([null, "c1", null, "c1"]);
    expect(restarted).toMatchObject({ snapshot_revision: 8, partial: false });
    expect(restarted.threads.map(({ thread_key }) => thread_key)).toEqual(["a", "b"]);

    let revision = 0;
    const moving = registryLayer(() => registryPage(++revision, [`t${revision}`], "next"));
    const partial = yield* fetchThreadRegistrySnapshotPages({ ...input, limit: 200 }).pipe(
      Effect.provide(moving.layer),
    );
    expect(moving.cursors).toEqual([null, "next", null, "next"]);
    expect(partial.partial).toBe(true);
    expect(partial.next_cursor).toBeNull();
    expect(partial.threads.map(({ thread_key }) => thread_key)).toEqual(["t3"]);
  }),
);

it.effect("keeps the registry pages already read when a later page fails", () =>
  Effect.gen(function* () {
    const input = { prepared, signer: Option.none<ManagedRelayDpopSigner["Service"]>() };
    const failingAt = (failing: string | null) => {
      const cursors: Array<string | null> = [];
      const layer = layerRemoteHttpClient(async (url) => {
        const cursor = new URL(String(url)).searchParams.get("cursor");
        cursors.push(cursor);
        if (cursor === failing)
          return Response.json({ _tag: "VoiceReviewNotConfiguredError" }, { status: 503 });
        return Response.json(
          cursor === null ? registryPage(7, ["a"], "c1") : registryPage(7, ["b"], "c2"),
        );
      });
      return { cursors, layer };
    };
    const third = failingAt("c2");
    const read = yield* fetchThreadRegistrySnapshotPages({ ...input, limit: 200 }).pipe(
      Effect.provide(third.layer),
    );
    expect(third.cursors).toEqual([null, "c1", "c2"]);
    expect(read.threads.map(({ thread_key }) => thread_key)).toEqual(["a", "b"]);
    expect(read).toMatchObject({ snapshot_revision: 7, partial: true, next_cursor: "c2" });

    // Without a first page there is nothing to show, so the read fails.
    const first = failingAt(null);
    const error = yield* fetchThreadRegistrySnapshotPages({ ...input, limit: 200 }).pipe(
      Effect.flip,
      Effect.provide(first.layer),
    );
    expect(error).toBeInstanceOf(VoiceReviewNotConfiguredError);
    expect(first.cursors).toEqual([null]);
  }),
);

it.effect("signs the exact encoded Voice Review and registry request URLs", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const proofs: ManagedRelayDpopProofInput[] = [];
    const signer = ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("fixture-thumbprint"),
      createProof: (input) =>
        Effect.sync(() => {
          proofs.push(input);
          return "fixture-proof";
        }),
    });
    const remoteAuthorization = RemoteEnvironmentAuthorization.of({
      ...unusedAuthorization,
      renewDpopBeforeExpiry: () => Effect.die("Unexpected socket renewal in HTTP fixture"),
      rememberCheckedDescriptor: () => Effect.void,
      authorizeBearer: () => Effect.die("unexpected"),
      authorizeDpop: () => Effect.die("unexpected"),
      authorizeDpopHttp: () =>
        Effect.succeed({
          environmentId: target.environmentId,
          label: "Fixture",
          httpBaseUrl: "https://relay.test",
          httpAuthorization: {
            _tag: "Dpop",
            accessToken: "fresh-token",
            expiresAtEpochMs: 3600000,
          },
        }),
    });
    const layer = layerRemoteHttpClient(async (url, init) => {
      urls.push(String(url));
      expect(new Headers(init?.headers).get("authorization")).toBe("DPoP fresh-token");
      expect(new Headers(init?.headers).get("dpop")).toBe("fixture-proof");
      return Response.json({ _tag: "VoiceReviewNotConfiguredError" }, { status: 503 });
    });
    const input = {
      prepared: {
        ...prepared,
        httpAuthorization: { _tag: "Dpop" as const, accessToken: "old", expiresAtEpochMs: 0 },
      },
      signer: Option.some(signer),
      remoteAuthorization: Option.some(remoteAuthorization),
    };
    const unavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(layer),
        Effect.flip,
        Effect.tap((error) =>
          Effect.sync(() => expect(error).toBeInstanceOf(VoiceReviewNotConfiguredError)),
        ),
      );
    const id = "capture:/ α?x#%";
    yield* unavailable(fetchVoiceReviewDrafts({ ...input, scope: "recent", limit: 17 }));
    yield* unavailable(fetchVoiceReviewDraft({ ...input, id }));
    yield* unavailable(fetchVoiceReviewSendOptions({ ...input, id }));
    yield* unavailable(
      sendReviewedVoiceDraft({
        ...input,
        id,
        payload: { expected_revision: 2, workstream_id: null },
      }),
    );
    yield* unavailable(
      mutateVoiceReviewDraft({
        ...input,
        id,
        action: "pause",
        payload: { expected_revision: 2 },
      }),
    );
    yield* unavailable(fetchVoiceReviewRecent({ ...input, limit: 19 }));
    yield* unavailable(
      fetchThreadRegistrySnapshot({ ...input, limit: 23, cursor: "next:/ α?x#%&=" }),
    );
    yield* unavailable(fetchThreadRegistryWorkstreams(input));
    yield* unavailable(fetchVoiceReviewDiagnostics({ ...input, id }));
    yield* unavailable(
      correctThreadRegistryAssociation({
        ...input,
        payload: {
          schema: "voice.association-mutation/v1",
          subject: "thread:fixture",
          workstream_ref: "inferred:fixture",
          state: "active",
          expected_revision: 0,
          request_id: "request:fixture",
        },
      }),
    );
    const expected = [
      "https://relay.test/api/voice-review/drafts?scope=recent&limit=17",
      "https://relay.test/api/voice-review/drafts/capture%3A%2F%20%CE%B1%3Fx%23%25",
      "https://relay.test/api/voice-review/drafts/capture%3A%2F%20%CE%B1%3Fx%23%25/send-options",
      "https://relay.test/api/voice-review/drafts/capture%3A%2F%20%CE%B1%3Fx%23%25/send-reviewed",
      "https://relay.test/api/voice-review/drafts/capture%3A%2F%20%CE%B1%3Fx%23%25/pause",
      "https://relay.test/api/voice-review/recent?limit=19",
      "https://relay.test/api/voice-review/registry/snapshot?limit=23&cursor=next%3A%2F+%CE%B1%3Fx%23%25%26%3D",
      "https://relay.test/api/voice-review/registry/workstreams",
      "https://relay.test/api/voice-review/drafts/capture%3A%2F%20%CE%B1%3Fx%23%25/diagnostics",
      "https://relay.test/api/voice-review/registry/associations",
    ];
    expect(urls).toEqual(expected);
    expect(proofs).toEqual(
      expected.map((url, index) => ({
        method: index === 3 || index === 4 || index === 9 ? "POST" : "GET",
        url,
        accessToken: "fresh-token",
      })),
    );
  }),
);
