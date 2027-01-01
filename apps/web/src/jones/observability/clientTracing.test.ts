/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import * as OtlpTracer from "effect/observability/OtlpTracer";

vi.mock("../../environments/primary", () => ({
  resolvePrimaryEnvironmentHttpUrl: (path: string) => `https://environment.example.test${path}`,
}));
vi.mock("../../environments/primary/httpLayer", async () => {
  const [Layer, Effect, { HttpClient, HttpClientResponse }] = await Promise.all([
    import("effect/Layer"),
    import("effect/Effect"),
    import("effect/http"),
  ]);
  // The production HTTP layer initializes asynchronously; an empty layer hid runSync defects.
  // The browser trace exporter reads its HttpClient before creating the OTLP tracer.
  return {
    layer: Layer.effect(
      HttpClient.HttpClient,
      Effect.yieldNow.pipe(
        Effect.as(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
            ),
          ),
        ),
      ),
    ),
  };
});
// Recovery is independent of the upload policy, whose atom loads the whole connection graph.
// A connected policy lets shutdown drain the recorded span instead of waiting out its deadline.
vi.mock("../../state/browserTraceUpload", async () => {
  const { Atom } = await import("effect/reactivity");
  return { browserTraceUploadAtom: Atom.make({ gzip: false, sampleRoutineSpans: false }) };
});
vi.mock("../../env", () => ({ isElectron: false }));
vi.mock("../../branding", () => ({ APP_VERSION: "0.0.0-test", RELEASE_CHANNEL: "dev" }));
vi.mock("effect/observability/OtlpTracer", async (importOriginal) => {
  const original = await importOriginal<typeof import("effect/observability/OtlpTracer")>();
  // The browser trace exporter drains through the real Flusher; only the OTLP tracer is faked.
  return { ...original, make: vi.fn() };
});

describe("client tracing recovery", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.mocked(OtlpTracer.make).mockReset();
    // The exporter keeps unsent uploads in sessionStorage and watches pagehide, which this
    // Node test environment lacks.
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.effect(
    "retries a failed exporter on default configuration and shares the recovered delegate",
    () =>
      Effect.gen(function* () {
        const { configureClientTracing } = yield* Effect.promise(
          () => import("../../observability/clientTracing"),
        );
        const ClientTracer = yield* Effect.promise(
          () => import("../../observability/clientTracer"),
        );
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        const releaseFailedExporter = vi.fn();
        const releaseRecoveredExporter = vi.fn();
        const spans: string[] = [];
        const delegate = Tracer.make({
          span(options) {
            spans.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        vi.mocked(OtlpTracer.make)
          .mockImplementationOnce(() =>
            Effect.addFinalizer(() => Effect.sync(releaseFailedExporter)).pipe(
              Effect.andThen(Effect.die(new Error("Exporter initialization failed"))),
            ),
          )
          .mockImplementation(() =>
            Effect.acquireRelease(Effect.succeed(delegate), () =>
              Effect.sync(releaseRecoveredExporter),
            ),
          );

        try {
          yield* Effect.promise(() => configureClientTracing());
          expect(ClientTracer.hasDelegate()).toBe(false);
          expect(releaseFailedExporter).toHaveBeenCalledTimes(1);
          expect(warning).toHaveBeenCalledTimes(1);

          yield* Effect.promise(() =>
            Promise.all([
              configureClientTracing(),
              configureClientTracing(),
              configureClientTracing(),
            ]),
          );
          expect(ClientTracer.hasDelegate()).toBe(true);
          expect(OtlpTracer.make).toHaveBeenCalledTimes(2);
          expect(releaseFailedExporter).toHaveBeenCalledTimes(1);
          expect(releaseRecoveredExporter).not.toHaveBeenCalled();

          yield* Effect.void.pipe(
            Effect.withSpan("recovered.client.work"),
            Effect.provide(ClientTracer.layer),
          );
          expect(spans).toEqual(["recovered.client.work"]);

          yield* Effect.promise(() => configureClientTracing());
          expect(OtlpTracer.make).toHaveBeenCalledTimes(2);
          expect(releaseRecoveredExporter).not.toHaveBeenCalled();
        } finally {
          vi.mocked(OtlpTracer.make).mockImplementationOnce(() =>
            Effect.die(new Error("Test exporter cleanup")),
          );
          yield* Effect.promise(() => configureClientTracing({ exportIntervalMs: 2_000 }));
        }
        expect(ClientTracer.hasDelegate()).toBe(false);
        expect(releaseRecoveredExporter).toHaveBeenCalledTimes(1);
      }),
  );
});
