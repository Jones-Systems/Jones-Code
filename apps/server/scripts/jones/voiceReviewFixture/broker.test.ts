// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Native fixtures prove loopback binding, token and artifact modes, and exact-root cleanup; the bridge takes the global fetch as its transport and JSON reads exercise raw wire bodies.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import type { WorkQueueMetadataResult } from "@t3tools/contracts/jones/workQueueMetadata";
import {
  VoiceReviewDraftList,
  VoiceReviewRecentList,
  type VoiceReviewError,
} from "@t3tools/contracts/voiceReview";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  layer as voiceReviewLayer,
  makeVoiceReviewBridge,
  VoiceReview,
  VoiceReviewDependencies,
} from "../../../src/voiceReview/bridge.ts";
import { voiceReviewConfigFromEnv } from "../../../src/voiceReview/config.ts";
import * as WorkQueue from "../../../src/jones/workQueueMetadata/WorkQueueMetadataService.ts";
import {
  FixtureGuardError,
  FIXTURE_DIAGNOSTICS_EXCERPT,
  FIXTURE_SOURCE_ID,
  FIXTURE_TEXT_PREFIX,
  liveUserHomes,
  resolveFixtureHome,
  startVoiceReviewFixture,
  type VoiceReviewFixture,
  type VoiceReviewFixtureOptions,
} from "./broker.ts";
import {
  fixtureEnvFile,
  fixtureExports,
  installFixtureCleanup,
  KNOWN_FIXTURE_VARIABLES,
  type CleanupProcess,
} from "./cli.ts";
import { fixtureQueueSource } from "./queueArtifact.ts";

const principal: EnvironmentSessionPrincipalShape = {
  sessionId: AuthSessionId.make("fixture-session"),
  subject: "fixture-subject",
  method: "bearer-access-token",
  scopes: new Set(["orchestration:read", "orchestration:operate"]),
};
const environmentRef = "fx-environment";
const encodeRecentList = Schema.encodeUnknownEffect(VoiceReviewRecentList);
const encodeDraftList = Schema.encodeUnknownEffect(VoiceReviewDraftList);
const sampledAt = 1_800_000_000_000;

