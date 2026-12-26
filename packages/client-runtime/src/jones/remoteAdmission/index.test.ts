import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import { PrimaryConnectionTarget, type PreparedConnection } from "../../connection/model.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../../rpc/http.ts";
import {
  decideWorktreePublishRequest,
  getWorktreePublishPolicy,
  getWorktreePublishRequest,
  listWorktreePublishRequests,
  type WorktreePublishHttpError,
} from "../worktreePublish/http.ts";
import { normalizeRemoteAdmissionError, RemoteAdmissionError } from "./index.ts";

const privateDetail = "synthetic-private-payload";

describe("remote admission failure normalization", () => {
  it.each([
    [401, "unauthorized"],
    [403, "unauthorized"],
    [404, "unsupported"],
    [405, "unsupported"],
    [429, "transient"],
    [503, "transient"],
    [409, "other"],
  ] as const)("bounds HTTP %s to %s without retaining the URL or response", (status, kind) => {
    const error = normalizeRemoteAdmissionError(
      new RemoteEnvironmentAuthUndeclaredStatusError({
        requestUrl: `https://${privateDetail}.invalid`,
        status,
      }),
    );
    expect(error).toBeInstanceOf(RemoteAdmissionError);
    expect(error.kind).toBe(kind);
    expect(JSON.stringify(error)).not.toContain(privateDetail);
    expect(error).not.toHaveProperty("cause");
    expect(error).not.toHaveProperty("requestUrl");
  });

  it.each([
    ["EnvironmentAuthInvalidError", "unauthorized"],
    ["EnvironmentScopeRequiredError", "unauthorized"],
    ["EnvironmentOperationForbiddenError", "unauthorized"],
    ["EnvironmentResourceNotFoundError", "unsupported"],
    ["EnvironmentInternalError", "other"],
  ] as const)("preserves the declared %s classification without its payload", (_tag, kind) => {
    const error = normalizeRemoteAdmissionError({
      _tag,
      message: privateDetail,
      reason: privateDetail,
    });
    expect(error.kind).toBe(kind);
    expect(JSON.stringify(error)).not.toContain(privateDetail);
  });

  it("keeps transport failures retryable and unknown failures bounded", () => {
    for (const failure of [
      new RemoteEnvironmentAuthFetchError({
        message: privateDetail,
        cause: { payload: privateDetail },
      }),
      new RemoteEnvironmentAuthTimeoutError({
        requestUrl: `https://${privateDetail}.invalid`,
        timeoutMs: 45_000,
      }),
    ]) {
      const error = normalizeRemoteAdmissionError(failure);
      expect(error.kind).toBe("transient");
      expect(JSON.stringify(error)).not.toContain(privateDetail);
    }
    expect(normalizeRemoteAdmissionError(new Error(privateDetail)).kind).toBe("other");
    expect(normalizeRemoteAdmissionError(null).message).not.toContain(privateDetail);
    const classified = new RemoteAdmissionError("unauthorized");
    Object.defineProperty(classified, "message", { value: privateDetail });
    expect(normalizeRemoteAdmissionError(classified).message).not.toContain(privateDetail);
  });
});

describe("publish requests of a computer that stops answering", () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    httpBaseUrl: "https://environment.example.test",
    wsBaseUrl: "wss://environment.example.test",
  });
  const prepared = {
    environmentId: target.environmentId,
    httpBaseUrl: target.httpBaseUrl,
    httpAuthorization: { _tag: "Bearer", token: "synthetic" },
    target,
  } satisfies Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >;
  const start = <A>(request: Effect.Effect<A, WorktreePublishHttpError, HttpClient.HttpClient>) =>
    request.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      ),
      Effect.asVoid,
      Effect.flip,
      Effect.forkChild,
    );

  it.effect.each([
    ["the list", () => start(listWorktreePublishRequests(prepared)), 15],
    [
      "a wait for changes",
      () => start(listWorktreePublishRequests(prepared, { waitMs: 20_000 })),
      35,
    ],
    ["the policy", () => start(getWorktreePublishPolicy(prepared)), 15],
    ["an inspection", () => start(getWorktreePublishRequest(prepared, "request")), 120],
  ] as const)("gives up on %s", ([, request, seconds]) =>
    Effect.gen(function* () {
      const fiber = yield* request();
      yield* TestClock.adjust(seconds * 1_000 - 1);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(fiber)).toMatchObject({ code: "network_error", status: 0 });
    }),
  );

  // Giving up would cut off a publish the server may already be running.
  it.effect("keeps waiting for the answer to a decision", () =>
    Effect.gen(function* () {
      const fiber = yield* start(
        decideWorktreePublishRequest(prepared, "request", { decision: "deny" }),
      );
      yield* TestClock.adjust("1 hour");
      expect(fiber.pollUnsafe()).toBeUndefined();
    }),
  );
});
