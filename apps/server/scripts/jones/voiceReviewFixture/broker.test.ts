// @effect-diagnostics nodeBuiltinImport:off globalFetch:off preferSchemaOverJson:off -- Native fixtures prove loopback binding, token and artifact modes, and exact-root cleanup; the bridge takes the global fetch as its transport and JSON reads exercise raw wire bodies.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  AuthSessionId,
  VoiceReviewUnavailableError,
  type EnvironmentSessionPrincipalShape,
  type VoiceReviewError,
  type WorkQueueMetadataResult,
} from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
  FIXTURE_SOURCE_ID,
  FIXTURE_TEXT_PREFIX,
  resolveFixtureHome,
  startVoiceReviewFixture,
  type VoiceReviewFixture,
  type VoiceReviewFixtureOptions,
} from "./broker.ts";
import { fixtureExports } from "./cli.ts";
import { fixtureQueueSource } from "./queueArtifact.ts";

const principal: EnvironmentSessionPrincipalShape = {
  sessionId: AuthSessionId.make("fixture-session"),
  subject: "fixture-subject",
  method: "bearer-access-token",
  scopes: new Set(["orchestration:read", "orchestration:operate"]),
};
const environmentRef = "fx-environment";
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
const createHarness = async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-fixture-test-")),
  );
  const delays: number[] = [];
  const fixture = await startVoiceReviewFixture({
    home: root,
    environmentRef,
    clock: () => sampledAt,
    sleep: async (ms) => void delays.push(ms),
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
const withHarness = async (run: (harness: Harness) => Promise<void>) => {
  const { harness, dispose } = await createHarness();
  try {
    await run(harness);
  } finally {
    await dispose();
  }
};
const scopedHarness = Effect.acquireRelease(Effect.promise(createHarness), ({ dispose }) =>
  Effect.promise(dispose),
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

  it("runs the generic mutation handler and auto-releases a held draft on the injected clock", async () =>
    withHarness(async (harness) => {
      const bridge = makeVoiceReviewBridge(harness.config(), fetch, undefined, () => sampledAt);
      const paused = await bridge.mutate(principal, "fx-held", "pause", { expected_revision: 1 });
      expect(paused.draft).toMatchObject({ state: "paused", revision: 2, due_at: null });
      const resumed = await bridge.mutate(principal, "fx-held", "play", { expected_revision: 2 });
      expect(resumed.draft).toMatchObject({ state: "held", revision: 3 });
      expect(resumed.draft.remaining_ms).toBe(150_000);
      await harness.control({ advance_ms: 150_000 });
      expect(await bridge.get(principal, "fx-held")).toMatchObject({
        state: "released",
        command_id: "fx-held",
      });
      await expect(
        bridge.mutate(principal, "fx-blocked", "delete", { expected_revision: 9 }),
      ).rejects.toThrow();
      const deleted = await bridge.mutate(principal, "fx-blocked", "delete", {
        expected_revision: 1,
      });
      expect(deleted.draft).toMatchObject({ state: "deleted", text: null });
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

  effectIt.effect("pins the future profile to today's strict decoding", () =>
    Effect.gen(function* () {
      const harness = yield* scopedHarness;
      yield* control(harness, { profile: "future" });
      const service = Layer.provide(
        voiceReviewLayer,
        Layer.succeed(VoiceReviewDependencies, { config: harness.config(), fetcher: fetch }),
      );
      const failure = (
        run: (voice: typeof VoiceReview.Service) => Effect.Effect<unknown, VoiceReviewError>,
      ) =>
        Effect.flip(
          Effect.gen(function* () {
            return yield* Effect.asVoid(run(yield* VoiceReview));
          }),
        ).pipe(Effect.provide(service));
      // R3-C flips these expectations: tolerant decoding degrades each case instead of failing the surface.
      expect(yield* failure((voice) => voice.recent(principal, 50))).toBeInstanceOf(
        VoiceReviewUnavailableError,
      );
      expect(yield* failure((voice) => voice.list(principal, "pending", 50))).toBeInstanceOf(
        VoiceReviewUnavailableError,
      );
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