interface Harness {
  readonly fixture: VoiceReviewFixture;
  readonly root: string;
  readonly delays: number[];
  readonly call: (
    path: string,
    init?: { method?: string; body?: unknown; token?: string | null },
  ) => Promise<{ status: number; json: unknown }>;
  readonly control: (body: unknown) => Promise<unknown>;
  readonly config: () => NonNullable<ReturnType<typeof voiceReviewConfigFromEnv>>;
}
const createHarness = async (overrides: Partial<VoiceReviewFixtureOptions> = {}) => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-fixture-test-")),
  );
  const delays: number[] = [];
  const fixture = await startVoiceReviewFixture({
    home: root,
    environmentRef,
    clock: () => sampledAt,
    sleep: async (ms) => void delays.push(ms),
    ...overrides,
  });
  const call: Harness["call"] = async (path, init = {}) => {
    const token = init.token === undefined ? fixture.token : init.token;
    const response = await fetch(`${fixture.url}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    return { status: response.status, json: await response.json() };
  };
  const harness: Harness = {
    fixture,
    root,
    delays,
    call,
    control: async (body) => (await call("/__fixture/control", { body })).json,
    config: () =>
      voiceReviewConfigFromEnv({
        T3CODE_VOICE_REVIEW_BROKER_URL: fixture.url,
        T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: fixture.tokenFile,
        T3CODE_VOICE_REVIEW_SOURCE_ID: FIXTURE_SOURCE_ID,
      })!,
  };
  const dispose = async () => {
    await fixture.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  };
  return { harness, dispose };
};
const withHarness = async (
  run: (harness: Harness) => Promise<void>,
  overrides: Partial<VoiceReviewFixtureOptions> = {},
) => {
  const { harness, dispose } = await createHarness(overrides);
  try {
    await run(harness);
  } finally {
    await dispose();
  }
};
const scopedHarness = Effect.acquireRelease(
  Effect.promise(() => createHarness()),
  ({ dispose }) => Effect.promise(dispose),
).pipe(Effect.map(({ harness }) => harness));

// Runs under it.effect, whose TestClock is the reader's clock; the fixture samples the same instant.
const readQueue = (harness: Harness): Effect.Effect<WorkQueueMetadataResult> =>
  Effect.gen(function* () {
    yield* TestClock.setTime(sampledAt);
    const service = yield* WorkQueue.WorkQueueMetadataService;
    return yield* service.snapshot;
  }).pipe(
    Effect.provide(
      WorkQueue.layerWithConfig({
        status: "configured",
        path: harness.fixture.queuePath,
        source: fixtureQueueSource(environmentRef),
        maxAgeMs: 15_000,
      }),
    ),
  );
const control = (harness: Harness, body: unknown) => Effect.promise(() => harness.control(body));

describe("voice review fixture against the real bridge", () => {
  it("serves pending, send-reviewed and recent with ready links", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const pending = await bridge.list(principal, "pending", 50);
      expect(pending.drafts.map((draft) => [draft.id, draft.state, draft.reason])).toEqual([
        ["fx-held", "held", null],
        ["fx-blocked", "blocked", "route_required"],
      ]);
      const options = await bridge.sendOptions(principal, "fx-held");
      expect(options?.workstream_ids.length).toBeGreaterThan(0);

      const before = await bridge.recent(principal, 50);
      expect(before.entries.map((entry) => entry.draft.id)).toEqual(["fx-queued", "fx-sent"]);
      const queued = before.entries[0]?.queue_delivery_links;
      expect(queued).toMatchObject({ status: "ready", reason: null, unlinked_delivery_count: 1 });
      expect(queued?.deliveries).toHaveLength(1);

      const sent = await bridge.sendReviewed(principal, "fx-held", {
        expected_revision: 1,
        workstream_id: null,
      });
      expect(sent.draft).toMatchObject({ id: "fx-held", state: "released", revision: 2 });
      const after = await bridge.recent(principal, 50);
      const released = after.entries.find((entry) => entry.draft.id === "fx-held");
      expect(released?.queue_delivery_links).toMatchObject({
        status: "ready",
        unlinked_delivery_count: 0,
      });
      expect(released?.queue_delivery_links?.deliveries).toHaveLength(1);
      await expect(
        bridge.sendReviewed(principal, "fx-held", { expected_revision: 1, workstream_id: null }),
      ).rejects.toThrow();
    }));

  it("never returns the seeded diagnostics excerpt through the real bridge", async () =>
    withHarness(async (harness) => {
      const raw = await harness.call("/v1/prompt-review/drafts/fx-held/diagnostics");
      expect(JSON.stringify(raw.json)).toContain(FIXTURE_DIAGNOSTICS_EXCERPT);
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const diagnostics = await bridge.diagnostics(principal, "fx-held");
      expect(JSON.stringify(diagnostics)).not.toContain(FIXTURE_DIAGNOSTICS_EXCERPT);
      expect(diagnostics.jobs[0]).toMatchObject({
        input_digest: "fx-digest-held",
        manifest: { attempt: 1, retried: false, model: "fixture-classifier" },
        usage: { input_tokens: 42, output_tokens: 7 },
      });
      expect(diagnostics.unavailable).toEqual(["manifest_detail", "usage_detail"]);
    }));

  it("runs the generic mutation handler and keeps a held draft after its countdown ends", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const paused = await bridge.mutate(principal, "fx-held", "pause", { expected_revision: 1 });
      expect(paused.draft).toMatchObject({ state: "paused", revision: 2, due_at: null });
      const resumed = await bridge.mutate(principal, "fx-held", "play", { expected_revision: 2 });
      expect(resumed.draft).toMatchObject({ state: "held", revision: 3 });
      expect(resumed.draft.remaining_ms).toBe(24_000);
      // The countdown only displays review time; when it ends the draft waits for a send.
      await harness.control({ advance_ms: 60_000 });
      expect(await bridge.get(principal, "fx-held")).toMatchObject({
        state: "held",
        revision: 3,
        remaining_ms: 0,
        command_id: null,
      });
      const sent = await bridge.mutate(principal, "fx-held", "send-now", { expected_revision: 3 });
      expect(sent.draft).toMatchObject({ state: "released", command_id: "fx-held" });
      await expect(
        bridge.mutate(principal, "fx-blocked", "delete", { expected_revision: 9 }),
      ).rejects.toThrow();
      const deleted = await bridge.mutate(principal, "fx-blocked", "delete", {
        expected_revision: 1,
      });
      expect(deleted.draft).toMatchObject({ state: "deleted", text: null });
    }));

  it("serves review time through the real bridge and applies it to newly captured prompts", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      expect(await bridge.holdSettings(principal)).toEqual({
        source_id: FIXTURE_SOURCE_ID,
        hold_seconds: 30,
        revision: 1,
      });
      await harness.control({ capture: `${FIXTURE_TEXT_PREFIX}Captured at 30 s.` });
      expect(await bridge.get(principal, "fx-new-1")).toMatchObject({
        state: "held",
        remaining_ms: 30_000,
      });
      expect(
        await bridge.updateHoldSettings(principal, { hold_seconds: 0, expected_revision: 1 }),
      ).toEqual({ source_id: FIXTURE_SOURCE_ID, hold_seconds: 0, revision: 2 });
      await harness.control({ capture: `${FIXTURE_TEXT_PREFIX}Captured with review time off.` });
      // Existing timers keep running after the change.
      expect(await bridge.get(principal, "fx-new-1")).toMatchObject({ remaining_ms: 30_000 });

      // Off and elapsed differ only in their timing fields; neither sends by itself.
      await harness.control({ advance_ms: 3_600_000 });
      const off = await bridge.get(principal, "fx-new-2");
      const elapsed = await bridge.get(principal, "fx-new-1");
      expect(off).toMatchObject({ state: "held", revision: 1, due_at: null, remaining_ms: null });
      expect(elapsed).toMatchObject({
        state: "held",
        revision: 1,
        remaining_ms: 0,
        command_id: null,
      });
      expect(elapsed.due_at).not.toBeNull();

      // Pause and play keep an Off draft Off.
      const paused = await bridge.mutate(principal, "fx-new-2", "pause", { expected_revision: 1 });
      expect(paused.draft).toMatchObject({ state: "paused", remaining_ms: null });
      const resumed = await bridge.mutate(principal, "fx-new-2", "play", { expected_revision: 2 });
      expect(resumed.draft).toMatchObject({ state: "held", due_at: null, remaining_ms: null });

      // Editing after the countdown ended works and leaves the draft paused with nothing left.
      const begun = await bridge.mutate(principal, "fx-new-1", "edit-begin", {
        expected_revision: 1,
      });
      expect(begun.draft).toMatchObject({ state: "editing", revision: 2, remaining_ms: 0 });
      const text = `${FIXTURE_TEXT_PREFIX}Edited after review time ended.`;
      const saved = await bridge.mutate(principal, "fx-new-1", "edit-save", {
        expected_revision: 2,
        edit_handle: begun.edit_handle!,
        text,
      });
      expect(saved.draft).toMatchObject({ state: "paused", revision: 3, text, remaining_ms: 0 });

      // A stale revision is a conflict that leaves the draft exactly as it was.
      const before = await bridge.get(principal, "fx-new-1");
      await expect(
        bridge.mutate(principal, "fx-new-1", "play", { expected_revision: 2 }),
      ).rejects.toMatchObject({ _tag: "VoiceReviewConflictError" });
      expect(await bridge.get(principal, "fx-new-1")).toEqual(before);

      // Another reviewer changes review time; the stale save conflicts and changes nothing.
      await harness.control({ hold: 10 });
      await expect(
        bridge.updateHoldSettings(principal, { hold_seconds: 5, expected_revision: 2 }),
      ).rejects.toMatchObject({ _tag: "VoiceReviewConflictError" });
      expect(await bridge.holdSettings(principal)).toMatchObject({ hold_seconds: 10, revision: 3 });
      // A foreign or repeated source is outside the reviewer's scope.
      for (const query of ["source_id=fx-other", `source_id=${FIXTURE_SOURCE_ID}&source_id=x`, ""])
        expect(
          (await harness.call(`/v1/prompt-review/settings?${query}`, { method: "GET" })).status,
        ).toBe(403);
      await harness.control({ profile: "legacy" });
      expect(await bridge.holdSettings(principal)).toBeNull();
    }));

  it("looks commands up for the legacy profile and reports send-options as absent", async () =>
    withHarness(async (harness) => {
      await harness.control({ profile: "legacy" });
      const urls: string[] = [];
      const recording: typeof fetch = async (input, init) => {
        urls.push(String(input));
        return fetch(input, init);
      };
      const bridge = makeVoiceReviewBridge(harness.config(), recording, undefined, () => sampledAt);
      const recent = await bridge.recent(principal, 50);
      expect(urls.filter((url) => url.includes("/v1/commands/")).sort()).toEqual([
        `${harness.fixture.url}/v1/commands/fx-queued`,
        `${harness.fixture.url}/v1/commands/fx-sent`,
      ]);
      expect(recent.entries[0]?.queue_delivery_links).toMatchObject({
        status: "ready",
        unlinked_delivery_count: 1,
      });
      expect(await bridge.sendOptions(principal, "fx-held")).toBeNull();
      expect(await harness.call("/v1/prompt-review/drafts/fx-held/send-options")).toEqual({
        status: 404,
        json: { detail: "Not Found" },
      });
    }));

  effectIt.effect("serves the future profile through tolerant decoding", () =>
    Effect.gen(function* () {
      const harness = yield* scopedHarness;
      yield* control(harness, { profile: "future" });
      const service = Layer.provide(
        voiceReviewLayer,
        Layer.succeed(VoiceReviewDependencies, { config: harness.config(), fetcher: fetch }),
      );
      const read = <A>(
        run: (voice: typeof VoiceReview.Service) => Effect.Effect<A, VoiceReviewError>,
      ) =>
        Effect.gen(function* () {
          return yield* run(yield* VoiceReview);
        }).pipe(Effect.provide(service));

      // The entry without a draft is dropped and reported; the readable entries still arrive.
      const recent = yield* read((voice) => voice.recent(principal, 50));
      expect(recent).toMatchObject({ partial: true, unavailable: ["entries"] });
      expect(recent.entries.map((entry) => entry.draft.id)).toEqual(["fx-queued", "fx-sent"]);
      const [unknownTextState, extraLinksKey] = recent.entries;
      // An unknown text_state falls back to "unavailable", so the text and links are withheld.
      expect(unknownTextState).toMatchObject({
        text_state: "unavailable",
        text: null,
        original_source_text: null,
        text_origin: null,
        draft: { text: null },
        queue_delivery_links: null,
        queue_delivery_omission: "text_retention",
      });
      // The extra links key is stripped; the links themselves stay ready.
      expect(extraLinksKey).toMatchObject({
        text_state: "available",
        queue_delivery_links: {
          status: "ready",
          reason: null,
          deliveries: [{ delivery_id: "fx-delivery-sent-1", queue_request_id: "fx-req-sent-1" }],
          unlinked_delivery_count: 0,
        },
        queue_delivery_omission: "none",
      });
      expect(extraLinksKey?.queue_delivery_links).not.toHaveProperty("coverage_hint");

      // A draft in an unknown state is omitted and counted; extra keys and the unknown
      // routing_state are dropped from the readable drafts.
      const pending = yield* read((voice) => voice.list(principal, "pending", 50));
      expect(pending.omitted_draft_count).toBe(1);
      expect(pending.drafts.map((draft) => draft.id)).toEqual(["fx-held", "fx-blocked"]);
      const [held, blocked] = pending.drafts;
      expect(held).not.toHaveProperty("routing_state");
      expect(blocked).toMatchObject({ reason: "route_required", routing_state: "owner_required" });
      for (const draft of pending.drafts) expect(draft).not.toHaveProperty("future_hint");

      // Nothing from the future broker reaches the client, and both results encode as sent.
      expect(JSON.stringify({ recent, pending })).not.toMatch(/future/);
      expect(yield* encodeRecentList(recent)).toEqual(recent);
      expect(yield* encodeDraftList(pending)).toEqual(pending);
    }).pipe(Effect.scoped),
  );
});

describe("queue artifact", () => {
  effectIt.effect("reads as ready, stale and invalid_artifact through the real reader", () =>
    Effect.gen(function* () {
      const harness = yield* scopedHarness;
      const ready = yield* readQueue(harness);
      expect(ready.status).toBe("ready");
      expect(ready.status === "ready" && ready.snapshot.schema).toBe(
        "codex.t3-work-queue-metadata/v4",
      );
      yield* control(harness, { queue: "stale" });
      expect((yield* readQueue(harness)).status).toBe("stale");
      yield* control(harness, { queue: "corrupt" });
      expect(yield* readQueue(harness)).toEqual({
        status: "unavailable",
        reason: "invalid_artifact",
      });
      yield* control(harness, { queue: "fresh" });
      expect((yield* readQueue(harness)).status).toBe("ready");
    }).pipe(Effect.scoped),
  );

  effectIt.effect("matches each delivery digest and target to the Sent-proof item", () =>
    Effect.gen(function* () {
      const harness = yield* scopedHarness;
      const queue = yield* readQueue(harness);
      if (queue.status !== "ready") throw new Error("expected a ready queue sample");
      const recentBody = (yield* Effect.promise(() => harness.call("/v1/prompt-review/recent")))
        .json as {
        entries: {
          queue_delivery_links: {
            deliveries: {
              queue_request_id: string;
              payload_sha256: string;
              destination: { thread_id: string };
            }[];
          };
        }[];
      };
      const deliveries = recentBody.entries.flatMap(
        (entry) => entry.queue_delivery_links.deliveries,
      );
      expect(deliveries).toHaveLength(2);
      for (const delivery of deliveries) {
        const item = queue.snapshot.items.find(
          (candidate) => candidate.request_id === delivery.queue_request_id,
        );
        expect(item).toBeDefined();
        const proof = item !== undefined && "payload_sha256" in item ? item : undefined;
        expect(proof?.payload_sha256).toBe(delivery.payload_sha256);
        expect(proof?.target).toEqual({
          host_id: queue.snapshot.source.host_id,
          environment_ref: environmentRef,
          thread_id: delivery.destination.thread_id,
        });
      }
      const handoffs = queue.snapshot.items.map(
        (item) => "native_handoff" in item && item.native_handoff !== null,
      );
      expect(handoffs.sort()).toEqual([false, true]);
      const sent = queue.snapshot.items.find(
        (item) => "native_handoff" in item && item.native_handoff !== null,
      );
      expect(sent && "native_handoff" in sent && sent.native_handoff).toMatchObject({
        command_status: "accepted",
        correlation_status: "exact",
      });
      expect(sent?.queue_state).toBe("observed_terminal");
      // The artifact is 0600 and single-link, as the reader requires.
      const info = NodeFS.statSync(harness.fixture.queuePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(info.nlink).toBe(1);
    }).pipe(Effect.scoped),
  );
});

describe("safety guards", () => {
  it("binds 127.0.0.1 only and offers no host option", async () =>
    withHarness(async (harness) => {
      expect(harness.fixture.url).toBe(`http://127.0.0.1:${harness.fixture.port}`);
      expect(harness.fixture.port).toBeGreaterThan(0);
      expect(harness.config().broker_url).toBe(harness.fixture.url);
      // Compile-time proof: adding a host option makes this assignment fail to typecheck.
      const hasHostOption: "host" extends keyof VoiceReviewFixtureOptions ? true : false = false;
      expect(hasHostOption).toBe(false);
    }));

  it("refuses an unset home and the live ~/.t3 directory", async () => {
    const userHome = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-fixture-user-")),
    );
    try {
      await NodeFSP.mkdir(NodePath.join(userHome, ".t3"));
      expect(() => resolveFixtureHome(undefined, userHome)).toThrow(FixtureGuardError);
      expect(() => resolveFixtureHome("  ", userHome)).toThrow(FixtureGuardError);
      expect(() => resolveFixtureHome(NodePath.join(userHome, "missing"), userHome)).toThrow(
        FixtureGuardError,
      );
      expect(() => resolveFixtureHome(NodePath.join(userHome, ".t3"), userHome)).toThrow(/~\/\.t3/);
      // A symlink to the live directory resolves to it and is refused too.
      await NodeFSP.symlink(NodePath.join(userHome, ".t3"), NodePath.join(userHome, "alias"));
      expect(() => resolveFixtureHome(NodePath.join(userHome, "alias"), userHome)).toThrow(
        /~\/\.t3/,
      );
      await expect(
        startVoiceReviewFixture({ home: NodePath.join(userHome, ".t3"), environmentRef, userHome }),
      ).rejects.toBeInstanceOf(FixtureGuardError);
      expect(NodeFS.readdirSync(NodePath.join(userHome, ".t3"))).toEqual([]);
      expect(resolveFixtureHome(userHome, userHome)).toBe(userHome);
    } finally {
      await NodeFSP.rm(userHome, { recursive: true, force: true });
    }
  });

  it("writes a 0600 per-run token under <home>/fixture and removes everything on close", async () => {
    const root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-fixture-test-")),
    );
    try {
      const first = await startVoiceReviewFixture({ home: root, environmentRef });
      expect(first.fixtureDir).toBe(NodePath.join(root, "fixture"));
      expect(first.tokenFile).toBe(NodePath.join(root, "fixture", "reviewer-token"));
      expect(first.queuePath.startsWith(`${first.fixtureDir}${NodePath.sep}`)).toBe(true);
      expect(NodeFS.statSync(first.tokenFile).mode & 0o777).toBe(0o600);
      expect(NodeFS.readFileSync(first.tokenFile, "utf8").trim()).toBe(first.token);
      // A second fixture on the same home would clobber the first.
      await expect(startVoiceReviewFixture({ home: root, environmentRef })).rejects.toBeInstanceOf(
        FixtureGuardError,
      );
      expect(NodeFS.existsSync(first.tokenFile)).toBe(true);
      await first.close();
      expect(NodeFS.existsSync(first.fixtureDir)).toBe(false);
      const second = await startVoiceReviewFixture({ home: root, environmentRef });
      expect(second.token).not.toBe(first.token);
      await second.close();
      expect(NodeFS.readdirSync(root)).toEqual([]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("requires the bearer token on every route, including control", async () =>
    withHarness(async (harness) => {
      for (const path of [
        "/v1/prompt-review/drafts?scope=pending",
        "/v1/prompt-review/drafts/fx-held",
        "/v1/prompt-review/recent",
        "/v1/commands/fx-sent",
        "/v1/registry/snapshot",
        "/v1/not-a-route",
        "/__fixture/control",
      ]) {
        for (const token of [null, "wrong-token"]) {
          const result = await harness.call(path, {
            token,
            ...(path.startsWith("/__") ? { body: { advance_ms: 1 } } : {}),
          });
          expect([path, token, result.status]).toEqual([path, token, 401]);
        }
      }
      expect((await harness.call("/v1/prompt-review/recent")).status).toBe(200);
      expect(await harness.control({ advance_ms: 0 })).toMatchObject({ offset_ms: 0 });
    }));

  it("keeps every body synthetic: FIXTURE text, fx- ids and the fixture source", async () =>
    withHarness(async (harness) => {
      const bodies = await Promise.all(
        [
          "/v1/prompt-review/drafts?scope=pending",
          "/v1/prompt-review/drafts?scope=recent",
          "/v1/prompt-review/recent",
          "/v1/commands/fx-queued",
          "/v1/registry/workstreams",
          "/v1/prompt-review/drafts/fx-held/diagnostics",
        ].map(async (path) => (await harness.call(path)).json),
      );
      const strings: { key: string; value: string }[] = [];
      const walk = (key: string, value: unknown) => {
        if (typeof value === "string") strings.push({ key, value });
        else if (Array.isArray(value)) value.forEach((child) => walk(key, child));
        else if (value !== null && typeof value === "object")
          Object.entries(value).forEach(([childKey, child]) => walk(childKey, child));
      };
      bodies.forEach((body) => walk("", body));
      const texts = strings.filter(({ key }) =>
        ["text", "original_source_text", "name", "description"].includes(key),
      );
      expect(texts.length).toBeGreaterThan(8);
      for (const { value } of texts) expect(value.startsWith(FIXTURE_TEXT_PREFIX)).toBe(true);
      for (const { key, value } of strings) {
        if (
          ["id", "draft_id", "command_id", "queue_request_id", "delivery_id", "thread_id"].includes(
            key,
          )
        )
          expect(value.startsWith("fx-")).toBe(true);
        if (key === "source_id") expect(value).toBe(FIXTURE_SOURCE_ID);
        if (key === "label_id") expect(value.startsWith("inferred:fx-")).toBe(true);
      }
    }));

  it("rejects malformed control input and applies delay without sleeping", async () =>
    withHarness(async (harness) => {
      for (const body of [
        { unknown: 1 },
        { profile: "nope" },
        { advance_ms: -1 },
        { queue: "x" },
        { delay_ms: 1.5 },
        { hold: 31 },
        { capture: "not synthetic" },
      ]) {
        expect((await harness.call("/__fixture/control", { body })).status).toBe(422);
      }
      await harness.control({ delay_ms: 9_500 });
      await harness.call("/v1/prompt-review/recent");
      await harness.call("/v1/prompt-review/drafts/fx-held/diagnostics");
      expect(harness.delays).toEqual([9_500, 9_500]);
    }));

  it("prints every voice and queue variable for the dev server", async () =>
    withHarness(async (harness) => {
      const names = fixtureExports(harness.fixture).map((line) =>
        line.split("=")[0]?.replace("export ", ""),
      );
      expect(names).toEqual([
        "T3CODE_VOICE_REVIEW_BROKER_URL",
        "T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE",
        "T3CODE_VOICE_REVIEW_SOURCE_ID",
        "T3CODE_WORK_QUEUE_METADATA_PATH",
        "T3CODE_WORK_QUEUE_METADATA_QUEUE_ID",
        "T3CODE_WORK_QUEUE_METADATA_HOST_ID",
        "T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF",
        "T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID",
        "T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS",
      ]);
      expect(fixtureExports(harness.fixture)[0]).toBe(
        `export T3CODE_VOICE_REVIEW_BROKER_URL='${harness.fixture.url}'`,
      );
    }));
});

const draftOf = async (harness: Harness, id: string) =>
  (await harness.call(`/v1/prompt-review/drafts/${id}`)).json as {
    state: string;
    revision: number;
    remaining_ms: number | null;
    text: string | null;
    edited: boolean;
  };

describe("fixture clock", () => {
  it("freezes broker time at startup unless advanced", async () => {
    let wall = sampledAt;
    await withHarness(
      async (harness) => {
        // The wall clock moves on every read; frozen broker time does not.
        expect((await draftOf(harness, "fx-held")).remaining_ms).toBe(24_000);
        expect((await draftOf(harness, "fx-held")).remaining_ms).toBe(24_000);
        expect(await harness.control({ advance_ms: 1_000 })).toMatchObject({
          offset_ms: 1_000,
          realtime: false,
        });
        expect((await draftOf(harness, "fx-held")).remaining_ms).toBe(23_000);
      },
      { clock: () => (wall += 7) },
    );
  });

  it("follows the injected wall clock only in realtime mode", async () => {
    for (const realtime of [false, true]) {
      let wall = sampledAt;
      await withHarness(
        async (harness) => {
          wall += 5_000;
          expect((await draftOf(harness, "fx-held")).remaining_ms).toBe(realtime ? 19_000 : 24_000);
        },
        { clock: () => wall, realtime },
      );
    }
  });

  it("resets the clock, seed and controls to startup", async () => {
    let wall = sampledAt;
    await withHarness(
      async (harness) => {
        await harness.control({
          advance_ms: 24_000,
          profile: "legacy",
          delay_ms: 5,
          queue: "stale",
        });
        expect(await draftOf(harness, "fx-held")).toMatchObject({ state: "held", remaining_ms: 0 });
        await harness.call("/v1/prompt-review/drafts/fx-blocked/delete", {
          body: { expected_revision: 1 },
        });
        wall += 60_000;
        expect((await harness.call("/__fixture/control", { body: { reset: false } })).status).toBe(
          422,
        );
        expect(await harness.control({ reset: true })).toMatchObject({
          profile: "current",
          delay_ms: 0,
          queue: "fresh",
          offset_ms: 0,
        });
        expect(await draftOf(harness, "fx-held")).toMatchObject({
          state: "held",
          revision: 1,
          remaining_ms: 24_000,
        });
        expect(await draftOf(harness, "fx-blocked")).toMatchObject({ state: "blocked" });
        // Other keys in the same body apply after the reset.
        expect(await harness.control({ reset: true, advance_ms: 10_000 })).toMatchObject({
          offset_ms: 10_000,
        });
        expect((await draftOf(harness, "fx-held")).remaining_ms).toBe(14_000);
      },
      { clock: () => wall, realtime: true },
    );
  });
});

describe("blocked, reviewed-send and edit rules", () => {
  it("offers no send without a destination for a route-required draft", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      expect(await bridge.sendOptions(principal, "fx-blocked")).toMatchObject({
        can_send_without_workstream: false,
      });
      expect(await bridge.sendOptions(principal, "fx-held")).toMatchObject({
        can_send_without_workstream: true,
      });
      const path = "/v1/prompt-review/drafts/fx-blocked";
      expect(
        (await harness.call(`${path}/send-now`, { body: { expected_revision: 1 } })).status,
      ).toBe(409);
      await expect(
        bridge.mutate(principal, "fx-blocked", "send-now", { expected_revision: 1 }),
      ).rejects.toMatchObject({ _tag: "VoiceReviewConflictError" });
      expect(
        (
          await harness.call(`${path}/send-reviewed`, {
            body: { expected_revision: 1, workstream_id: null },
          })
        ).status,
      ).toBe(409);
      const sent = await bridge.sendReviewed(principal, "fx-blocked", {
        expected_revision: 1,
        workstream_id: "inferred:fx-alpha",
      });
      expect(sent.draft).toMatchObject({ state: "released", reason: null, revision: 2 });
    }));

  it("rejects a reviewed send to a workstream that send-options does not list", async () =>
    withHarness(async (harness) => {
      const result = await harness.call("/v1/prompt-review/drafts/fx-held/send-reviewed", {
        body: { expected_revision: 1, workstream_id: "inferred:not-listed" },
      });
      expect(result).toEqual({ status: 422, json: { detail: "workstream not offered" } });
      expect((await draftOf(harness, "fx-held")).state).toBe("held");
    }));

  it("runs the edit lease through the real bridge", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const begun = await bridge.mutate(principal, "fx-held", "edit-begin", {
        expected_revision: 1,
      });
      expect(begun.draft).toMatchObject({ state: "editing", revision: 2, remaining_ms: 24_000 });
      const handle = begun.edit_handle;
      expect(handle).toMatch(/^fx-edit-/);
      expect((await bridge.list(principal, "pending", 50)).drafts.map((d) => d.id)).toContain(
        "fx-held",
      );
      const text = `${FIXTURE_TEXT_PREFIX}Edited held prompt.`;
      await expect(
        bridge.mutate(principal, "fx-held", "edit-save", {
          expected_revision: 2,
          text,
          edit_handle: "fx-edit-wrong",
        }),
      ).rejects.toMatchObject({ _tag: "VoiceReviewConflictError" });
      const saved = await bridge.mutate(principal, "fx-held", "edit-save", {
        expected_revision: 2,
        text,
        edit_handle: handle!,
      });
      expect(saved).toMatchObject({
        edit_handle: null,
        draft: { state: "paused", revision: 3, text, edited: true, remaining_ms: 24_000 },
      });

      const again = await bridge.mutate(principal, "fx-held", "edit-begin", {
        expected_revision: 3,
      });
      const cancelled = await bridge.mutate(principal, "fx-held", "edit-cancel", {
        expected_revision: 4,
        edit_handle: again.edit_handle!,
      });
      expect(cancelled.draft).toMatchObject({ state: "paused", revision: 5, text });

      // A reviewed send while editing must present this session's lease.
      const third = await bridge.mutate(principal, "fx-held", "edit-begin", {
        expected_revision: 5,
      });
      expect(
        (
          await harness.call("/v1/prompt-review/drafts/fx-held/send-reviewed", {
            body: { expected_revision: 6, workstream_id: null },
          })
        ).status,
      ).toBe(409);
      const sent = await bridge.sendReviewed(principal, "fx-held", {
        expected_revision: 6,
        workstream_id: null,
        edit_handle: third.edit_handle!,
      });
      expect(sent.draft).toMatchObject({ state: "released", revision: 7 });
    }));
});

describe("blocked edit and abandoned leases", () => {
  const conflict = { _tag: "VoiceReviewConflictError" };

  it("edits a route-required prompt and sends it only with a listed workstream", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const path = "/v1/prompt-review/drafts/fx-blocked";
      const status = async (leaf: string, body: unknown) =>
        (await harness.call(`${path}/${leaf}`, { body })).status;

      // Picking a workstream starts an edit, as the client does for any open prompt.
      const begun = await bridge.mutate(principal, "fx-blocked", "edit-begin", {
        expected_revision: 1,
      });
      expect(begun.draft).toMatchObject({
        state: "editing",
        revision: 2,
        reason: "route_required",
      });
      expect(begun.edit_handle).toMatch(/^fx-edit-/);
      expect(await bridge.sendOptions(principal, "fx-blocked")).toMatchObject({
        can_send_without_workstream: false,
      });
      expect(await status("send-now", { expected_revision: 2 })).toBe(409);

      // Cancel restores the blocked prompt; save leaves it paused but still route-required.
      const cancelled = await bridge.mutate(principal, "fx-blocked", "edit-cancel", {
        expected_revision: 2,
        edit_handle: begun.edit_handle!,
      });
      expect(cancelled.draft).toMatchObject({ state: "blocked", revision: 3 });
      const second = await bridge.mutate(principal, "fx-blocked", "edit-begin", {
        expected_revision: 3,
      });
      const text = `${FIXTURE_TEXT_PREFIX}Blocked prompt, edited.`;
      const saved = await bridge.mutate(principal, "fx-blocked", "edit-save", {
        expected_revision: 4,
        text,
        edit_handle: second.edit_handle!,
      });
      expect(saved.draft).toMatchObject({ state: "paused", reason: "route_required", text });
      for (const action of ["play", "send-now"] as const)
        await expect(
          bridge.mutate(principal, "fx-blocked", action, { expected_revision: 5 }),
        ).rejects.toMatchObject(conflict);
      expect(await status("send-reviewed", { expected_revision: 5, workstream_id: null })).toBe(
        409,
      );
      expect((await bridge.sendOptions(principal, "fx-blocked"))?.can_send_without_workstream).toBe(
        false,
      );

      // A new edit, then a reviewed send carrying the handle and a listed workstream.
      const third = await bridge.mutate(principal, "fx-blocked", "edit-begin", {
        expected_revision: 5,
      });
      expect(
        await status("send-reviewed", {
          expected_revision: 6,
          workstream_id: null,
          edit_handle: third.edit_handle,
        }),
      ).toBe(409);
      expect(await status("send-now", { expected_revision: 6 })).toBe(409);
      const sent = await bridge.sendReviewed(principal, "fx-blocked", {
        expected_revision: 6,
        workstream_id: "inferred:fx-beta",
        edit_handle: third.edit_handle!,
      });
      expect(sent.draft).toMatchObject({ state: "released", revision: 7, reason: null, text });
    }));

  it("lets Pause release an abandoned edit lease", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const begun = await bridge.mutate(principal, "fx-held", "edit-begin", {
        expected_revision: 1,
      });
      // A reload loses the handle; Pause still clears the lease and leaves the prompt paused.
      const paused = await bridge.mutate(principal, "fx-held", "pause", { expected_revision: 2 });
      expect(paused).toMatchObject({
        edit_handle: null,
        draft: { state: "paused", revision: 3, remaining_ms: 24_000 },
      });
      await expect(
        bridge.mutate(principal, "fx-held", "edit-save", {
          expected_revision: 3,
          text: `${FIXTURE_TEXT_PREFIX}Stale save.`,
          edit_handle: begun.edit_handle!,
        }),
      ).rejects.toMatchObject(conflict);
      const resumed = await bridge.mutate(principal, "fx-held", "play", { expected_revision: 3 });
      expect(resumed.draft).toMatchObject({ state: "held", remaining_ms: 24_000 });
    }));
});

class FakeProcess extends NodeEvents.EventEmitter implements CleanupProcess {
  readonly codes: number[] = [];
  private resolveExit: (code: number) => void = () => undefined;
  readonly exited = new Promise<number>((resolve) => {
    this.resolveExit = resolve;
  });
  exit(code = 0) {
    this.codes.push(code);
    this.resolveExit(code);
  }
}

describe("CLI environment file and cleanup", () => {
  it("unsets every known variable, including the native binding, before exporting", async () =>
    withHarness(async (harness) => {
      const lines = fixtureEnvFile(harness.fixture, harness.root).trimEnd().split("\n");
      const known = KNOWN_FIXTURE_VARIABLES.length;
      expect(lines.slice(0, known)).toEqual(KNOWN_FIXTURE_VARIABLES.map((name) => `unset ${name}`));
      expect(lines.slice(0, known)).toContain("unset T3CODE_VOICE_REVIEW_NATIVE_BINDING");
      expect(lines.slice(known, -1)).toEqual([...fixtureExports(harness.fixture)]);
      expect(lines.at(-1)).toBe(`export T3CODE_HOME='${harness.root}'`);
      for (const line of lines.slice(known, -1))
        expect(KNOWN_FIXTURE_VARIABLES).toContain(line.slice(7, line.indexOf("=")));
      expect(lines.join("\n")).not.toContain(harness.fixture.token);
    }));

  const withRoot = async (run: (root: string) => Promise<void>) => {
    const root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-fixture-cleanup-")),
    );
    try {
      await run(root);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  };

  it("closes and removes the fixture directory on SIGHUP", async () =>
    withRoot(async (root) => {
      const fixture = await startVoiceReviewFixture({ home: root, environmentRef });
      const proc = new FakeProcess();
      installFixtureCleanup(fixture, proc, () => undefined);
      proc.emit("SIGHUP");
      expect(await proc.exited).toBe(0);
      expect(NodeFS.existsSync(fixture.fixtureDir)).toBe(false);
    }));

  it("removes the fixture directory synchronously on exit and on an uncaught exception", async () =>
    withRoot(async (root) => {
      for (const event of ["exit", "uncaughtException"] as const) {
        const fixture = await startVoiceReviewFixture({ home: root, environmentRef });
        const proc = new FakeProcess();
        const reports: string[] = [];
        installFixtureCleanup(fixture, proc, (message) => void reports.push(message));
        if (event === "exit") proc.emit("exit", 0);
        else proc.emit("uncaughtException", new Error("boom"));
        expect(NodeFS.existsSync(fixture.fixtureDir)).toBe(false);
        expect(proc.codes).toEqual(event === "exit" ? [] : [1]);
        expect(reports).toEqual(event === "exit" ? [] : ["boom\n"]);
        await fixture.close();
      }
    }));
});

const caseInsensitiveTmp = (() => {
  const probe = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-fixture-case-"));
  try {
    NodeFS.mkdirSync(NodePath.join(probe, "case-probe"));
    return NodeFS.existsSync(NodePath.join(probe, "CASE-PROBE"));
  } finally {
    NodeFS.rmSync(probe, { recursive: true });
  }
})();

describe("home guard", () => {
  const withUserHome = async (run: (userHome: string) => Promise<void> | void) => {
    const userHome = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-fixture-user-")),
    );
    try {
      await NodeFSP.mkdir(NodePath.join(userHome, ".t3", "userdata", "nested"), {
        recursive: true,
      });
      await run(userHome);
    } finally {
      await NodeFSP.rm(userHome, { recursive: true, force: true });
    }
  };

  it("refuses ~/.t3/userdata and anything inside it, by identity", async () =>
    withUserHome(async (userHome) => {
      const userdata = NodePath.join(userHome, ".t3", "userdata");
      for (const home of [userdata, `${userdata}/`, NodePath.join(userdata, "nested")])
        expect(() => resolveFixtureHome(home, userHome)).toThrow(/~\/\.t3\/userdata/);
      await NodeFSP.symlink(userdata, NodePath.join(userHome, "alias"));
      expect(() => resolveFixtureHome(NodePath.join(userHome, "alias"), userHome)).toThrow(
        /userdata/,
      );
      await expect(
        startVoiceReviewFixture({ home: userdata, environmentRef, userHome }),
      ).rejects.toBeInstanceOf(FixtureGuardError);
      expect(NodeFS.readdirSync(userdata)).toEqual(["nested"]);
    }));

  it("accepts a nested worktree home and other non-userdata directories under ~/.t3", async () =>
    withUserHome(async (userHome) => {
      for (const relative of [".t3/worktrees/x/.t3", ".t3/dev"]) {
        const home = NodePath.join(userHome, relative);
        await NodeFSP.mkdir(home, { recursive: true });
        expect(resolveFixtureHome(home, userHome)).toBe(home);
      }
    }));

  it("checks every user-home source, so a HOME override cannot hide the live root", async () =>
    withUserHome(async (userHome) => {
      const other = NodePath.join(userHome, "other-home");
      await NodeFSP.mkdir(other);
      const userdata = NodePath.join(userHome, ".t3", "userdata");
      expect(resolveFixtureHome(userdata, other)).toBe(userdata);
      expect(() => resolveFixtureHome(userdata, [other, userHome])).toThrow(/userdata/);
      const savedHome = process.env.HOME;
      try {
        process.env.HOME = other;
        expect(liveUserHomes()).toEqual(expect.arrayContaining([other, NodeOS.userInfo().homedir]));
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
      }
    }));

  it.skipIf(!caseInsensitiveTmp)(
    "refuses a case variant of ~/.t3 and ~/.t3/userdata (skipped: the temp filesystem is case-sensitive)",
    async () =>
      withUserHome((userHome) => {
        expect(() => resolveFixtureHome(NodePath.join(userHome, ".T3"), userHome)).toThrow(
          /~\/\.t3/,
        );
        expect(() =>
          resolveFixtureHome(NodePath.join(userHome, ".T3", "UserData"), userHome),
        ).toThrow(/userdata/);
      }),
  );
});
